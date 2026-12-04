import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export function findGitHubCli(env = process.env, exists = fs.existsSync) {
  const candidates = [
    env.ARENA_GH_PATH,
    '/opt/local/bin/gh',
    '/usr/local/bin/gh',
    '/opt/homebrew/bin/gh',
    ...(env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'gh')),
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try { return exists(candidate); } catch { return false; }
  }) || null;
}

export function findScreenshotAttachment(comments, marker) {
  const comment = [...(comments || [])].reverse().find((item) => String(item.body || '').includes(marker));
  if (!comment) return null;
  const body = String(comment.body || '');
  const match = body.match(/!\[[^\]]*\]\((https:\/\/github\.com\/user-attachments\/(?:assets|files)\/[^\s)]+)\)/i)
    || body.match(/https:\/\/github\.com\/user-attachments\/(?:assets|files)\/[^\s)]+/i);
  const url = match?.[1] || match?.[0] || null;
  return { url: url?.replace(/[),.]+$/, '') || null, comment_url: comment.html_url || null, comment_id: comment.id || null };
}

/** Upload a PNG to an issue comment using GitHub CLI's supported attachment flow. */
export async function uploadIssueScreenshot({
  repository,
  issueNumber,
  token,
  marker,
  buffer,
  filePath,
  log = () => {},
  env = process.env,
  execFileImpl = execFileAsync,
  timeoutMs = 90_000,
} = {}) {
  if (!token) throw new Error('GitHub screenshot upload requires the relay token');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repository || ''))) {
    throw new Error('GitHub screenshot upload requires repository owner/name');
  }
  if (!/^\d+$/.test(String(issueNumber || ''))) throw new Error('GitHub screenshot upload requires an issue number');

  let uploadPath = filePath;
  let tempDir;
  try {
    if (buffer) {
      const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      if (!bytes.length) throw new Error('Screenshot is empty');
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error('Screenshot exceeds GitHub issue attachment limit (10 MiB)');
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-bridge-shot-'));
      uploadPath = path.join(tempDir, 'screenshot.png');
      fs.writeFileSync(uploadPath, bytes, { mode: 0o600 });
    }
    if (!uploadPath) throw new Error('Screenshot file path or image buffer is required');
    const stat = fs.statSync(uploadPath);
    if (!stat.isFile() || stat.size === 0) throw new Error('Screenshot file is empty');
    if (stat.size > MAX_ATTACHMENT_BYTES) throw new Error('Screenshot exceeds GitHub issue attachment limit (10 MiB)');
    if (!/\.(png|jpe?g|webp)$/i.test(uploadPath)) throw new Error('Screenshot must be PNG, JPEG, or WebP');

    const gh = findGitHubCli(env);
    if (!gh) throw new Error('GitHub CLI (gh) not found; install it or set ARENA_GH_PATH');
    const args = [
      'issue', 'comment', String(issueNumber),
      '--repo', repository,
      '--body', marker + '\n\nScreenshot captured by Arena Bridge for browser UI review.',
      '--attach', uploadPath + '#Browser UI screenshot',
    ];
    const started = Date.now();
    log('[github-relay] screenshot upload start issue=' + issueNumber + ' bytes=' + stat.size);
    await execFileImpl(gh, args, {
      env: {
        ...env,
        GH_TOKEN: token,
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
        GH_PAGER: 'cat',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    log('[github-relay] screenshot upload command completed issue=' + issueNumber + ' duration_ms=' + (Date.now() - started));
    return { bytes: stat.size };
  } catch (error) {
    log('[github-relay] screenshot upload failed issue=' + issueNumber + ' error=' + error.message);
    throw error;
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
