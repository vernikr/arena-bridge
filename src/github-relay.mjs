import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.mjs';
import { findScreenshotAttachment, uploadIssueScreenshot } from './github-attachments.mjs';

const API = 'https://api.github.com';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const REQUEST_PREFIX = '[arena-bridge]';
const MAX_PAGES = 10;
const MAX_COMMENT_BYTES = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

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

function emit(log, message) {
  try { log(message); } catch {}
}

function requestLabel(url, method) {
  const parsed = new URL(url);
  return `${method} ${parsed.pathname}${parsed.search}`;
}

export function createGitHubClient({
  token,
  fetchImpl = fetch,
  sleepImpl = sleep,
  log = console.log,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  if (!token) throw new Error('githubRelay.token is required');
  const timeoutMs = Math.max(100, Math.min(120_000, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS));

  async function request(url, { method = 'GET', body, retries = 3 } = {}) {
    const label = requestLabel(url, method);
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const startedAt = Date.now();
      let timeout;
      emit(log, `[github-relay] request start method=${method} path=${label.replace(method + ' ', '')} attempt=${attempt + 1}/${retries + 1} timeout_ms=${timeoutMs}`);
      const operation = (async () => {
        const response = await fetchImpl(url, {
          method,
          headers: requestHeaders(token, body !== undefined),
          signal: controller.signal,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 500);
          const error = new Error(`GitHub API ${response.status}: ${detail}`);
          error.status = response.status;
          error.retryAfterMs = Number(response.headers?.get?.('retry-after')) * 1000;
          throw error;
        }
        if (response.status === 204) return null;
        return response.json();
      })();
      const timedOut = new Promise((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          const error = new Error(`GitHub request timed out after ${timeoutMs}ms: ${label}`);
          error.code = 'ETIMEDOUT';
          reject(error);
        }, timeoutMs);
      });

      try {
        const result = await Promise.race([operation, timedOut]);
        emit(log, `[github-relay] request completed method=${method} path=${label.replace(method + ' ', '')} status=ok duration_ms=${Date.now() - startedAt}`);
        return result;
      } catch (error) {
        clearTimeout(timeout);
        lastError = error;
        const retryable = error.code === 'ETIMEDOUT'
          || !error.status
          || [429, 500, 502, 503, 504].includes(error.status);
        const duration = Date.now() - startedAt;
        emit(log, `[github-relay] request failed method=${method} path=${label.replace(method + ' ', '')} duration_ms=${duration} ${error.code === 'ETIMEDOUT' ? `timeout_ms=${timeoutMs}` : error.status ? `status=${error.status}` : 'network_error=true'} error=${error.message}`);
        if (!retryable || attempt === retries) throw error;
        const retryAfter = Number(error.retryAfterMs) || 0;
        const delay = retryAfter > 0 ? Math.min(retryAfter, 60_000) : 1000 * (attempt + 1);
        emit(log, `[github-relay] request retry scheduled next_attempt=${attempt + 2}/${retries + 1} delay_ms=${delay}`);
        await sleepImpl(delay);
      } finally {
        clearTimeout(timeout);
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
      return request(`${API}/repos/${owner}/${repo}/issues/${issueNumber}/comments?per_page=100&sort=created&direction=desc`);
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

export function runGitHubRelay(cfg, engine, {
  log = console.log,
  fetchImpl = fetch,
  sleepImpl = sleep,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  uploadScreenshotImpl = uploadIssueScreenshot,
} = {}) {
  const relay = cfg.githubRelay || {};
  const repository = relay.repository;
  const client = createGitHubClient({ token: relay.token, fetchImpl, sleepImpl, log, requestTimeoutMs });
  repoParts(repository);
  if (!Array.isArray(relay.allowedActors) || !relay.allowedActors.length) {
    throw new Error('githubRelay.allowedActors must contain at least one GitHub login or numeric user ID');
  }
  const pollMs = Math.max(5000, Math.min(60_000, Number(relay.pollIntervalMs) || 10_000));
  let stopped = false;
  let pollNumber = 0;
  let state = readState();
  const device = cfg.device;

  async function processIssue(issue) {
    const id = String(issue.number);
    const prior = state[id];
    const issueStartedAt = Date.now();
    emit(log, `[github-relay] issue start number=${id} title=${JSON.stringify(issue.title || '')} prior_state=${prior?.status || 'new'}`);
    const comments = await client.listComments(repository, issue.number);
    const hasResult = comments.some((comment) => comment.body?.includes('<!-- arena-bridge:result -->'));
    emit(log, `[github-relay] issue comments loaded number=${id} count=${comments.length} has_result=${hasResult}`);
    if (hasResult) {
      state[id] = { status: 'completed', updatedAt: new Date().toISOString() };
      writeState(state);
      await client.closeIssue(repository, issue.number);
      emit(log, `[github-relay] issue reconciled number=${id} status=completed duration_ms=${Date.now() - issueStartedAt}`);
      return;
    }
    if (prior) {
      if (prior.status === 'claimed') {
        const note = `<!-- arena-bridge:interrupted -->\n\nArena Bridge restarted after claiming this request. Its execution outcome is unknown; it was not run again. Submit a new request if needed.\n\nDevice: ${device}`;
        await client.comment(repository, issue.number, note);
        state[id] = { status: 'interrupted', updatedAt: new Date().toISOString() };
        writeState(state);
        await client.closeIssue(repository, issue.number);
        emit(log, `[github-relay] issue interrupted number=${id} reason=claimed_before_restart`);
      } else {
        emit(log, `[github-relay] issue skipped number=${id} reason=already_recorded state=${prior.status}`);
      }
      return;
    }

    const checked = validateRequest(issue, cfg);
    if (checked.error) {
      await client.comment(repository, issue.number, `<!-- arena-bridge:rejected -->\n\nRequest rejected: ${checked.error}`);
      state[id] = { status: 'rejected', reason: checked.error, updatedAt: new Date().toISOString() };
      writeState(state);
      await client.closeIssue(repository, issue.number);
      emit(log, `[github-relay] issue rejected number=${id} reason=${JSON.stringify(checked.error)}`);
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
      emit(log, `[github-relay] issue rejected number=${id} reason=duplicate_request_id`);
      return;
    }
    state[id] = { status: 'claimed', requestId: request.request_id, updatedAt: new Date().toISOString() };
    writeState(state);
    await client.comment(repository, issue.number, `<!-- arena-bridge:claimed -->\n\nRequest ${request.request_id} claimed by ${device} at ${new Date().toISOString()}.`);
    emit(log, `[github-relay] executing issue #${issue.number} (${request.tool})`);

    let result;
    try {
      result = await engine.call(request.tool, request.args, {
        source: { channel: 'github', ip: null, country: null, host: 'github.com', client: 'github-relay', actor: issue.user?.login || null },
        actor: 'agent',
      });
    } catch (error) {
      result = { ok: false, error: error.message };
    }

    if (result?.ok && ['chrome_screenshot', 'mac_see'].includes(request.tool)) {
      const marker = `<!-- arena-bridge:screenshot issue=${issue.number} -->`;
      const image = request.tool === 'chrome_screenshot' && result.image_base64
        ? { buffer: Buffer.from(result.image_base64, 'base64') }
        : { filePath: result.path };
      delete result.image_base64;
      try {
        const uploaded = await uploadScreenshotImpl({
          repository,
          issueNumber: issue.number,
          token: relay.token,
          marker,
          ...image,
          log,
        });
        const comments = await client.listComments(repository, issue.number);
        const attachment = findScreenshotAttachment(comments, marker);
        if (!attachment?.url) throw new Error('GitHub accepted the screenshot comment, but its attachment URL was not found');
        result.screenshot_url = attachment.url;
        result.screenshot_comment_url = attachment.comment_url;
        result.screenshot_bytes = uploaded?.bytes;
        emit(log, `[github-relay] screenshot published issue=${issue.number} bytes=${uploaded?.bytes || 0}`);
      } catch (error) {
        result.screenshot_upload = { ok: false, error: error.message };
        emit(log, `[github-relay] screenshot publication failed issue=${issue.number} error=${error.message}`);
      }
    }

    await client.comment(repository, issue.number, resultComment(result, request.request_id, device));
    state[id] = { status: 'completed', requestId: request.request_id, updatedAt: new Date().toISOString() };
    writeState(state);
    await client.closeIssue(repository, issue.number);
    emit(log, `[github-relay] completed issue #${issue.number} duration_ms=${Date.now() - issueStartedAt}`);
  }

  async function poll() {
    const number = ++pollNumber;
    const startedAt = Date.now();
    emit(log, `[github-relay] poll start number=${number} repository=${repository}`);
    const issues = await client.listOpenIssues(repository);
    emit(log, `[github-relay] poll discovery completed number=${number} relay_issues=${issues.length} issue_numbers=${issues.map((issue) => issue.number).join(',') || 'none'} duration_ms=${Date.now() - startedAt}`);
    for (const issue of issues) {
      if (stopped) break;
      const issueStartedAt = Date.now();
      try {
        await processIssue(issue);
      } catch (error) {
        emit(log, `[github-relay] issue processing failed number=${issue.number} duration_ms=${Date.now() - issueStartedAt} error=${error.message}`);
      }
    }
    emit(log, `[github-relay] poll completed number=${number} duration_ms=${Date.now() - startedAt} stopped=${stopped}`);
  }

  emit(log, `[github-relay] started repository=${repository} device=${device} poll_interval_ms=${pollMs} request_timeout_ms=${Math.max(100, Math.min(120_000, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS))} retries=3`);
  const done = (async () => {
    while (!stopped) {
      const startedAt = Date.now();
      try {
        await poll();
      } catch (error) {
        emit(log, `[github-relay] poll failed duration_ms=${Date.now() - startedAt} error=${error.message} next_poll_in_ms=${pollMs}`);
      }
      if (!stopped) {
        emit(log, `[github-relay] next poll scheduled delay_ms=${pollMs}`);
        await sleepImpl(pollMs);
      }
    }
    emit(log, '[github-relay] stopped');
  })();
  return { stop: () => { stopped = true; }, done };
}
