import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const CONFIG_DIR =
  process.env.ARENA_BRIDGE_HOME || path.join(os.homedir(), '.arena-bridge');

export const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
export const AUDIT_PATH = path.join(CONFIG_DIR, 'audit.log');
export const APPROVALS_DIR = path.join(CONFIG_DIR, 'approvals');

export const DEFAULTS = {
  mode: 'direct', // 'direct' = this machine serves the API | 'hub' = relay for many devices
  host: '127.0.0.1',
  port: 8787,
  publicUrl: null, // public base URL (runtime, stored in state.json)
  fixedPublicUrl: null, // persistent URL served by an externally managed tunnel
  token: null, // agent token: the cloud agent authenticates with this
  deviceToken: null, // device token: only a device may use this
  hub: null, // hub base URL, when mode=hub
  device: os.hostname(), // this device's name
  roots: [os.homedir()], // retained for older configs; path access is not restricted by roots
  tunnel: { bin: 'ngrok', domain: null, authtoken: null },
  githubRelay: { enabled: false, repository: null, token: null, allowedActors: [], pollIntervalMs: 10000 },
  protected: [
    '~/.arena-bridge',
    '~/.ssh',
    '~/.gnupg',
    '~/.aws',
    '~/.azure',
    '~/.kube',
    '~/.docker',
    '~/.config/gh',
    '~/.config/gcloud',
    '~/.npmrc',
    '~/.pypirc',
    '~/.netrc',
    '~/.git-credentials',
    '~/Library/Keychains',
    '~/Library/Application Support/Google/Chrome',
    '~/Library/Application Support/Firefox',
    '~/.mozilla',
  ],
  allowShell: true,
  requireApproval: false, // no approval gate: if the service is running, everything is allowed
  approvalWaitSec: 45, // how long the agent blocks waiting for a human
  approvalTtlSec: 900, // how long an approval request stays valid
  peekabooPath: null, // explicit path to the peekaboo binary (macOS desktop control)
  maxOutputBytes: 8 * 1024 * 1024,
  maxUploadBytes: 16 * 1024 * 1024,
  commandTimeoutSec: 120,
  exposeDeviceInHealth: true, // set false to hide hostname from unauthenticated /health
  audit: true,
  telegram: {
    enabled: false, // notify the user in Telegram
    botToken: null, // bot token from @BotFather
    chatIds: [], // chats the bridge may write to
    poll: true, // listen for incoming messages and approval commands
    apiId: null, // optional MTProto app id (not used by the bot)
    apiHash: null, // optional MTProto app hash (not used by the bot)
  },
};

export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function ensureDirs() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(APPROVALS_DIR, { recursive: true, mode: 0o700 });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Read an atomic file and recover a complete temporary replacement after interruption. */
export function readJsonWithRecovery(file) {
  try {
    return readJson(file);
  } catch (primaryError) {
    const tmp = `${file}.tmp`;
    try {
      const recovered = readJson(tmp);
      fs.renameSync(tmp, file);
      return recovered;
    } catch {
      throw primaryError;
    }
  }
}

export function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH) || fs.existsSync(`${CONFIG_PATH}.tmp`)) {
    try {
      fileCfg = readJsonWithRecovery(CONFIG_PATH);
    } catch (e) {
      throw new Error(`Invalid config file ${CONFIG_PATH}: ${e.message}`);
    }
  }
  // Merge state (publicUrl) — state wins if config doesn't have it, for backward compat
  try {
    const statePath = path.join(CONFIG_DIR, 'state.json');
      if (fs.existsSync(statePath) || fs.existsSync(`${statePath}.tmp`)) {
        const state = readJsonWithRecovery(statePath);
      if (state.publicUrl && !fileCfg.publicUrl) fileCfg.publicUrl = state.publicUrl;
      // also expose state for debug
      fileCfg._state = state;
    }
  } catch {}
  const cfg = { ...DEFAULTS, ...fileCfg };
  cfg.roots = (cfg.roots || []).map((p) => path.resolve(expandHome(String(p))));
  cfg.protected = (cfg.protected || []).map((p) => path.resolve(expandHome(String(p))));
  cfg.configPath = CONFIG_PATH;
  return cfg;
}

export function saveConfig(cfg) {
  ensureDirs();
  // B7: publicUrl is runtime state, not user config — store in state.json
  if ('publicUrl' in cfg) {
    try {
      const statePath = path.join(CONFIG_DIR, 'state.json');
      let state = {};
      try { state = readJsonWithRecovery(statePath); } catch {}
      if (cfg.publicUrl) state.publicUrl = cfg.publicUrl;
      else delete state.publicUrl;
      fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
      const tmpS = statePath + '.tmp';
      fs.writeFileSync(tmpS, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmpS, statePath);
    } catch {}
  }
  let existing = {};
  try { existing = readJsonWithRecovery(CONFIG_PATH); } catch {}
  const out = { ...existing };
  for (const [k, v] of Object.entries(cfg)) {
    if (k === 'configPath' || k === '_state' || k === 'publicUrl') continue;
    const def = DEFAULTS[k];
    const already = k in existing;
    if (already || JSON.stringify(v) !== JSON.stringify(def) || ['token','deviceToken','localToken','hub','device','port','host','mode'].includes(k)) {
      out[k] = v;
    }
  }
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}
