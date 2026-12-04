import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt } from '../src/prompt.mjs';

const catalog = [
  {
    name: 'sysinfo',
    description: 'Return machine information',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

test('GitHub Relay prompt gives compact bridge.py instructions without dumping schemas or HTTP credentials', () => {
  const cfg = {
    device: 'Romans-MacBook-Pro.local',
    host: '127.0.0.1',
    port: 8787,
    token: 'must-not-appear-in-relay-prompt',
    githubRelay: {
      enabled: true,
      repository: 'vernikr-personal/arena-bridge-mailbox',
      allowedActors: ['vernikr-personal'],
      pollIntervalMs: 15000,
    },
  };
  const prompt = buildPrompt(cfg, { tool: { catalog: () => catalog } });

  assert.match(prompt, /GitHub Issues mailbox/);
  assert.match(prompt, /vernikr-personal\/arena-bridge-mailbox/);
  assert.match(prompt, /Romans-MacBook-Pro\.local/);
  assert.match(prompt, /Allowed issue authors: vernikr-personal/);
  assert.match(prompt, /every 15 seconds/);
  assert.match(prompt, /arena-bridge\/v1/);
  assert.match(prompt, /python3 bridge\.py schema TOOL_NAME/);
  assert.match(prompt, /python3 bridge\.py call TOOL_NAME/);
  assert.match(prompt, /python3 bridge\.py download ISSUE_NUMBER/);
  assert.match(prompt, /chrome_screenshot.*mac_see.*automatically attach screenshots/s);
  assert.match(prompt, /screenshot_url/);
  assert.match(prompt, /visual review is useful/);
  assert.match(prompt, /viewport_width.*viewport_height/s);
  assert.match(prompt, /Do not resize with/);
  assert.doesNotMatch(prompt, /"name": "sysinfo"/);
  assert.doesNotMatch(prompt, /arena-bridge:(?:result|rejected|interrupted)/);
  assert.doesNotMatch(prompt, /must-not-appear-in-relay-prompt/);
  assert.doesNotMatch(prompt, /Authorization: Bearer/);
  assert.doesNotMatch(prompt, /https?:\/\//);
});

test('HTTP prompt remains unchanged when GitHub Relay is disabled', () => {
  const cfg = {
    device: 'Mac',
    host: '127.0.0.1',
    port: 8787,
    token: 'legacy-token',
    githubRelay: { enabled: false },
  };
  const prompt = buildPrompt(cfg, {
    baseUrl: 'https://bridge.example',
    tool: { catalog: () => catalog },
  });

  assert.match(prompt, /https:\/\/bridge\.example/);
  assert.match(prompt, /legacy-token/);
  assert.match(prompt, /POST \/call/);
});
