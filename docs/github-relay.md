# GitHub Issues relay

GitHub Relay lets a local Arena Bridge device receive remote tool requests through outbound HTTPS polling. It needs no VPS, inbound port, public URL, or tunnel process.

GitHub does not push directly to the Mac. The Mac polls the GitHub REST API (10 seconds by default; configurable from 5 to 60 seconds). GitHub's Issues API has no long-poll endpoint, so this transport has polling latency and consumes API quota.

Each GitHub API request has a 15-second client-side timeout. A timed-out request is aborted and retried up to three times with bounded backoff. The next polling cycle starts after the current cycle finishes, so a slow or unavailable API cannot leave a request waiting indefinitely.

## Requirements

- A dedicated **private** GitHub repository used only as the mailbox. Do not use the public Arena Bridge source repository: requests and results can contain private machine data.
- A GitHub API token configured on the Mac with permission to read and write issues in the mailbox repository.
- GitHub CLI (`gh`) available on the Mac for uploading screenshot attachments. MacPorts installs at `/opt/local/bin/gh`, which the relay checks explicitly.
- The remote agent must be able to create issues and read issue comments in that private repository.
- At least one allowed GitHub login or numeric user ID.

## Configure

```sh
arena-bridge relay \
  --repo OWNER/PRIVATE-MAILBOX \
  --token GITHUB_TOKEN \
  --allow-actor github-login
```

Repeat `--allow-actor` to allow multiple GitHub identities. The token is saved in `~/.arena-bridge/config.json`; it is never printed by the relay. Polling can be changed with `--poll-interval 15000`.

To run the relay at login:

```sh
arena-bridge service install --command relay
```

The local API remains available on its configured loopback address for the desktop app. The public tunnel is not started.

## Agent instructions

When GitHub Relay is enabled, `arena-bridge prompt` prints a compact hand-off for the single-file `bridge.py` client. The macOS app's **Save GitHub agent instructions…** action saves the same text as Markdown. It includes the mailbox and device details plus the minimum workflow; it deliberately omits the full tool catalog.

Give the cloud agent both the saved Markdown instructions and `bridge.py`. The client contains the mailbox configuration, GitHub token, and current tool schemas. It prints only the requested tool schema with `python3 bridge.py schema TOOL_NAME`, creates and polls mailbox issues, parses results, and can download screenshot attachments. No separate prompt or tools dump is required. The client uses only Python 3 standard-library modules.

## Submit a request

The remote agent creates an issue in the private mailbox repository. The title must start with `[arena-bridge]`. The body is a JSON envelope:

```json
{
  "protocol": "arena-bridge/v1",
  "request_id": "unique-id",
  "device": "DEVICE_NAME",
  "tool": "sysinfo",
  "args": {},
  "expires_at": "2026-11-30T20:00:00Z"
}
```

Use `device: "*"` only when the request is intentionally valid for any connected device. The issue author must match the configured allowlist. The device posts a claim comment, executes the tool, posts a result comment containing `type: "result"`, and closes the issue.

The remote agent reads the result from the issue comments. Rejected requests receive a comment explaining why.

### Screenshot attachments

When a `chrome_screenshot` or `mac_see` request succeeds, the relay uploads its PNG to the same issue using GitHub CLI's supported issue-comment attachment flow. GitHub stores the image as a hosted attachment; it is not committed to the mailbox repository. The relay adds a dedicated screenshot comment and includes `screenshot_url`, `screenshot_comment_url`, and `screenshot_bytes` in the JSON result. The agent should open the image and inspect it visually before continuing the review.

`chrome_screenshot` captures the current browser tab viewport by default; pass `full_page: true` for a full-document capture. `mac_see` captures the desktop and is useful for native dialogs or browser chrome. Each screenshot call creates its own attachment comment on that request's issue, so successive review snapshots remain grouped with the corresponding request. The relay enforces GitHub's 10 MiB per-image attachment limit. Upload failures are reported as `screenshot_upload` in the result; the tool's local screenshot artifact remains available for diagnostics.

## Diagnostics

Relay diagnostics are written to the normal service log. They include:

- Each API request's method, endpoint, attempt number, configured timeout, result status, and elapsed time.
- Timeout and network failures, retry scheduling, and retry delay.
- Poll-cycle start, issue discovery count and IDs, duration, and next scheduled poll.
- Per-issue processing, comment discovery, execution, completion, rejection, interruption, and failures.

View the latest entries with:

```sh
arena-bridge service logs -n 100
```

Request bodies, authorization headers, and the configured GitHub token are never included in these diagnostics.

## Delivery semantics and limitations

- Requests are claimed and recorded locally before execution. This prevents duplicate execution after a restart.
- If the Mac restarts after claiming a request but before posting its result, the outcome is marked unknown and the request is not executed again. Submit a new issue after checking whether the original action completed.
- Use one active poller per mailbox repository; multiple Macs polling the same mailbox can race to claim the same issue. The mailbox should contain only a small number of open requests; the client scans up to 1,000 open issues per poll.
- The relay uses the GitHub REST API and is subject to GitHub availability, API quotas, and network reachability from the Mac.
- GitHub Relay is a GitHub issue/comment workflow, not a drop-in public HTTP or MCP endpoint. The remote agent needs GitHub repository access and must use the documented issue protocol.
- GitHub Relay does not guarantee reachability if GitHub itself is blocked or unavailable from the local network.
