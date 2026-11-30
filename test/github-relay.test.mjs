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
  const client = createGitHubClient({ token: 'test-token', fetchImpl });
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
