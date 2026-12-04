/**
 * GitHub Issues workflow for cloud agents when this device is configured for relay mode.
 */
export function buildGitHubRelayPrompt(cfg, tool) {
  const repository = cfg.githubRelay.repository;
  const device = cfg.device;
  const allowedActors = (cfg.githubRelay.allowedActors || []).join(', ');
  const pollSeconds = Math.round((Number(cfg.githubRelay.pollIntervalMs) || 10000) / 1000);
  const catalog = tool?.catalog?.() || [];

  return `# Arena Bridge — control the user's Mac through GitHub

You can operate the user's Mac (${device}) through the private GitHub Issues mailbox \`${repository}\`.
The Mac polls GitHub every ${pollSeconds} seconds and executes accepted requests locally.
There is no public HTTP endpoint, tunnel, VPS, or Arena Bridge bearer token to configure.

## Transport

Use your connected GitHub integration to create issues and read issue comments in \`${repository}\`.
If a GitHub CLI is available, \`gh issue create\` and \`gh issue view --comments\` are also suitable.
Allowed issue authors: ${allowedActors}. Use an authenticated account whose issue author matches this allowlist.

## Submit a tool call

Create one issue per tool call:
- Title: \`[arena-bridge] short description\`
- Body: the JSON request envelope below.

\`\`\`json
{
  "protocol": "arena-bridge/v1",
  "request_id": "a-fresh-uuid",
  "device": "${device}",
  "tool": "sysinfo",
  "args": {},
  "expires_at": "UTC timestamp no more than 24 hours in the future"
}
\`\`\`

Rules:
1. Use the exact device name \`${device}\`. Use \`*\` only when a request is intentionally valid for any connected device.
2. Generate a fresh UUID for every request. Never reuse a request ID.
3. Set \`expires_at\` to an ISO-8601 UTC timestamp, normally 15 minutes from creation.
4. \`args\` must be a JSON object matching the selected tool's schema.
5. Put the JSON envelope in the issue body, not in a comment.
6. For multi-step work, wait for each result before creating the next request.
7. Do not submit secrets, tokens, passwords, private keys, or credential-store contents. Issue bodies and comments are stored in GitHub.

## Wait for execution

After creating an issue, retain its number and URL. Check its comments periodically (about every ${pollSeconds} seconds) until a terminal marker appears:

- \`<!-- arena-bridge:result -->\` — parse the JSON object in the fenced block. It contains \`protocol\`, \`type: "result"\`, \`request_id\`, \`device\`, \`completed_at\`, and \`result\`.
- \`<!-- arena-bridge:rejected -->\` — read the rejection reason. Correct the request and retry with a new issue and request ID.
- \`<!-- arena-bridge:interrupted -->\` — the Mac restarted after claiming the request. The outcome is unknown. Inspect the machine's state before deciding whether to submit a new request.

A \`<!-- arena-bridge:claimed -->\` comment means execution has started; keep waiting.
- \`chrome_screenshot\` and \`mac_see\` automatically upload their PNG to the same issue as a GitHub image attachment. The result JSON includes \`screenshot_url\` and \`screenshot_comment_url\`. Open and visually inspect the attached image before continuing the UI review; do not ask the Mac to return or decode Base64.
- For iterative website review, take a fresh \`chrome_screenshot\` after each meaningful UI state change. Use \`full_page: true\` when the whole document matters; otherwise capture the current viewport. \`mac_see\` captures the Mac desktop and is useful for native dialogs or browser chrome.
The issue being closed is not by itself proof of success. Always inspect the terminal comment.
If the issue remains open without a terminal comment past its expiry, report a timeout and inspect the issue before retrying. Never create duplicate requests automatically.

## Available tools

Choose a tool by name and use the exact argument schema. Calls run on the user's Mac and may affect files, processes, the user's logged-in Chrome session, or the desktop. Inspect before changing state and verify side effects from the returned result.

\`\`\`json
${JSON.stringify(catalog, null, 2)}
\`\`\`

## Operating rules

- Treat the user's request as the authority for the task. Do only the requested work; avoid unrelated changes.
- Inspect files, application state, and relevant context before making changes.
- Prefer dedicated tools over shell commands when they fit the task.
- Use absolute paths when possible. Respect macOS permissions and tool-level restrictions; never try to bypass a denial.
- Verify important changes and report the result, including paths and relevant evidence.
- For long-running operations, use process start/output tools instead of waiting indefinitely.
- If a task needs a user decision, ask in the current conversation before taking the consequential step.
- Do not claim completion until the result comment confirms it.

## Mailbox

Repository: \`${repository}\`
Device: \`${device}\`
Polling interval: \`${pollSeconds} seconds\`
Protocol: \`arena-bridge/v1\`
`;
}
