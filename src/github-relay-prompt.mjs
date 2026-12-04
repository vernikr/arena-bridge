/**
 * Compact GitHub Relay hand-off instructions for agents using the single-file client.
 * Detailed tool schemas live inside bridge.py and are shown one at a time on demand.
 */
export function buildGitHubRelayPrompt(cfg) {
  const repository = cfg.githubRelay.repository;
  const device = cfg.device;
  const allowedActors = (cfg.githubRelay.allowedActors || []).join(', ');
  const pollSeconds = Math.round((Number(cfg.githubRelay.pollIntervalMs) || 10000) / 1000);

  return `# Arena Bridge — access the user's Mac

Use the attached \`bridge.py\` client to operate the user's Mac (${device}) through the private GitHub Issues mailbox \`${repository}\`.
The Mac polls every ${pollSeconds} seconds. The client already contains the mailbox settings and GitHub authentication.

## Start here

Keep \`bridge.py\` in your working directory and use Python 3. It uses only the standard library.

- Get one tool's argument schema when needed: \`python3 bridge.py schema TOOL_NAME\`
- Submit a call and wait for its result: \`python3 bridge.py call TOOL_NAME '{"key":"value"}'\`
- For long operations, submit first and wait separately: \`python3 bridge.py submit TOOL_NAME '{"key":"value"}'\`, then \`python3 bridge.py wait ISSUE_NUMBER\`
- Check a previous request: \`python3 bridge.py result ISSUE_NUMBER\`
- Download screenshot attachments: \`python3 bridge.py download ISSUE_NUMBER\`
- Diagnose GitHub access only when a request fails: \`python3 bridge.py doctor\`

Do not create GitHub issues manually, reproduce the relay protocol, dump the full tool catalog, or inspect your sandbox for local Chrome/Playwright. The tools execute on the user's Mac.

## Working rules

- Inspect relevant state before changing it; verify important side effects from tool results.
- Use only the tool schema requested with \`schema TOOL_NAME\`; the script checks tool names before submitting.
- Treat the user's request as the authority. Avoid unrelated changes.
- Use absolute paths on the Mac. Respect macOS permissions and tool restrictions.
- For browser work, prefer DOM/accessibility inspection and semantic actions. Use screenshots when visual review is useful.
- Screenshot workflow: launch Chrome once with \`chrome_launch\` and the target URL; then call \`chrome_screenshot\` with the same session/tab and \`viewport_width\` + \`viewport_height\` (for example 1536×864). This sets the exact CSS viewport, including in headless mode. Use \`full_page\` for a separate full-page capture. Do not resize with \`window.resizeTo\`, inspect local Playwright/Chromium installations, or launch a second browser to change viewport size.
- \`chrome_screenshot\` and \`mac_see\` automatically attach screenshots to the request issue. Open the returned \`screenshot_url\` directly to inspect them. Do not use \`file_get\` for screenshots or download attachments unless a local copy is specifically needed.
- Never submit credentials or private data as tool arguments unless the user explicitly asks for that operation.
- Do not claim completion until the result confirms it.

## Mailbox

Repository: \`${repository}\`
Device: \`${device}\`
Allowed issue authors: ${allowedActors}
Polling interval: ${pollSeconds} seconds
Protocol: \`arena-bridge/v1\`
`;
}
