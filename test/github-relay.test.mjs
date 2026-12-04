import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-github-relay-'));
process.env.ARENA_BRIDGE_HOME = tmp;
const { createGitHubClient, runGitHubRelay } = await import('../src/github-relay.mjs');

test('GitHub client lists relay issues and excludes pull requests', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [
        { number: 1, title: '[arena-bridge] request', user: { login: 'owner' } },
        { number: 2, title: 'unrelated', user: { login: 'owner' } },
        { number: 3, title: '[arena-bridge] PR', pull_request: {} },
      ],
    };
  };
  const client = createGitHubClient({ token: 'test-token', fetchImpl, log: () => {} });
  const issues = await client.listOpenIssues('owner/mailbox');
  assert.deepEqual(issues.map((issue) => issue.number), [1]);
  assert.match(urls[0], /repos\/owner\/mailbox\/issues/);
});

test('relay executes an allowed request once, publishes result, and closes issue', async () => {
  const calls = [];
  const issue = {
    number: 7,
    title: '[arena-bridge] test',
    user: { login: 'allowed-agent', id: 42 },
    body: JSON.stringify({
      protocol: 'arena-bridge/v1',
      request_id: 'request-7',
      device: 'test-mac',
      tool: 'sysinfo',
      args: {},
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    }),
  };
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    if (String(url).includes('/issues?')) {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [issue] };
    }
    if (String(url).includes('/comments') && method === 'GET') {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
    }
    if (String(url).includes('/comments') && method === 'POST') {
      calls.push(JSON.parse(options.body).body);
      return { ok: true, status: 201, headers: { get: () => null }, json: async () => ({ id: calls.length }) };
    }
    if (String(url).endsWith('/issues/7') && method === 'PATCH') {
      calls.push('closed');
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ state: 'closed' }) };
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  let relay;
  const engine = { call: async (tool, args, context) => {
    assert.equal(tool, 'sysinfo');
    assert.deepEqual(args, {});
    assert.equal(context.source.channel, 'github');
    return { ok: true, result: 'done' };
  } };
  relay = runGitHubRelay({
    device: 'test-mac',
    githubRelay: {
      repository: 'owner/mailbox',
      token: 'test-token',
      allowedActors: ['allowed-agent'],
      pollIntervalMs: 5000,
    },
  }, engine, {
    fetchImpl,
    log: () => {},
    sleepImpl: async () => relay.stop(),
  });
  await relay.done;
  assert.equal(calls.filter((item) => typeof item === 'string' && item.includes('arena-bridge:claimed')).length, 1);
  assert.equal(calls.filter((item) => typeof item === 'string' && item.includes('arena-bridge:result')).length, 1);
  assert.equal(calls.at(-1), 'closed');
  assert.equal(fs.existsSync(path.join(tmp, 'github-relay-state.json')), true);
});

test('relay rejects requests from actors outside the allowlist', async () => {
  const comments = [];
  const issue = {
    number: 8,
    title: '[arena-bridge] unauthorized',
    user: { login: 'stranger', id: 999 },
    body: JSON.stringify({
      protocol: 'arena-bridge/v1', request_id: 'request-8', device: 'test-mac',
      tool: 'sysinfo', args: {}, expires_at: new Date(Date.now() + 60_000).toISOString(),
    }),
  };
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes('/issues?')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => [issue] };
    if (String(url).includes('/comments') && (!options.method || options.method === 'GET')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
    if (String(url).includes('/comments') && options.method === 'POST') {
      comments.push(JSON.parse(options.body).body);
      return { ok: true, status: 201, headers: { get: () => null }, json: async () => ({ id: 1 }) };
    }
    if (String(url).endsWith('/issues/8') && options.method === 'PATCH') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    throw new Error(`Unexpected request: ${url}`);
  };
  let relay;
  let executions = 0;
  relay = runGitHubRelay({
    device: 'test-mac',
    githubRelay: { repository: 'owner/mailbox', token: 'test-token', allowedActors: ['allowed-agent'], pollIntervalMs: 5000 },
  }, { call: async () => { executions++; return { ok: true }; } }, {
    fetchImpl, log: () => {}, sleepImpl: async () => relay.stop(),
  });
  await relay.done;
  assert.equal(executions, 0);
  assert.ok(comments.some((body) => body.includes('request author is not allowed')));
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));


