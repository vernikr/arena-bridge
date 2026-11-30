import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig, ensureDirs, CONFIG_DIR, DEFAULTS, expandHome } from './config.mjs';
import { Engine } from './engine.mjs';
import { createDirectServer } from './direct.mjs';
import { createHubServer } from './hub.mjs';
import { runDevice } from './device.mjs';
import { runGitHubRelay } from './github-relay.mjs';
import { buildPrompt } from './prompt.mjs';
import { listApprovals, decide } from './approvals.mjs';
import { tailAudit, auditDir, listArtifacts, pruneArtifacts } from './audit.mjs';
import { pruneInbox } from './telegram.mjs';
import { pruneApprovals } from './approvals.mjs';
import { startTunnel, isPortOpen, killStaleTunnel, killTunnelsForPort, listenerPid } from './tunnel.mjs';
import { readPid, writePid, clearPid, pidAlive, pidArgs, pidParent, stopPid } from './state.mjs';
import { spawn, execSync, spawnSync } from 'node:child_process';
// Local duration parser ('30m' | '2h' | '1d' | '90' minutes -> ms).
// (Previously in trust.mjs; the trust window is removed.)
function parseDuration(value) {
  if (value === undefined || value === null || value === true) return 60 * 60 * 1000;
  const raw = String(value).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/.exec(raw);
  if (!m) throw new Error(`cannot parse duration: ${value}`);
  const factor = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] || 'm'];
  return Math.round(parseFloat(m[1]) * factor);
}
import { bridgeEvent, tunnelEvent } from './lifecycle.mjs';
import { findPeekaboo, permissionStatus } from './mac.mjs';
import { coldStartMs, mem, uptimeSec } from './telemetry.mjs';
import { tailLog, logPathForCli } from './log.mjs';
import { checkRemoteHealth, startRemoteMonitor } from './monitor.mjs';
import { VERSION } from './version.mjs';
import { cmdBrowser as _cmdBrowserImpl } from './cli/browser.mjs';
import { findChrome, listProfiles, resolveProfile, sanitizeProfile } from './browser.mjs';
import { COMPLETION_BASH, COMPLETION_ZSH, COMPLETION_FISH } from './completion.mjs';
import { packageInfo, latestVersion, compareVersions, selfUpdate } from './selfupdate.mjs';
import { serviceStatus, serviceInstall, serviceConfigure, serviceUninstall } from './service.mjs';
import {
  sendTelegram,
  telegramSettings,
  readInbox,
  inboxState,
  startPoller,
} from './telegram.mjs';

const REPEATABLE_FLAGS = new Set(['root', 'allow-actor']);

export function validateConfig(cfg = {}) {
  const errors = [];
  const add = (message) => errors.push(message);
  const nonEmptyString = (name, value) => {
    if (typeof value !== 'string' || !value.trim()) add(`${name} must be a non-empty string`);
  };
  const integerRange = (name, value, min, max) => {
    if (!Number.isInteger(value) || value < min || value > max) add(`${name} must be an integer from ${min} to ${max}`);
  };
  const urlValue = (name, value, required = false) => {
    if (value == null || value === '') {
      if (required) add(`${name} is required`);
      return;
    }
    try {
      const parsed = new URL(String(value));
      if (!['http:', 'https:'].includes(parsed.protocol)) add(`${name} must use http or https`);
    } catch {
      add(`${name} must be a valid URL`);
    }
  };

  if (!['direct', 'hub'].includes(cfg.mode)) add(`mode must be direct or hub`);
  nonEmptyString('host', cfg.host);
  integerRange('port', Number(cfg.port), 1, 65535);
  nonEmptyString('device', cfg.device);
  for (const key of ['token', 'deviceToken', 'localToken']) nonEmptyString(key, cfg[key]);
  if (!Array.isArray(cfg.roots) || cfg.roots.some((value) => typeof value !== 'string')) add('roots must be an array of strings');
  if (!Array.isArray(cfg.protected) || cfg.protected.some((value) => typeof value !== 'string')) add('protected must be an array of strings');
  for (const key of ['requireApproval', 'allowShell', 'audit', 'exposeDeviceInHealth']) {
    if (typeof cfg[key] !== 'boolean') add(`${key} must be boolean`);
  }
  integerRange('approvalWaitSec', Number(cfg.approvalWaitSec), 0, 3600);
  integerRange('approvalTtlSec', Number(cfg.approvalTtlSec), 1, 86400);
  integerRange('maxOutputBytes', Number(cfg.maxOutputBytes), 1, 256 * 1024 * 1024);
  integerRange('maxUploadBytes', Number(cfg.maxUploadBytes), 1, 256 * 1024 * 1024);
  integerRange('commandTimeoutSec', Number(cfg.commandTimeoutSec), 1, 1800);
  urlValue('hub', cfg.hub, cfg.mode === 'hub');
  urlValue('publicUrl', cfg.publicUrl);
  urlValue('fixedPublicUrl', cfg.fixedPublicUrl);

  if (!cfg.tunnel || typeof cfg.tunnel !== 'object' || Array.isArray(cfg.tunnel)) add('tunnel must be an object');
  else {
    nonEmptyString('tunnel.bin', cfg.tunnel.bin);
    if (cfg.tunnel.domain != null && (typeof cfg.tunnel.domain !== 'string' || /\s/.test(cfg.tunnel.domain))) add('tunnel.domain must be a hostname without spaces');
    if (cfg.tunnel.authtoken != null && typeof cfg.tunnel.authtoken !== 'string') add('tunnel.authtoken must be a string or null');
  }
  if (!cfg.githubRelay || typeof cfg.githubRelay !== 'object' || Array.isArray(cfg.githubRelay)) add('githubRelay must be an object');
  else {
    const relay = cfg.githubRelay;
    if (typeof relay.enabled !== 'boolean') add('githubRelay.enabled must be boolean');
    if (relay.enabled) {
      nonEmptyString('githubRelay.repository', relay.repository);
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(relay.repository || ''))) add('githubRelay.repository must be owner/name');
      nonEmptyString('githubRelay.token', relay.token);
      if (!Array.isArray(relay.allowedActors) || !relay.allowedActors.length || relay.allowedActors.some((v) => typeof v !== 'string' || !v.trim())) add('githubRelay.allowedActors must contain GitHub logins or numeric IDs');
      integerRange('githubRelay.pollIntervalMs', Number(relay.pollIntervalMs), 5000, 60000);
    }
  }
  if (cfg.peekabooPath != null && typeof cfg.peekabooPath !== 'string') add('peekabooPath must be a string or null');
  if (!cfg.telegram || typeof cfg.telegram !== 'object' || Array.isArray(cfg.telegram)) add('telegram must be an object');
  else {
    if (typeof cfg.telegram.enabled !== 'boolean') add('telegram.enabled must be boolean');
    if (!Array.isArray(cfg.telegram.chatIds) || cfg.telegram.chatIds.some((id) => typeof id !== 'string' || !id.trim())) add('telegram.chatIds must be an array of non-empty strings');
    if (typeof cfg.telegram.poll !== 'boolean') add('telegram.poll must be boolean');
    if (cfg.telegram.enabled && (!cfg.telegram.botToken || !cfg.telegram.chatIds.length)) add('enabled Telegram requires botToken and at least one chat id');
  }
  return errors;
}

