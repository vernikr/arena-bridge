import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findGitHubCli, findScreenshotAttachment, uploadIssueScreenshot } from '../src/github-attachments.mjs';

test('finds GitHub-hosted image URL from the marked issue comment', () => {
  const found = findScreenshotAttachment([
    { body: '<!-- old -->\n![old](https://github.com/user-attachments/assets/old)' },
    { id: 12, html_url: 'https://github.com/owner/repo/issues/1#issuecomment-12',
      body: '<!-- arena-bridge:screenshot issue=1 -->\n\n![Browser UI screenshot](https://github.com/user-attachments/assets/abc-123)' },
  ], '<!-- arena-bridge:screenshot issue=1 -->');
  assert.equal(found.url, 'https://github.com/user-attachments/assets/abc-123');
  assert.equal(found.comment_id, 12);
  assert.equal(findScreenshotAttachment([], 'missing'), null);
});

test('finds gh in MacPorts path before relying on the launch environment', () => {
  assert.equal(findGitHubCli({}, (candidate) => candidate === '/opt/local/bin/gh'), '/opt/local/bin/gh');
});

test('uploads a screenshot using gh with the relay token and removes its temporary file', async () => {
  let observed;
  const logs = [];
  const result = await uploadIssueScreenshot({
    repository: 'owner/mailbox',
    issueNumber: 42,
    token: 'test-token',
    marker: '<!-- arena-bridge:screenshot issue=42 -->',
    buffer: Buffer.from('png-bytes'),
    env: { PATH: '', ARENA_GH_PATH: process.execPath },
    log: (message) => logs.push(message),
    execFileImpl: async (binary, args, options) => {
      observed = { binary, args, options, bytes: fs.readFileSync(args.at(-1).split('#')[0]) };
      return { stdout: 'comment created', stderr: '' };
    },
  });
  assert.equal(result.bytes, 9);
  assert.equal(observed.binary, process.execPath);
  assert.deepEqual(observed.bytes, Buffer.from('png-bytes'));
  assert.ok(observed.args.includes('--attach'));
  assert.ok(observed.args.some((arg) => arg.includes('#Browser UI screenshot')));
  assert.equal(observed.options.env.GH_TOKEN, 'test-token');
  assert.equal(observed.options.env.GH_PROMPT_DISABLED, '1');
  assert.ok(logs.some((line) => line.includes('screenshot upload command completed')));
  assert.equal(fs.existsSync(observed.args.at(-1).split('#')[0]), false);
});

test('rejects screenshots larger than GitHub attachment limit before invoking gh', async () => {
  let called = false;
  await assert.rejects(uploadIssueScreenshot({
    repository: 'owner/mailbox',
    issueNumber: 42,
    token: 'test-token',
    marker: 'marker',
    buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    env: { ARENA_GH_PATH: process.execPath },
    execFileImpl: async () => { called = true; },
  }), /10 MiB/);
  assert.equal(called, false);
});