test('GitHub client aborts timed-out requests and records timing diagnostics', async () => {
  const logs = [];
  const client = createGitHubClient({
    token: 'test-token',
    requestTimeoutMs: 100,
    log: (message) => logs.push(message),
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted by signal')), { once: true });
    }),
  });
  await assert.rejects(
    client.request('https://api.github.com/repos/owner/mailbox/issues', { retries: 0 }),
    (error) => error.code === 'ETIMEDOUT' && /100ms/.test(error.message),
  );
  assert.ok(logs.some((line) => line.includes('request start') && line.includes('timeout_ms=100')));
  assert.ok(logs.some((line) => line.includes('request failed') && line.includes('timeout_ms=100')));
});

test('GitHub client retries transient HTTP failures and logs the recovery', async () => {
  const logs = [];
  const delays = [];
  let calls = 0;
  const client = createGitHubClient({
    token: 'test-token',
    log: (message) => logs.push(message),
    sleepImpl: async (ms) => delays.push(ms),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: (name) => name === 'retry-after' ? '0.002' : null },
          text: async () => 'temporarily unavailable',
        };
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) };
    },
  });
  assert.deepEqual(await client.request('https://api.github.com/repos/owner/mailbox'), { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [2]);
  assert.ok(logs.some((line) => line.includes('status=503')));
  assert.ok(logs.some((line) => line.includes('request retry scheduled')));
  assert.ok(logs.some((line) => line.includes('request completed')));
});


test('relay attaches browser screenshots and includes the image URL in the result', async () => {
  const comments = [];
  let uploaded = false;
  const issue = {
    number: 19,
    title: '[arena-bridge] screenshot',
    user: { login: 'allowed-agent', id: 42 },
    body: JSON.stringify({
      protocol: 'arena-bridge/v1', request_id: 'request-shot', device: 'test-mac',
      tool: 'chrome_screenshot', args: {}, expires_at: new Date(Date.now() + 60_000).toISOString(),
    }),
  };
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    if (String(url).includes('/issues?')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => [issue] };
    if (String(url).includes('/comments') && method === 'GET') {
      const items = uploaded ? [{
        id: 77,
        html_url: 'https://github.com/owner/mailbox/issues/19#issuecomment-77',
        body: '<!-- arena-bridge:screenshot issue=19 -->\\n![Browser UI screenshot](https://github.com/user-attachments/assets/shot-19)',
      }] : [];
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => items };
    }
    if (String(url).includes('/comments') && method === 'POST') {
      comments.push(JSON.parse(options.body).body);
      return { ok: true, status: 201, headers: { get: () => null }, json: async () => ({ id: comments.length }) };
    }
    if (String(url).endsWith('/issues/19') && method === 'PATCH') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ state: 'closed' }) };
    throw new Error('Unexpected request: ' + method + ' ' + url);
  };
  let relay;
  let uploadedArgs;
  const engine = { call: async () => ({ ok: true, tab_id: 'tab-1', image_base64: Buffer.from('png-data').toString('base64'), bytes: 7 }) };
  relay = runGitHubRelay({
    device: 'test-mac',
    githubRelay: { repository: 'owner/mailbox', token: 'relay-token', allowedActors: ['allowed-agent'], pollIntervalMs: 5000 },
  }, engine, {
    fetchImpl,
    log: () => {},
    uploadScreenshotImpl: async (args) => {
      uploaded = true;
      uploadedArgs = args;
      return { bytes: 7 };
    },
    sleepImpl: async () => relay.stop(),
  });
  await relay.done;
  assert.equal(uploadedArgs.repository, 'owner/mailbox');
  assert.equal(uploadedArgs.issueNumber, 19);
  assert.equal(uploadedArgs.token, 'relay-token');
  assert.deepEqual(uploadedArgs.buffer, Buffer.from('png-data'));
  const resultComment = comments.find((body) => body.includes('arena-bridge:result'));
  assert.match(resultComment, /https:\/\/github\.com\/user-attachments\/assets\/shot-19/);
  assert.doesNotMatch(resultComment, /image_base64/);
  assert.ok(comments.at(-1).includes('arena-bridge:result'));
});