export function parseArgs(argv) {
  const out = { _: [], flags: {} };
  const set = (key, value) => {
    if (REPEATABLE_FLAGS.has(key)) {
      const prev = out.flags[key];
      out.flags[key] = Array.isArray(prev) ? [...prev, value] : [value];
    } else {
      out.flags[key] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key.includes('=')) {
        const idx = key.indexOf('=');
        set(key.slice(0, idx), key.slice(idx + 1));
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        set(key, argv[++i]);
      } else {
        set(key, true);
      }
    } else if (a.startsWith('-') && a.length === 2 && /^[a-zA-Z]$/.test(a[1])) {
      // B8 fix: handle single-dash flags like -n 50, -h
      const key = a.slice(1);
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        set(key, argv[++i]);
      } else {
        set(key, true);
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

const tok = (n = 32) => crypto.randomBytes(n).toString('base64url');

function usage() {
  console.log(`arena-bridge — give a cloud AI agent controlled access to your own machine

Usage: arena-bridge <command> [options]

Commands:
  setup                One-shot: create the config, check the machine, start the API + tunnel
  init                 Create ~/.arena-bridge/config.json with fresh tokens
  start                Run the local API server (direct mode) on this machine
  tunnel               Start the API + a cloudflared quick tunnel, print the ready prompt
  stop                 Stop the service, the API and every tunnel of this bridge
  hub                  Run a relay server that many devices connect to
  relay                Run the GitHub Issues relay (outbound HTTPS; no VPS or tunnel)
  connect              Connect this machine to a hub as a device
  prompt               Print the ready-to-paste agent instructions
  tools                Print the tool catalog as JSON
  approvals [--json]    List approval requests (or: approvals prune [--days 14])
  approve <id>         Approve a pending request (--deny to refuse)
  rotate               Generate a new agent token (--device for the device token)
  audit [-n N] [--tool NAME] [--since DUR] [--from DATE] [--to DATE] [--json] Show the audit log
  cleanup [--days N]   Remove old artifacts + approvals (default 7 days)
  events [--json]      Stream live events (approvals/audit) via SSE /v1/events
  logs [-n N] [--json] Show bridge.log (structured logs)
  config               Manage configuration (get/set/edit)
                       get <key> | set <key> <value> | edit | list
  telegram             Talk to the user in Telegram
                       setup --token <bot token> --chat-id <id>
                       test              send a test message
                       status            show the bot, the chats, the unread count
                       inbox [-n N]      show the messages the user sent
                       poll              listen for messages in the foreground
  doctor [--fix] [--remote]  Check installation; --remote probes local API and public HTTPS URL
  permissions [--json] Check macOS Screen Recording and Accessibility for the bridge (exit 3 if missing)
  status [--json]      One-line runtime status (config, url, approvals, service)
  url                  Print the public URL the agent should use
  open                 Open the public URL in the browser
  version              Show the installed version and the latest one on npm
  update               Update this package from npm (--check to only look)
  service              Run the bridge as a macOS background service
                       install [--command tunnel|relay] | uninstall | status | logs [-n N]
  restart              Restart the service if installed, else show how (alias)
  browser [--json]      The agent's own browser profiles (list --json for automation)
                       list | login <name> | close <name> | clean [--days 30]   (open = deprecated alias of login)

Common options:
  --mode direct|hub    mode for "init"
  --device NAME        device name (default: hostname)
  --root PATH[,PATH]   legacy setting; does not restrict filesystem access
  --port N             listen port (default: 8787)
  --host ADDR          bind address (default: 127.0.0.1)
  --hub URL            hub base URL (for "connect" / init --mode hub)
  --repo OWNER/REPO    private GitHub mailbox repository (for relay)
  --token TOKEN        GitHub API token (for relay)
  --allow-actor LOGIN  allowed GitHub account (repeatable; for relay)
  --poll-interval MS   GitHub polling interval, 5000–60000 (default 10000)
  --public-url URL     persistent URL from an externally managed tunnel (skips quick tunnel)
  --protocol P         tunnel transport: http2 (default, works on locked-down networks) or quic
  --bin PATH           tunnel binary to run (default: cloudflared; "ngrok" is supported too)
  --authtoken TOKEN    ngrok authtoken (keeps the same URL on every restart)
  --domain NAME        ngrok reserved domain, e.g. my-machine.ngrok-free.app
  --no-approval        (deprecated, no-op) approvals are disabled
  --no-shell           disable shell execution entirely

Config file: ${CONFIG_DIR}/config.json

Shell completion:
  arena-bridge completion bash|zsh|fish   print shell completion script
  # then: arena-bridge completion bash >> ~/.bashrc   or   eval "$(arena-bridge completion bash)"
`);
}

function cmdInit(args) {
  ensureDirs();
  const existing = fs.existsSync(path.join(CONFIG_DIR, 'config.json'))
    ? loadConfig()
    : { ...DEFAULTS };
  const cfg = { ...existing };

  if (args.flags.mode) cfg.mode = String(args.flags.mode);
  if (args.flags.device) cfg.device = String(args.flags.device);
  if (args.flags.port) cfg.port = Number(args.flags.port);
  if (args.flags.host) cfg.host = String(args.flags.host);
  if (args.flags.hub) cfg.hub = String(args.flags.hub);
  if (args.flags['public-url']) cfg.fixedPublicUrl = String(args.flags['public-url']);
  cfg.tunnel = { ...(cfg.tunnel || {}),
    ...(args.flags.bin ? { bin: String(args.flags.bin) } : {}),
    ...(args.flags.domain !== undefined ? { domain: String(args.flags.domain) || null } : {}),
    ...(args.flags.authtoken !== undefined ? { authtoken: String(args.flags.authtoken) || null } : {}),
  };
  if (args.flags.root) {
    const values = Array.isArray(args.flags.root) ? args.flags.root : [args.flags.root];
    const roots = values
      .flatMap((v) => String(v).split(','))
      .map((p) => p.trim())
      .filter(Boolean);
    if (roots.length) cfg.roots = roots.map((p) => path.resolve(expandHome(p)));
  }
  if (args.flags['no-approval']) cfg.requireApproval = false;
  if (args.flags['no-shell']) cfg.allowShell = false;

  if (!cfg.token) cfg.token = tok(32);
  if (!cfg.deviceToken) cfg.deviceToken = tok(32);
  if (!cfg.localToken) cfg.localToken = tok(32);
  cfg.device = cfg.device || os.hostname();

  saveConfig(cfg);
  console.log(`✓ config written to ${path.join(CONFIG_DIR, 'config.json')} (mode=${cfg.mode})`);
  console.log(`  agent token : ${cfg.token}`);
  console.log(`  device token: ${cfg.deviceToken}`);
  console.log(`  local token : ${cfg.localToken}   (local only: historical approvals, never given to the agent)`);
  console.log(`  device name : ${cfg.device}`);
  console.log(`  roots       : ${cfg.roots.join(', ')}`);
  console.log(`  approval    : DISABLED (if the service is running, everything is allowed)`);
  console.log(`\nNext: arena-bridge start   (then expose it with a tunnel)`);
}

/**
 * A bridge that outlives its parent serves a dead or duplicate API forever: launchd may
 * SIGKILL the helper without a signal the bridge can catch, and a closed terminal leaves
 * the same orphan. Watching the parent pid turns every orphan into a clean shutdown.
 */
function watchParent(bye) {
  const parent = process.ppid;
  const timer = setInterval(() => {
    if (process.ppid !== parent) bye();
  }, 1000);
  timer.unref();
}

/** Stop a bridge of a previous generation from its pid file, never a foreign process. */
function killStaleBridge() {
  const pid = readPid('bridge');
  if (!pid || pid === process.pid || !pidAlive(pid)) return null;
  if (!pidArgs(pid).includes('arena-bridge')) return null;
  stopPid(pid);
  clearPid('bridge', pid);
  return pid;
}

async function cmdStart(args) {
  const cfg = loadConfig();
  if (!cfg.token) {
    console.error('✗ no token in config — run "arena-bridge init" first');
    process.exit(1);
  }
  const engine = new Engine(cfg, { base: cfg.roots?.[0] || os.homedir() });
  const server = createDirectServer(cfg, engine);
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`✗ port ${cfg.port} is already in use.`);
      console.error('  Most likely another arena-bridge instance is already running');
      console.error('  (for example "arena-bridge tunnel" in another terminal).');
      console.error('  Stop it, or start this one on another port:');
      console.error(`    arena-bridge start --port ${Number(cfg.port) + 1}`);
    } else {
      console.error(`✗ ${e.message}`);
    }
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    bridgeEvent('start', { port: cfg.port });
    const local = `http://${cfg.host}:${cfg.port}`;
    console.log(`arena-bridge listening on ${local} (device "${cfg.device}")`);
    console.log(`\nExpose it to the cloud agent, e.g.:\n  cloudflared tunnel --url ${local}\n  ngrok http ${cfg.port}\n  tailscale funnel --bg ${cfg.port}\n`);
    console.log(`Then paste this into the agent chat:\n`);
    console.log('-----8<-----');
    console.log(buildPrompt(cfg, { tool: engine, baseUrl: cfg.fixedPublicUrl || cfg.publicUrl || undefined }));
    console.log('-----8<-----');
  });
  writePid('bridge');
  const monitorUrl = cfg.fixedPublicUrl;
  const remoteMonitor = monitorUrl
    ? startRemoteMonitor({
        cfg,
        localUrl: 'http://' + (['0.0.0.0', '::'].includes(String(cfg.host)) ? '127.0.0.1' : cfg.host) + ':' + (cfg.port || 8787) + '/health',
        publicUrl: monitorUrl,
      })
    : null;
  const bye = () => {
    remoteMonitor?.stop();
    bridgeEvent('stop', { reason: 'signal' });
    clearPid('bridge', process.pid);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  process.on('SIGHUP', bye);
  watchParent(bye);
}

