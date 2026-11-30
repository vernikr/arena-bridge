import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.mjs';

const API = 'https://api.github.com';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const REQUEST_PREFIX = '[arena-bridge]';
const MAX_PAGES = 10;
const MAX_COMMENT_BYTES = 60_000;

function repoParts(repository) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(String(repository || '').trim());
  if (!match) throw new Error('githubRelay.repository must be owner/name');
  return [match[1], match[2]];
}

function parseJsonBlock(value) {
  const text = String(value || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return JSON.parse(fenced ? fenced[1] : text);
}

function actorAllowed(user, allowedActors) {
  const allowed = new Set((allowedActors || []).map((item) => String(item).trim().toLowerCase()));
  return allowed.has(String(user?.login || '').toLowerCase())
    || allowed.has(String(user?.id || '').toLowerCase());
}

function requestHeaders(token, json = false) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
}

export function createGitHubClient({ token, fetchImpl = fetch, sleepImpl = sleep } = {}) {
  if (!token) throw new Error('githubRelay.token is required');
  async function request(url, { method = 'GET', body, retries = 3 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method,
          headers: requestHeaders(token, body !== undefined),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (response.ok) {
          if (response.status === 204) return null;
          return response.json();
        }
        const detail = (await response.text()).slice(0, 500);
        const error = new Error(`GitHub API ${response.status}: ${detail}`);
        error.status = response.status;
        if (![429, 500, 502, 503, 504].includes(response.status) || attempt === retries) throw error;
        const retryAfter = Number(response.headers.get('retry-after')) * 1000;
        await sleepImpl(retryAfter > 0 ? Math.min(retryAfter, 60_000) : 1000 * (attempt + 1));
        lastError = error;
      } catch (error) {
        lastError = error;
        if (error.status && ![429, 500, 502, 503, 504].includes(error.status)) throw error;
        if (attempt === retries) throw error;
        await sleepImpl(1000 * (attempt + 1));
      }
    }
    throw lastError;
  }
  return {
    request,
    async listOpenIssues(repository) {
      const [owner, repo] = repoParts(repository);
      const all = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const items = await request(`${API}/repos/${owner}/${repo}/issues?state=open&per_page=100&sort=created&direction=asc&page=${page}`);
        all.push(...items.filter((item) => !item.pull_request && item.title?.toLowerCase().startsWith(REQUEST_PREFIX)));
        if (items.length < 100) break;
      }
      return all;
    },
    async listComments(repository, issueNumber) {
      const [owner, repo] = repoParts(repository);
      return request(`${API}/repos/${owner}/${repo}/issues/${issueNumber}/comments?per_page=100`);
    },
    async comment(repository, issueNumber, body) {
      const [owner, repo] = repoParts(repository);
      return request(`${API}/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { method: 'POST', body: { body } });
    },
    async closeIssue(repository, issueNumber) {
      const [owner, repo] = repoParts(repository);
      return request(`${API}/repos/${owner}/${repo}/issues/${issueNumber}`, { method: 'PATCH', body: { state: 'closed' } });
    },
  };
}

function statePath() {
  return path.join(CONFIG_DIR, 'github-relay-state.json');
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function writeState(state) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const file = statePath();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function resultComment(result, requestId, device) {
  let payload = JSON.stringify({ protocol: 'arena-bridge/v1', type: 'result', request_id: requestId, device, completed_at: new Date().toISOString(), result }, null, 2);
  if (Buffer.byteLength(payload) > MAX_COMMENT_BYTES) {
    payload = JSON.stringify({
      protocol: 'arena-bridge/v1',
      type: 'result',
      request_id: requestId,
      device,
      completed_at: new Date().toISOString(),
      result: { ok: false, error: 'RESULT_TOO_LARGE', preview: payload.slice(0, 40_000) },
    }, null, 2);
  }
  return '<!-- arena-bridge:result -->\n\n```json\n' + payload + '\n```';
}

function validateRequest(issue, cfg) {
  if (!actorAllowed(issue.user, cfg.githubRelay.allowedActors)) return { error: 'request author is not allowed' };
  let request;
  try { request = parseJsonBlock(issue.body); } catch { return { error: 'issue body must contain a JSON request envelope' }; }
  if (!request || request.protocol !== 'arena-bridge/v1') return { error: 'unsupported request protocol' };
  if (typeof request.request_id !== 'string' || !request.request_id.trim() || request.request_id.length > 128) return { error: 'request_id is required' };
  if (typeof request.tool !== 'string' || !request.tool.trim() || request.tool.length > 128) return { error: 'tool is required' };
  if (!request.args || typeof request.args !== 'object' || Array.isArray(request.args)) return { error: 'args must be a JSON object' };
  if (request.device !== cfg.device && request.device !== '*') return { error: `request targets ${request.device || '(missing)'}, this device is ${cfg.device}` };
  const expires = Date.parse(request.expires_at || '');
  if (!Number.isFinite(expires) || expires <= Date.now()) return { error: 'request is expired or has no valid expires_at' };
  if (expires > Date.now() + 24 * 60 * 60 * 1000) return { error: 'expires_at must be within 24 hours' };
  if (Buffer.byteLength(JSON.stringify(request)) > 48_000) return { error: 'request envelope exceeds 48 KB' };
  return { request };
}

export function runGitHubRelay(cfg, engine, { log = console.log, fetchImpl = fetch, sleepImpl = sleep } = {}) {
  const relay = cfg.githubRelay || {};
  const repository = relay.repository;
  const client = createGitHubClient({ token: relay.token, fetchImpl, sleepImpl });
  repoParts(repository);
  if (!Array.isArray(relay.allowedActors) || !relay.allowedActors.length) {
    throw new Error('githubRelay.allowedActors must contain at least one GitHub login or numeric user ID');
  }
  const pollMs = Math.max(5000, Math.min(60_000, Number(relay.pollIntervalMs) || 10_000));
  let stopped = false;
  let state = readState();
  const device = cfg.device;

  async function processIssue(issue) {
    const id = String(issue.number);
    const prior = state[id];
    const comments = await client.listComments(repository, issue.number);
    const hasResult = comments.some((comment) => comment.body?.includes('<!-- arena-bridge:result -->'));
    if (hasResult) {
      state[id] = { status: 'completed', updatedAt: new Date().toISOString() };
      writeState(state);
      await client.closeIssue(repository, issue.number);
      return;
    }
    if (prior) {
      if (prior.status === 'claimed') {
        const note = `<!-- arena-bridge:interrupted -->\n\nArena Bridge restarted after claiming this request. Its execution outcome is unknown; it was not run again. Submit a new request if needed.\n\nDevice: ${device}`;
        await client.comment(repository, issue.number, note);
        state[id] = { status: 'interrupted', updatedAt: new Date().toISOString() };
        writeState(state);
        await client.closeIssue(repository, issue.number);
      }
      return;
    }

    const checked = validateRequest(issue, cfg);
    if (checked.error) {
      await client.comment(repository, issue.number, `<!-- arena-bridge:rejected -->\n\nRequest rejected: ${checked.error}`);
      state[id] = { status: 'rejected', reason: checked.error, updatedAt: new Date().toISOString() };
      writeState(state);
      await client.closeIssue(repository, issue.number);
      return;
    }
    const request = checked.request;
    const duplicate = Object.entries(state).find(([issueId, item]) => issueId !== id && item.requestId === request.request_id);
    if (duplicate) {
      const reason = `request_id already used by issue #${duplicate[0]}`;
      await client.comment(repository, issue.number, `<!-- arena-bridge:rejected -->\n\nRequest rejected: ${reason}`);
      state[id] = { status: 'rejected', requestId: request.request_id, reason, updatedAt: new Date().toISOString() };
      writeState(state);
      await client.closeIssue(repository, issue.number);
      return;
    }
    state[id] = { status: 'claimed', requestId: request.request_id, updatedAt: new Date().toISOString() };
    writeState(state);
    await client.comment(repository, issue.number, `<!-- arena-bridge:claimed -->\n\nRequest ${request.request_id} claimed by ${device} at ${new Date().toISOString()}.`);
    log(`[github-relay] executing issue #${issue.number} (${request.tool})`);

    let result;
    try {
      result = await engine.call(request.tool, request.args, {
        source: { channel: 'github', ip: null, country: null, host: 'github.com', client: 'github-relay', actor: issue.user?.login || null },
        actor: 'agent',
      });
    } catch (error) {
      result = { ok: false, error: error.message };
    }

    await client.comment(repository, issue.number, resultComment(result, request.request_id, device));
    state[id] = { status: 'completed', requestId: request.request_id, updatedAt: new Date().toISOString() };
    writeState(state);
    await client.closeIssue(repository, issue.number);
    log(`[github-relay] completed issue #${issue.number}`);
  }

  async function poll() {
    const issues = await client.listOpenIssues(repository);
    for (const issue of issues) {
      if (stopped) break;
      await processIssue(issue);
    }
  }

  log(`[github-relay] polling ${repository} every ${pollMs / 1000}s as ${device}`);
  const done = (async () => {
    while (!stopped) {
      try { await poll(); }
      catch (error) { log(`[github-relay] poll failed: ${error.message}`); }
      if (!stopped) await sleepImpl(pollMs);
    }
  })();
  return { stop: () => { stopped = true; }, done };
}