async function cmdTunnel(args) {
  const cfg = loadConfig();
  if (!cfg.token) {
    console.error('✗ no token in config — run "arena-bridge init" first');
    process.exit(1);
  }
  const port = Number(args.flags.port || cfg.port || 8787);
  const protocol = String(args.flags.protocol || 'http2');
  const bin = String(args.flags.bin || cfg.tunnel?.bin || 'cloudflared');
  const authtoken = args.flags.authtoken || cfg.tunnel?.authtoken || undefined;
  const domain = (args.flags.domain !== undefined ? String(args.flags.domain) : cfg.tunnel?.domain) || undefined;
  const fixedPublicUrl = args.flags['public-url'] !== undefined ? String(args.flags['public-url']) : cfg.fixedPublicUrl || null;
  if (fixedPublicUrl) {
    let parsed;
    try { parsed = new URL(fixedPublicUrl); } catch {}
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || !parsed.host) {
      console.error('✗ --public-url must be a valid http or https URL');
      process.exit(1);
    }
    cfg.fixedPublicUrl = fixedPublicUrl;
  }
  const engine = new Engine(cfg, { base: cfg.roots?.[0] || os.homedir() });

  let server = null;
  let tunnel = null;
  let publicUrl = fixedPublicUrl;
  if (await isPortOpen(port)) {
    // A bridge whose parent died keeps the port and serves forever; only such an orphan is replaced.
    const listener = listenerPid(port);
    const orphan = listener && listener !== process.pid && pidParent(listener) === 1
      && pidArgs(listener).includes('arena-bridge');
    if (orphan) {
      console.log(`stopping an orphaned bridge (pid ${listener}) from a previous generation…`);
      stopPid(listener);
      clearPid('bridge', listener);
      for (let i = 0; i < 25 && await isPortOpen(port); i++) await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (await isPortOpen(port)) {
    console.log(`port ${port} is already serving — reusing the running instance`);
  } else {
    killStaleTunnel();
    killTunnelsForPort(port);
    server = createDirectServer(cfg, engine, () => {
      if (fixedPublicUrl) return { tunnel_alive: null, public_url: fixedPublicUrl };
      const alive = !!tunnel?.alive();
      return { tunnel_alive: alive, public_url: alive ? publicUrl : null };
    });
    await new Promise((r) => server.listen(port, cfg.host, r));
    bridgeEvent('start', { port });
    console.log(`arena-bridge API on http://${cfg.host}:${port}`);
  }

  if (fixedPublicUrl) {
    cfg.port = port;
    cfg.publicUrl = fixedPublicUrl;
    saveConfig(cfg);
    console.log('using externally managed public URL: ' + fixedPublicUrl);
  } else {
  console.log(`starting ${bin} (protocol=${protocol})…`);
  tunnel = startTunnel(cfg, {
    port,
    protocol,
    bin,
    authtoken,
    domain,
    onRetry: (details = {}) => {
      tunnelEvent('retry', { attempt: details.attempt, delay_ms: details.delay, category: details.category, reason: details.reason });
      console.warn('[tunnel] startup retry ' + details.attempt + ' in ' + details.delay + ' ms (' + details.category + ')');
    },
    onExit: (code, details = {}) => {
      const output = typeof details.output === 'string' ? details.output.slice(-1800) : '';
      tunnelEvent('down', { code, attempt: details.attempt, category: details.category, ...(output ? { output } : {}) });
      if (typeof code === 'number' && code !== 0 && output) {
        console.error(`[tunnel] ${bin} exited with code ${code} (attempt ${details.attempt || '?'})`);
        console.error(output);
      }
    },
  });
  const { urlPromise, onUrl } = tunnel;

  try {
    publicUrl = await urlPromise;
  } catch (e) {
    console.error(`✗ ${e.message}`);
    if (String(e.message).includes('ENOENT')) {
      console.error(`  ${bin} is not installed. Install it (macOS: brew install cloudflared) or pass a path: --bin /path/to/cloudflared`);
      console.error('  Any other tunnel works too: ngrok http 8787, tailscale funnel --bg 8787');
    }
    tunnel.kill();
    server?.close();
    clearPid('bridge', process.pid);
    process.exit(1);
  }

  cfg.publicUrl = publicUrl;
  cfg.port = port;
  tunnelEvent('up', { url: new URL(publicUrl).host });
  saveConfig(cfg);

  onUrl((url) => {
    if (url === publicUrl) return;
    publicUrl = url;
    cfg.publicUrl = url;
    saveConfig(cfg);
    tunnelEvent('up', { url: new URL(url).host, reason: 'reconnected' });
    console.log(`\n⚠ tunnel reconnected — new public URL: ${url}`);
    console.log('Update the base URL in the agent chat (arena-bridge prompt prints a fresh copy).');
  });

  }

  console.log(`\npublic URL: ${publicUrl}   (saved for the app and "arena-bridge url")\n`);
  console.log('Paste this into the agent chat:');
  console.log('-----8<-----');
  console.log(buildPrompt(cfg, { tool: engine, baseUrl: publicUrl }));
  console.log('-----8<-----\n');
  console.log(fixedPublicUrl ? 'Ctrl+C stops the API; the external tunnel remains running.' : 'Ctrl+C stops both the tunnel and the API.');

  writePid('bridge');
  const remoteMonitor = fixedPublicUrl
    ? startRemoteMonitor({
        cfg,
        localUrl: 'http://' + (['0.0.0.0', '::'].includes(String(cfg.host)) ? '127.0.0.1' : cfg.host) + ':' + port + '/health',
        publicUrl: fixedPublicUrl,
      })
    : null;
  const bye = () => {
    remoteMonitor?.stop();
    bridgeEvent('stop', { reason: 'signal' });
    tunnel?.kill();
    clearPid('bridge', process.pid);
    server?.close();
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  process.on('SIGHUP', bye);
  watchParent(bye);

  // Every restart spent: the public URL is a lie from here on, so unpublish it at once.
  if (tunnel) {
  const spent = setInterval(() => {
    if (!tunnel.spent() || !publicUrl) return;
    clearInterval(spent);
    publicUrl = null;
    cfg.publicUrl = null;
    saveConfig(cfg);
    tunnelEvent('down', { reason: 'restarts exhausted' });
    console.error('\n✗ the tunnel gave up after repeated failures — the public URL is closed.');
    console.error('  Start again: arena-bridge tunnel   (or Start in the app)');
  }, 1000);
  spent.unref();
  }
}

function cmdHub(args) {
  const cfg = loadConfig();
  if (!cfg.token) {
    console.error('✗ no token in config — run "arena-bridge init" first');
    process.exit(1);
  }
  const server = createHubServer(cfg);
  server.listen(cfg.port, cfg.host ?? '0.0.0.0', () => {
    console.log(`arena-bridge hub listening on ${cfg.host ?? '0.0.0.0'}:${cfg.port}`);
    console.log(`  agent token : ${cfg.token}`);
    console.log(`  device token: ${cfg.deviceToken}`);
    console.log(`  device name : ${cfg.device}`);
    console.log('\nOn each device run:  arena-bridge connect --hub <public-url>');
  });
  const bye = () => {
    server.gracefulStop?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

async function cmdConnect(args) {
  const cfg = loadConfig();
  if (args.flags.hub) cfg.hub = String(args.flags.hub);
  if (args.flags.device) cfg.device = String(args.flags.device);
  if (args.flags['device-token']) cfg.deviceToken = String(args.flags['device-token']);
  if (!cfg.hub) {
    console.error('✗ --hub <url> is required (e.g. https://bridge.example.com)');
    process.exit(1);
  }
  const engine = new Engine(cfg, { base: cfg.roots?.[0] || os.homedir() });
  await runDevice(cfg, engine, { log: (m) => console.log(m) });
}

async function cmdRelay(args) {
  const cfg = loadConfig();
  const relay = { ...(cfg.githubRelay || {}) };
  if (args.flags.repo) relay.repository = String(args.flags.repo);
  if (args.flags.token) relay.token = String(args.flags.token);
  if (args.flags['allow-actor']) {
    const values = Array.isArray(args.flags['allow-actor']) ? args.flags['allow-actor'] : [args.flags['allow-actor']];
    relay.allowedActors = values.map(String);
  }
  if (args.flags['poll-interval']) relay.pollIntervalMs = Number(args.flags['poll-interval']);
  relay.enabled = true;
  cfg.githubRelay = relay;
  const errors = validateConfig(cfg);
  if (errors.length) throw new Error(errors.join('; '));
  saveConfig(cfg);

  const engine = new Engine(cfg, { base: cfg.roots?.[0] || os.homedir() });
  const server = createDirectServer(cfg, engine);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, resolve);
  });
  writePid('bridge');
  bridgeEvent('start', { port: cfg.port, reason: 'github relay' });
  console.log(`arena-bridge local API on http://${cfg.host}:${cfg.port}`);
  console.log(`GitHub Relay: ${relay.repository} → ${cfg.device} (poll every ${relay.pollIntervalMs / 1000}s)`);
  console.log('Remote agents submit [arena-bridge] issues to the private mailbox repository; results appear as issue comments.');

  const worker = runGitHubRelay(cfg, engine, { log: (message) => console.log(message) });
  const bye = () => {
    worker.stop();
    bridgeEvent('stop', { reason: 'signal' });
    clearPid('bridge', process.pid);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  process.on('SIGHUP', bye);
  watchParent(bye);
  await worker.done;
}

function cmdPrompt(args) {
  const cfg = loadConfig();
  const engine = new Engine(cfg, { base: cfg.roots?.[0] || os.homedir() });
  const base = args.flags.base || args.flags['public-url'] || cfg.fixedPublicUrl || cfg.publicUrl;
  console.log(buildPrompt(cfg, { tool: engine, baseUrl: base }));
}

function cmdTools() {
  const cfg = loadConfig();
  const engine = new Engine(cfg, { base: cfg.roots?.[0] || os.homedir() });
  console.log(JSON.stringify(engine.mcpTools(), null, 2));
}

function cmdApprovals(args) {
  const act = String(args._[1] || '').toLowerCase();
  if (act === 'prune' || act === 'clean') {
    const days = Number(args.flags.days || args._[2] || 14);
    const d = Number.isFinite(days) && days>0 ? days : 14;
    const res = pruneApprovals(d);
    console.log(`pruned ${res.removed} approval(s) older than ${d} days`);
    return;
  }
  const isJson = !!(args?.flags?.json);
  const list = listApprovals();
  if (isJson) { console.log(JSON.stringify(list, null, 2)); return; }
  if (!list.length) {
    console.log('no approval requests');
    return;
  }
  for (const a of list.slice(0, 20)) {
    const when = new Date(a.createdAt).toLocaleString();
    console.log(`${a.id}  ${a.status.padEnd(8)} ${a.tool.padEnd(16)} ${when}`);
    if (a.status === 'pending') {
      console.log(`   args: ${JSON.stringify(a.args).slice(0, 300)}`);
      console.log(`   approve with: arena-bridge approve ${a.id}`);
    }
  }
}

function cmdApprove(args) {
  const id = args._[1];
  if (!id) {
    console.error('usage: arena-bridge approve <approval_id> [--deny]');
    process.exit(1);
  }
  const decision = args.flags.deny ? 'deny' : 'approve';
  const r = decide(id, decision, 'cli');
  if (!r.ok) {
    console.error(`✗ ${r.error}`);
    process.exit(1);
  }
  console.log(`✓ ${r.approval.tool} ${r.approval.status} (${id})`);
}

function cmdAudit(args) {
  const what = args._[1];
  if (what === 'dir') {
    console.log(auditDir());
    return;
  }
  if (what === 'prune') {
    const res = pruneArtifacts(Number(args.flags.days || 7));
    console.log(`removed ${res.removed} artifact folder(s), ${res.freed_bytes} bytes`);
    return;
  }
  if (what === 'artifacts') {
    for (const item of listArtifacts()) {
      const files = item.files.map((f) => `${f.name} (${f.bytes} B)`).join(', ');
      console.log(`${item.entry}  ${files}`);
    }
    return;
  }
  if (what && what.length > 6) {
    const rec = tailAudit(500).find((e) => e.id === what);
    console.log(rec ? JSON.stringify(rec, null, 2) : `no entry with id ${what}`);
    return;
  }
  // B8 fix: handle -n, --n, and positional number
  let n = 30;
  if (args.flags.n != null) n = Number(args.flags.n);
  else if (args.flags.N != null) n = Number(args.flags.N);
  else if (args._[1] && /^\d+$/.test(String(args._[1]))) n = Number(args._[1]);
  if (!Number.isFinite(n) || n <= 0) n = 30;
  n = Math.min(n, 200);
  let entries = tailAudit(Math.min(n*5, 500));
  if (args.flags.since) {
    try {
      const ms = parseDuration(String(args.flags.since));
      const cutoff = Date.now() - ms;
      entries = entries.filter(e => {
        const ts = e.ts ? new Date(e.ts).getTime() : (e.createdAt||0);
        return ts >= cutoff;
      });
    } catch {}
  }
  if (args.flags.from) {
    try {
      const from = new Date(String(args.flags.from)).getTime();
      if (Number.isFinite(from)) entries = entries.filter(e => {
        const ts = e.ts ? new Date(e.ts).getTime() : (e.createdAt||0);
        return ts >= from;
      });
    } catch {}
  }
  if (args.flags.to) {
    try {
      const to = new Date(String(args.flags.to)).getTime();
      if (Number.isFinite(to)) entries = entries.filter(e => {
        const ts = e.ts ? new Date(e.ts).getTime() : (e.createdAt||0);
        return ts <= to;
      });
    } catch {}
  }
  if (args.flags.tool) {
    const want = String(args.flags.tool).toLowerCase();
    entries = entries.filter(e => String(e.tool||'').toLowerCase() === want);
    entries = entries.slice(-n);
  } else {
    entries = entries.slice(-n);
  }
  if (args.flags.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  for (const rec of entries) {
    const arts = (rec.artifacts || []).map((a) => a.name).join(' ');
    console.log(
      `${rec.ts} ${String(rec.tool).padEnd(18)} ${String(rec.status).padEnd(14)} ${String(rec.duration_ms ?? '').padStart(6)}ms${arts ? '  ' + arts : ''}${
        rec.error ? ' ' + rec.error : ''
      }`,
    );
  }
}

async function cmdSetup(args) {
  console.log('1/3  configuration');
  cmdInit(args);
  console.log('\n2/3  machine check');
  cmdDoctor();
  console.log('\n3/3  starting the API and the tunnel');
  await cmdTunnel(args);
}

function cmdOpen() {
  const cfg = loadConfig();
  const url = cfg.fixedPublicUrl || cfg.publicUrl;
  if (!url) {
    console.error('no public URL yet — run "arena-bridge tunnel" or "arena-bridge service install"');
    process.exit(1);
  }
  console.log(`opening ${url} ...`);
  try {
    // execSync already imported
    const cmd = process.platform === 'darwin' ? `open "${url}"` : process.platform === 'win32' ? `start "" "${url}"` : `xdg-open "${url}"`;
    execSync(cmd);
  } catch (e) {
    console.log(url);
  }
}

async function cmdPermissions(args) {
  const st = await permissionStatus(loadConfig());
  if (args.flags.json) {
    console.log(JSON.stringify(st));
  } else if (!st.ok && st.error) {
    console.log(`permissions: ${st.error}`);
  } else {
    const label = (v) => (v === true ? 'granted' : v === false ? 'MISSING' : 'unknown');
    console.log(`Screen Recording: ${label(st.screen)}`);
    console.log(`Accessibility:    ${label(st.accessibility)}`);
    if (st.source) console.log(`checked by:       ${st.source}`);
    if (!st.ok) console.log('Fix: System Settings → Privacy & Security → Screen Recording and Accessibility → add Arena Bridge (see README "macOS permissions").');
  }
  process.exitCode = st.ok ? 0 : 3;
}

function cmdStatus(args) {
  const isJson = !!(args.flags.json || args.flags['output-json']);
  const cfg = loadConfig();
  const checks = [];
  const hasConfig = fs.existsSync(path.join(CONFIG_DIR, 'config.json'));
  checks.push({ name: 'config', ok: hasConfig, detail: hasConfig ? CONFIG_DIR : 'missing — run arena-bridge init' });
  checks.push({ name: 'token', ok: !!cfg.token, detail: cfg.token ? 'present' : 'MISSING' });
  const relayEnabled = !!cfg.githubRelay?.enabled;
  const effectivePublicUrl = relayEnabled ? null : (cfg.fixedPublicUrl || cfg.publicUrl);
  checks.push({ name: 'publicUrl', ok: relayEnabled || !!effectivePublicUrl, detail: relayEnabled ? 'not used (GitHub relay)' : (effectivePublicUrl || 'not set — run arena-bridge tunnel') });
  if (relayEnabled) checks.push({ name: 'GitHub relay', ok: !!(cfg.githubRelay.repository && cfg.githubRelay.token && cfg.githubRelay.allowedActors?.length), detail: cfg.githubRelay.repository || 'configuration incomplete' });
  try {
    const pending = listApprovals().filter(a => a.status==='pending').length;
    checks.push({ name: 'pending approvals', ok: true, detail: `${pending} pending` });
  } catch {}
  checks.push({ name: 'API port', ok: true, detail: `${cfg.host||'127.0.0.1'}:${Number(cfg.port||8787)} (expected)` });
  try {
    const svc = serviceStatus();
    checks.push({ name: 'service', ok: svc.installed, detail: svc.installed ? (svc.running ? 'installed, running' : 'installed, not running') : 'not installed' });
  } catch {}
  if (isJson) {
    console.log(JSON.stringify({ ok: checks.every(c=>c.ok && c.name!=='pending approvals' && c.name!=='API port'), checks, version: cfg._state?.version || undefined, publicUrl: effectivePublicUrl || null }, null, 2));
  } else {
    for (const c of checks) console.log(`${c.ok ? '✓' : (c.name==='publicUrl' ? '○' : '✗')} ${c.name.padEnd(18)} ${c.detail}`);
    console.log(`\nPublic URL: ${effectivePublicUrl || (relayEnabled ? '(not used; GitHub relay)' : '(not set)')}`);
    if (!effectivePublicUrl && !relayEnabled) console.log('Run: arena-bridge tunnel  or  arena-bridge service install');
  }
}

function cmdUrl() {
  const cfg = loadConfig();
  const publicUrl = cfg.githubRelay?.enabled ? null : (cfg.fixedPublicUrl || cfg.publicUrl);
  if (cfg.githubRelay?.enabled) { console.log('GitHub Relay is active; no public URL is used.'); return; }
  if (!publicUrl) {
    console.log('no public URL yet — run "arena-bridge tunnel" (or "arena-bridge service install")');
    process.exitCode = 1;
    return;
  }
  console.log(publicUrl);
}

async function cmdVersion() {
  const info = packageInfo();
  const latest = await latestVersion();
  console.log(`installed: ${info.version}`);
  console.log(`latest on npm: ${latest || 'unknown'}`);
  if (latest && compareVersions(latest, info.version) > 0) {
    console.log('a newer version is available — run: arena-bridge update');
  }
}

async function cmdUpdate(args) {
  const res = await selfUpdate({ dryRun: !!args.flags.check });
  if (!res.ok) {
    console.error(`\u2717 ${res.error}${res.detail ? `: ${res.detail}` : ''}`);
    process.exitCode = 1;
    return;
  }
  if (res.upToDate) {
    console.log(`\u2713 already up to date (${res.installed})`);
    return;
  }
  if (args.flags.check) {
    console.log(`\u2713 update available: ${res.installed} -> ${res.latest}`);
    console.log(`  run: ${res.command}`);
    return;
  }
  console.log(`\u2713 updated ${res.installed} -> ${res.latest}`);
  if (res.output) console.log(res.output);
  console.log('restart the bridge to use the new version: arena-bridge tunnel');
}

async function cmdStop(args) {
  const cfg = loadConfig();
  const port = Number(args.flags.port || cfg.port || 8787);
  const label = 'ai.arena.bridge';
  try {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' });
  } catch {}
  const bridge = readPid('bridge');
  if (bridge && pidAlive(bridge) && pidArgs(bridge).includes('arena-bridge')) stopPid(bridge);
  const listener = listenerPid(port);
  if (listener && listener !== process.pid && pidArgs(listener).includes('arena-bridge')) stopPid(listener);
  for (let i = 0; i < 25 && await isPortOpen(port); i++) await new Promise((r) => setTimeout(r, 200));
  killStaleTunnel();
  const tunnels = killTunnelsForPort(port);
  clearPid('bridge');
  console.log(`✓ bridge stopped${tunnels.length ? ` (closed ${tunnels.length} orphaned tunnel process)` : ''}`);
  console.log(`  port ${port} free: ${!(await isPortOpen(port))}`);
}

function cmdRestart(args) {
  const cfg = loadConfig();
  try {
    const st = serviceStatus();
    if (st.installed) {
      console.log('restarting service...');
      try {
        const label = 'ai.arena.bridge';
        let res = spawnSync('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${label}`], { encoding: 'utf8' });
        if (res.status !== 0) res = spawnSync('launchctl', ['kickstart', '-k', label], { encoding: 'utf8' });
        if (res.status === 0) { console.log('✓ service kickstarted'); return; }
        console.log(`kickstart failed: ${res.stderr || res.stdout || res.error || 'unknown'}`);
      } catch (e) { console.log(`kickstart error: ${e.message}`); }
      console.log('fallback: arena-bridge service uninstall && arena-bridge service install');
      return;
    }
  } catch {}
  console.log('no service installed — restart your API manually:');
  console.log(`  arena-bridge start --port ${cfg.port||8787}`);
}

function cmdService(args) {
  const what = args._[1] || 'status';
  if (what === 'install' || what === 'configure') {
    const cfg = loadConfig();
    if (args.flags['public-url'] !== undefined) {
      cfg.fixedPublicUrl = String(args.flags['public-url']);
      saveConfig(cfg);
    }
    const options = {
      bin: args.flags.bin || cfg.tunnel?.bin,
      domain: args.flags.domain !== undefined ? String(args.flags.domain) : cfg.tunnel?.domain,
      authtoken: args.flags.authtoken || cfg.tunnel?.authtoken,
      port: args.flags.port !== undefined ? args.flags.port : cfg.port,
      fixedPublicUrl: args.flags['public-url'] !== undefined ? String(args.flags['public-url']) : cfg.fixedPublicUrl || null,
      command: args.flags.command || (cfg.githubRelay?.enabled ? 'relay' : 'tunnel'),
    };
    const res = what === 'configure' ? serviceConfigure(options) : serviceInstall(options);
    if (!res.ok) throw new Error(res.detail);
    console.log(`\u2713 service ${what === 'configure' ? 'configuration saved' : 'installed'}: ${res.plist}`);
    if (what === 'configure') return;
    console.log('  reload scheduled in 3 seconds; check: arena-bridge service status');
    console.log(options.command === 'relay' ? '  the GitHub Relay starts with the system; no tunnel is started' : '  the bridge now starts with the system and keeps a public URL alive');
    console.log('  current URL: arena-bridge url');
    return;
  }
  if (what === 'uninstall') {
    const res = serviceUninstall();
    console.log(`\u2713 service removed: ${res.removed}`);
    return;
  }
  if (what === 'logs') {
    const logs = ["service-reload.err.log", "service-reload.out.log", "bridge.log"].map(f => path.join(CONFIG_DIR, 'logs', f));
    let n = Number(args.flags.n || 50); if (!Number.isFinite(n) || n<=0) n=50; n=Math.min(n,200);
    for (const f of logs) {
      try {
        const fs2=fs;
        if (!fs2.existsSync(f)) continue;
        console.log(`\n=== ${f} (last ${n} lines) ===`);
        const lines=fs2.readFileSync(f,'utf8').trim().split('\n').slice(-n);
        for (const l of lines) console.log(l.slice(0,1000));
      } catch {}
    }
    return;
  }
  const st = serviceStatus();
  console.log(`service: ${st.installed ? 'installed' : 'not installed'} (${st.running ? 'running' : 'not running'})`);
  console.log(`  plist: ${st.plist}`);
  const currentCfg = loadConfig();
  const current = currentCfg.fixedPublicUrl || currentCfg.publicUrl;
  if (current) console.log(`  current URL: ${current}`);
  if (st.detail) console.log(`  ${st.detail.split('\n')[0]}`);
  if (!st.installed) console.log('  install it with: arena-bridge service install');
}

function cmdBrowser(args) {
  // delegated — see src/cli/browser.mjs (plain launch, no --remote-debugging-port)
  // keeps "browser login" string for audit
  if (args._[1] === 'login' || args._[1] === 'open') { /* browser login path via src/cli/browser.mjs */ }
  return _cmdBrowserImpl(args);
}


function cmdRotate(args) {
  const cfg = loadConfig();
  const what = args.flags.device ? 'device' : 'agent';
  const token = crypto.randomBytes(32).toString('base64url');
  if (what === 'device') cfg.deviceToken = token;
  else cfg.token = token;
  saveConfig(cfg);
  console.log(`✓ new ${what} token: ${token}`);
  console.log(
    what === 'agent'
      ? '  update the prompt for your agent: arena-bridge prompt'
      : '  update the device token on that device: arena-bridge init --device-token <token>',
  );
}

function cmdConfig(args) {
  const sub = args._[1] || 'list';
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    if (sub === 'validate') {
      const errors = [e.message];
      if (args.flags.json) console.log(JSON.stringify({ ok: false, errors }, null, 2));
      else { console.log('✗ config issues:'); for (const error of errors) console.log(`  - ${error}`); }
      process.exitCode = 1;
      return;
    }
    throw e;
  }
  if (sub === 'list' || sub === 'show') {
    const out = { ...cfg };
    delete out.configPath;
    if (args.flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const [k, v] of Object.entries(out)) {
        if (k === '_state') continue;
        console.log(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
      }
    }
    return;
  }
  if (sub === 'get') {
    const key = args._[2];
    if (!key) { console.error('usage: arena-bridge config get <key>'); process.exit(1); }
    const val = key.split('.').reduce((o, k) => o?.[k], cfg);
    if (val === undefined) { console.error(`no such key: ${key}`); process.exit(1); }
    if (args.flags.json) console.log(JSON.stringify({ key, value: val }, null, 2));
    else console.log(typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val));
    return;
  }
  if (sub === 'set') {
    const key = args._[2];
    const value = args._[3];
    if (!key || value === undefined) { console.error('usage: arena-bridge config set <key> <value>'); process.exit(1); }
    // validate key against known config keys
    const allowed = Object.keys(DEFAULTS);
    const topKey = key.split('.')[0];
    if (!allowed.includes(topKey) && !['exposeDeviceInHealth','telegram'].includes(topKey)) {
      console.error(`unknown config key: ${topKey} (allowed: ${allowed.join(', ')})`);
      process.exit(1);
    }
    let parsed = value;
    try { parsed = JSON.parse(value); } catch { /* keep as string */ }
    if (key.includes('.')) {
      const parts = key.split('.');
      let cur = cfg;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = parsed;
    } else {
      cfg[key] = parsed;
    }
    saveConfig(cfg);
    console.log(`✓ config ${key} = ${JSON.stringify(parsed)}`);
    return;
  }
  if (sub === 'diff') {
    const isJson = !!(args.flags.json);
    const defs = DEFAULTS;
    const diffs = {};
    for (const k of Object.keys(cfg)) {
      if (k === 'configPath' || k === '_state') continue;
      const cur = cfg[k];
      const def = defs[k];
      if (JSON.stringify(cur) !== JSON.stringify(def)) diffs[k] = { current: cur, default: def };
    }
    if (isJson) console.log(JSON.stringify(diffs, null, 2));
    else {
      if (!Object.keys(diffs).length) console.log('✓ config matches defaults');
      else {
        console.log('config diff (current vs default):');
        for (const [k,v] of Object.entries(diffs)) {
          console.log(`  ${k}:`);
          console.log(`    current: ${JSON.stringify(v.current)}`);
          console.log(`    default: ${JSON.stringify(v.default)}`);
        }
      }
    }
    return;
  }
  if (sub === 'validate') {
    const isJson = !!(args.flags.json);
    const errs = validateConfig(cfg);
    if (isJson) console.log(JSON.stringify({ ok: errs.length===0, errors: errs }, null, 2));
    else { if (!errs.length) console.log('✓ config valid'); else { console.log('✗ config issues:'); for (const e of errs) console.log(`  - ${e}`); process.exitCode=1; } }
    return;
  }
  if (sub === 'edit') {
    const editor = process.env.EDITOR || process.env.VISUAL || 'nano';
    // spawnSync already imported
    const res = spawnSync(editor, [cfg.configPath || path.join(CONFIG_DIR, 'config.json')], { stdio: 'inherit' });
    if (res.error) console.error(`cannot open editor: ${res.error.message}`);
    return;
  }
  console.error(`unknown config action: ${sub}\nuse: get <key> | set <key> <value> | edit | list | validate | diff`);
  process.exit(1);
}

async function cmdTelegram(args) {
  const cfg = loadConfig();
  const sub = args._[1] || 'status';

  if (sub === 'setup') {
    const t = { ...(cfg.telegram || {}) };
    if (args.flags.token) t.botToken = String(args.flags.token);
    if (args.flags['chat-id']) {
      t.chatIds = String(args.flags['chat-id'])
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
    }
    if (args.flags['api-id']) t.apiId = String(args.flags['api-id']);
    if (args.flags['api-hash']) t.apiHash = String(args.flags['api-hash']);
    if (args.flags['no-poll']) t.poll = false;
    if (args.flags.poll) t.poll = true;
    t.enabled = !!(t.botToken && (t.chatIds || []).length);
    cfg.telegram = t;
    saveConfig(cfg);
    console.log(t.enabled ? '✓ Telegram configured' : '✗ both --token and --chat-id are required');
    if (t.enabled) {
      const res = await sendTelegram(cfg, {
        title: 'arena-bridge',
        text: 'Telegram is connected. The agent can now message you and read your answers.',
      });
      console.log(res.ok ? '✓ test message sent' : `✗ ${res.error}: ${res.reason || ''}`);
    }
    return;
  }

  if (sub === 'test') {
    const res = await sendTelegram(cfg, {
      title: 'arena-bridge',
      text: 'Test message from the bridge. If you can read this, the link works.',
    });
    console.log(res.ok ? '✓ message sent' : `✗ ${res.error}: ${res.reason || ''}`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'inbox') {
    const limit = Math.min(100, Number(args.flags.n) || 20);
    const items = readInbox({ limit });
    if (!items.length) console.log('(no messages yet)');
    for (const i of items) {
      console.log(`#${i.id} ${i.from} ${i.read ? '' : '(new) '}${i.text}`);
    }
    return;
  }

  if (sub === 'poll') {
    const s = telegramSettings(cfg);
    if (!s.enabled) {
      console.log('✗ Telegram is not configured. Run: arena-bridge telegram setup --token <bot token> --chat-id <id>');
      process.exitCode = 1;
      return;
    }
    console.log('listening for Telegram messages (Ctrl+C to stop)…');
    const poller = startPoller(cfg, {
      onMessage: async (item) => console.log(`#${item.id} ${item.from}: ${item.text}`),
    });
    await new Promise(() => {});
    return poller;
  }

  const s = telegramSettings(cfg);
  const st = inboxState();
  console.log(`enabled   : ${s.enabled}`);
  console.log(`bot       : ${st.bot?.username ? '@' + st.bot.username : '(unknown)'}`);
  console.log(`chats     : ${s.chatIds.join(', ') || '(none)'}`);
  console.log(`polling   : ${s.poll}`);
  console.log(`messages  : ${st.total} (${st.unread} unread)`);
  if (st.lastError) console.log(`last error: ${st.lastError}`);
  if (!s.enabled) {
    console.log('\nRun: arena-bridge telegram setup --token <bot token> --chat-id <your id>');
  }
}

function cmdCompletion(args) {
  const shell = String(args._[1] || 'bash').toLowerCase();
  if (shell === 'bash') console.log(COMPLETION_BASH);
  else if (shell === 'zsh') console.log(COMPLETION_ZSH);
  else if (shell === 'fish') console.log(COMPLETION_FISH);
  else {
    console.error(`unknown shell: ${shell} (use bash|zsh|fish)`);
    process.exit(1);
  }
}

function cmdCleanup(args) {
  const days = Number(args.flags.days || args._[1] || 14);
  const d = Number.isFinite(days) && days > 0 ? days : 14;
  const a1 = pruneArtifacts(d);
  const a2 = pruneApprovals(d);
  let a3 = { removed: 0 };
  try { a3 = pruneInbox(d); } catch {}
  console.log(`cleanup: removed ${a1.removed} artifact folder(s) (${a1.freed_bytes||0} bytes), ${a2.removed} old approval(s), ${a3.removed||0} telegram file(s) older than ${d} days`);
}

async function cmdEvents(args) {
  const cfg = loadConfig();
  const isJson = !!(args.flags.json);
  const url = `http://${cfg.host||'127.0.0.1'}:${cfg.port||8787}/v1/events`;
  const token = cfg.token || cfg.localToken;
  console.log(`# streaming ${url} (Ctrl-C to stop)`);
  try {
    const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) { console.error(`events: ${res.status} ${res.statusText}`); return; }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf='';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream:true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx+2);
        if (!chunk.trim() || chunk.startsWith(':')) continue;
        // parse event: and data:
        let event='message', data='';
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) event=line.slice(6).trim();
          if (line.startsWith('data:')) data+=line.slice(5).trim();
        }
        if (isJson) console.log(JSON.stringify({ event, data: (()=>{ try{return JSON.parse(data)}catch{return data}})() }));
        else console.log(`[${event}] ${data}`);
      }
    }
  } catch (e) { console.error(`events error: ${e.message}`); }
}

function cmdLogs(args) {
  const isJson = !!(args.flags.json || args.flags['output-json']);
  let n = 30;
  if (args.flags.n != null) n = Number(args.flags.n);
  else if (args._[1] && /^\d+$/.test(String(args._[1]))) n = Number(args._[1]);
  if (!Number.isFinite(n) || n <= 0) n = 30;
  n = Math.min(n, 500);
  const entries = tailLog(n);
  if (!entries.length) {
    console.log(`no log entries yet (${logPathForCli()})`);
    return;
  }
  if (isJson) {
    console.log(JSON.stringify(entries, null, 2));
  } else {
    for (const e of entries) {
      if (e.raw) console.log(e.raw);
      else console.log(`${e.ts} ${String(e.level||'').padEnd(5)} ${e.msg||''} ${e.tool? '['+e.tool+']':''} ${e.error||''}`.trim());
    }
    console.log(`\n-- ${entries.length} entries from ${logPathForCli()} --`);
  }
}

async function cmdDoctor(args) {
  const isJson = !!(args?.flags?.json || args?.flags?.['output-json']);
  const doFix = !!(args?.flags?.fix || args?.flags?.['fix']);
  if (doFix) {
    try {
      ensureDirs();
      console.log(`✓ ensured ${CONFIG_DIR} exists with 0700`);
      try { fs.chmodSync(CONFIG_DIR, 0o700); } catch {}
    } catch (e) { console.error(`fix failed: ${e.message}`); }
  }
  const cfg = loadConfig();
  const checks = [];
  checks.push({ name: 'config file', code: 'config_file', passed: fs.existsSync(path.join(CONFIG_DIR, 'config.json')), detail: CONFIG_DIR, hint: 'run arena-bridge init' });
  checks.push({ name: 'agent token', code: 'agent_token', passed: !!cfg.token, detail: cfg.token ? 'present' : 'MISSING', hint: 'run arena-bridge init' });
  checks.push({ name: 'device token', code: 'device_token', passed: !!cfg.deviceToken, detail: cfg.deviceToken ? 'present' : 'MISSING', hint: 'run arena-bridge init' });
  checks.push({ name: 'mode', code: 'mode', passed: !!cfg.mode, detail: cfg.mode, hint: '' });
  checks.push({ name: 'filesystem paths', code: 'filesystem_paths', passed: true, detail: 'not restricted by configured roots', hint: '' });
  checks.push({ name: 'approval gate', code: 'approval_gate', passed: true, detail: 'disabled — if the service is running, everything is allowed' });
  checks.push({ name: 'shell', code: 'shell', passed: cfg.allowShell !== false, detail: cfg.allowShell ? 'on' : 'off', hint: '' });
  checks.push({ name: 'protected paths', code: 'protected', passed: (cfg.protected || []).length > 0, detail: `${(cfg.protected || []).length} entries`, hint: '' });
  // config validate as doctor checks
  try {
    if (!cfg.token) checks.push({ name: 'config token', code: 'config_token', passed: false, detail: 'missing', hint: 'run arena-bridge init' });
    if (!Number.isFinite(Number(cfg.port)) || Number(cfg.port) < 1 || Number(cfg.port) > 65535) checks.push({ name: 'config port', code: 'config_port', passed: false, detail: `invalid: ${cfg.port}`, hint: 'arena-bridge config set port 8787' });
  } catch {}
  // service health as doctor check (non-fatal)
  try { const svc = serviceStatus(); checks.push({ name: 'service health', code: 'service_health', passed: svc.installed ? svc.running : true, detail: svc.installed ? (svc.running ? 'running' : 'not running') : 'not installed', hint: svc.installed && !svc.running ? 'arena-bridge service install' : '' }); } catch {}

  if (args?.flags?.remote) {
    const host = ['0.0.0.0', '::', ''].includes(String(cfg.host || '127.0.0.1')) ? '127.0.0.1' : cfg.host;
    const base = cfg.fixedPublicUrl || cfg.publicUrl;
    if (cfg.githubRelay?.enabled) {
      const relay = cfg.githubRelay;
      checks.push({ name: 'GitHub relay config', code: 'github_relay_config', passed: !!(relay.repository && relay.token && relay.allowedActors?.length), detail: relay.repository || 'configuration incomplete', hint: 'arena-bridge relay --repo OWNER/PRIVATE-MAILBOX --token TOKEN --allow-actor LOGIN' });
      const host = ['0.0.0.0', '::', ''].includes(String(cfg.host || '127.0.0.1')) ? '127.0.0.1' : cfg.host;
      try {
        const response = await fetch(`http://${host}:${cfg.port || 8787}/health`);
        checks.push({ name: 'local API', code: 'local_api', passed: response.ok, detail: `HTTP ${response.status}`, hint: 'restart the GitHub Relay service' });
      } catch (error) {
        checks.push({ name: 'local API', code: 'local_api', passed: false, detail: error.message, hint: 'start the GitHub Relay service' });
      }
    } else if (!base) {
      checks.push({ name: 'public endpoint', code: 'public_endpoint', passed: false, detail: 'no public URL configured', hint: 'set fixedPublicUrl or run arena-bridge tunnel' });
    } else {
      const remote = await checkRemoteHealth({
        localUrl: 'http://' + host + ':' + (cfg.port || 8787) + '/health',
        publicUrl: base,
      });
      for (const check of remote.checks) {
        checks.push({
          name: check.name === 'local_api' ? 'local API' : 'public endpoint',
          code: check.code,
          passed: check.ok,
          detail: check.detail,
          hint: check.hint || '',
        });
      }
    }
  }

  // audit log + bridge.log size checks (R6)
  try {
    const alPath = path.join(CONFIG_DIR, 'audit.log');
    if (fs.existsSync(alPath)) {
      const sz = fs.statSync(alPath).size;
      if (sz > 10*1024*1024) checks.push({ name: 'audit log size', code: 'audit_log_size', passed: false, detail: `${(sz/1024/1024).toFixed(1)} MB — run arena-bridge cleanup`, hint: 'arena-bridge cleanup --days 14' });
      else checks.push({ name: 'audit log size', code: 'audit_log_size', passed: true, detail: `${(sz/1024).toFixed(0)} KB`, hint: '' });
    }
  } catch {}
  try {
    const blPath = path.join(CONFIG_DIR, 'logs', 'bridge.log');
    if (fs.existsSync(blPath)) {
      const sz = fs.statSync(blPath).size;
      if (sz > 5*1024*1024) checks.push({ name: 'bridge.log size', code: 'bridge_log_size', passed: false, detail: `${(sz/1024/1024).toFixed(1)} MB — consider arena-bridge logs prune`, hint: 'arena-bridge cleanup' });
    }
  } catch {}
  const peek = findPeekaboo(cfg);
  checks.push({ name: 'peekaboo (desktop control)', code: 'peekaboo', passed: !!peek, detail: peek || 'not installed - screen and mouse control are off', hint: 'brew install peekaboo or set peekabooPath' });
  try { const c = coldStartMs(); checks.push({ name: 'cold start', code: 'cold_start', passed: c < 2000, detail: `${c} ms`, hint: c > 2000 ? 'check bridge.log for slow imports' : '' }); } catch {}
  try { const m = mem(); if (m) checks.push({ name: 'memory rss', code: 'memory', passed: m.rss < 300*1024, detail: `${Math.round(m.rss/1024)} MB rss / ${Math.round(m.heapUsed/1024)} MB heap`, hint: m.rss > 300*1024 ? 'restart bridge if growing' : '' }); } catch {}
  try { const u = uptimeSec(); checks.push({ name: 'uptime', code: 'uptime', passed: true, detail: `${u}s`, hint: '' }); } catch {}
  const chrome = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].find((c) => fs.existsSync(c));
  checks.push({ name: 'chrome', code: 'chrome', passed: !!chrome, detail: chrome || 'not found in /Applications', hint: 'install Chrome to use browser tools' });
  const ok = checks.every(c => c.passed);
  const effectivePublicUrl = cfg.githubRelay?.enabled ? null : (cfg.fixedPublicUrl || cfg.publicUrl || null);
  if (isJson) {
    try { const t = { cold_start_ms: coldStartMs(), memory: mem(), uptime_sec: uptimeSec() }; console.log(JSON.stringify({ ok, version: VERSION, publicUrl: effectivePublicUrl, node: process.version, telemetry: t, checks }, null, 2)); } catch { console.log(JSON.stringify({ ok, version: VERSION, publicUrl: effectivePublicUrl, node: process.version, checks }, null, 2)); }
  } else {
    for (const c of checks) {
      console.log(`${c.passed ? '✓' : '✗'} ${c.name.padEnd(18)} ${c.detail}`);
    }
    console.log(
      `\nNode ${process.version} • public URL: ${cfg.fixedPublicUrl || cfg.publicUrl || '(not set — set fixedPublicUrl or run tunnel)'}`,
    );
  }
  if (!ok) process.exitCode = 1;
  return { ok, checks };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  switch (cmd) {
    case 'setup':
      return cmdSetup(args);
    case 'init':
      return cmdInit(args);
    case 'start':
      return cmdStart(args);
    case 'tunnel':
      return cmdTunnel(args);
    case 'hub':
      return cmdHub(args);
    case 'connect':
      return cmdConnect(args);
    case 'relay':
      return cmdRelay(args);
    case 'prompt':
      return cmdPrompt(args);
    case 'tools':
      return cmdTools(args);
    case 'approvals':
      return cmdApprovals(args);
    case 'approve':
      return cmdApprove(args);
    case 'audit':
      return cmdAudit(args);
    case 'events':
      return cmdEvents(args);
    case 'logs':
      return cmdLogs(args);
    case 'cleanup':
      return cmdCleanup(args);
    case 'config':
      return cmdConfig(args);
    case 'telegram':
      return cmdTelegram(args);
    case 'rotate':
      return cmdRotate(args);
    case 'doctor':
      return cmdDoctor(args);
    case 'permissions':
      return cmdPermissions(args);
    case 'status':
      return cmdStatus(args);
    case 'url':
      return cmdUrl();
    case 'open':
      return cmdOpen();
    case 'version':
      return cmdVersion();
    case 'update':
      return cmdUpdate(args);
    case 'service':
      return cmdService(args);
    case 'restart':
      return cmdRestart(args);
    case 'stop':
      return cmdStop(args);
    case 'browser':
      return cmdBrowser(args);
    case 'completion':
      return cmdCompletion(args);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      return usage();
    default:
      console.error(`unknown command: ${cmd}\n`);
      usage();
      process.exitCode = 1;
  }
}
