#!/usr/bin/env python3
"""Small, self-contained client for the Arena Bridge GitHub Issues mailbox.

AGENT QUICK START
- This script already contains the mailbox configuration and GitHub token.
- Do not inspect the local sandbox for Chrome/Playwright; tools execute on the user's Mac.
- Get only the schema you need: python3 bridge.py schema TOOL_NAME
- Run and wait: python3 bridge.py call TOOL_NAME '{"arg":"value"}'
- Long task: python3 bridge.py submit TOOL_NAME '{"arg":"value"}', then bridge.py wait ISSUE_NUMBER
- Inspect a previous call: python3 bridge.py result ISSUE_NUMBER
- Save screenshot attachments: python3 bridge.py download ISSUE_NUMBER (only if a local copy is needed)
- For an exact screenshot viewport, launch Chrome once, then call chrome_screenshot with viewport_width and viewport_height (e.g. 1536 and 864). The screenshot is attached automatically; open screenshot_url directly. Do not resize via window.resizeTo or inspect local Playwright installations.
- Run doctor only when connectivity/authorship fails. No prompt or full tools dump is needed.
"""

from __future__ import annotations

import argparse
import html
from html.parser import HTMLParser
import json
import math
from pathlib import Path
import re
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

API = "https://api.github.com"
REPOSITORY = __ARENA_REPOSITORY__
DEVICE = __ARENA_DEVICE__
ALLOWED_ACTORS = __ARENA_ALLOWED_ACTORS__
POLL_SECONDS = __ARENA_POLL_SECONDS__
PROTOCOL = "arena-bridge/v1"
TOKEN = __ARENA_TOKEN__
TOOLS = json.loads(__ARENA_TOOLS_JSON__)


class BridgeError(RuntimeError):
    pass


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def request(method: str, url: str, body=None, accept="application/vnd.github+json", retries=3):
    headers = {
        "Authorization": f"Bearer {TOKEN}",
        "Accept": accept,
        "User-Agent": "arena-bridge-single-file-client",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    for attempt in range(retries + 1):
        req = Request(url, data=data, headers=headers, method=method)
        try:
            with urlopen(req, timeout=25) as response:
                raw = response.read()
                if not raw:
                    return None, response.headers
                return json.loads(raw.decode("utf-8")), response.headers
        except HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            retryable = exc.code in (408, 429, 500, 502, 503, 504)
            if retryable and attempt < retries:
                delay = min(2 ** attempt, 8)
                retry_after = exc.headers.get("Retry-After")
                if retry_after:
                    try:
                        delay = min(max(float(retry_after), 0.2), 15)
                    except ValueError:
                        pass
                log(f"GitHub HTTP {exc.code}; retrying in {delay:g}s")
                time.sleep(delay)
                continue
            raise BridgeError(f"GitHub HTTP {exc.code}: {detail[:1200]}") from exc
        except (URLError, TimeoutError, OSError) as exc:
            if attempt < retries:
                delay = min(2 ** attempt, 8)
                log(f"GitHub request failed ({type(exc).__name__}); retrying in {delay}s")
                time.sleep(delay)
                continue
            raise BridgeError(f"GitHub request failed: {exc}") from exc
    raise BridgeError("GitHub request failed after retries")


def server_now() -> datetime:
    _, headers = request("GET", f"{API}/rate_limit", retries=2)
    value = headers.get("Date")
    if value:
        return parsedate_to_datetime(value).astimezone(timezone.utc)
    return datetime.now(timezone.utc)


def api_url(path: str) -> str:
    return f"{API}/repos/{REPOSITORY}/{path.lstrip('/')}"


def load_args(value: str) -> dict:
    if value.startswith("@"):
        value = Path(value[1:]).read_text(encoding="utf-8")
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError as exc:
        raise BridgeError(f"Arguments must be valid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise BridgeError("Tool arguments must be a JSON object")
    return parsed


def make_envelope(tool: str, args: dict, expires_minutes: int) -> dict:
    now = server_now()
    return {
        "protocol": PROTOCOL,
        "request_id": str(uuid.uuid4()),
        "device": DEVICE,
        "tool": tool,
        "args": args,
        "expires_at": (now + timedelta(minutes=max(1, min(expires_minutes, 1439)))).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def submit(tool: str, args: dict, title: str | None = None, expires_minutes: int = 15) -> dict:
    known = {item["name"] for item in TOOLS}
    if tool not in known:
        raise BridgeError(f"Unknown tool '{tool}'. Use 'schema TOOL_NAME' or check the tool name.")
    envelope = make_envelope(tool, args, expires_minutes)
    issue, _ = request("POST", api_url("issues"), {
        "title": f"[arena-bridge] {title or tool}",
        "body": json.dumps(envelope, indent=2, ensure_ascii=False),
    })
    log(f"Created mailbox issue #{issue['number']} for {tool}")
    return {
        "issue_number": issue["number"],
        "url": issue.get("html_url"),
        "request_id": envelope["request_id"],
        "expires_at": envelope["expires_at"],
        "tool": tool,
    }


def comments(issue_number: int) -> list[dict]:
    items, _ = request(
        "GET",
        api_url(f"issues/{int(issue_number)}/comments?per_page=100"),
        accept="application/vnd.github.full+json",
    )
    return items or []


def marker_status(body: str) -> str | None:
    for marker, status in (
        ("<!-- arena-bridge:result -->", "result"),
        ("<!-- arena-bridge:rejected -->", "rejected"),
        ("<!-- arena-bridge:interrupted -->", "interrupted"),
    ):
        if marker in body:
            return status
    return None


def parse_payload(body: str):
    fence = chr(96) * 3
    match = re.search(re.escape(fence) + r"(?:json)?\s*(\{.*?\})\s*" + re.escape(fence), body, re.S)
    if not match:
        return None
    try:
        return json.loads(match.group(1))
    except json.JSONDecodeError:
        return None


def inspect_issue(issue_number: int) -> dict:
    found = comments(issue_number)
    for comment in reversed(found):
        body = comment.get("body") or ""
        status = marker_status(body)
        if status:
            payload = parse_payload(body)
            state = {
                "status": status,
                "issue_number": int(issue_number),
                "comment_url": comment.get("html_url"),
                "result": payload,
            }
            if payload is None:
                state["details"] = body[:4000]
            return state
    return {"status": "pending", "issue_number": int(issue_number), "comments": len(found)}


def wait_issue(issue_number: int, timeout: int = 1800) -> dict:
    deadline = time.monotonic() + max(1, timeout)
    while True:
        state = inspect_issue(issue_number)
        if state["status"] != "pending":
            return state
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return {"status": "timeout", "issue_number": int(issue_number), "comments": state["comments"]}
        time.sleep(min(POLL_SECONDS, remaining))


class ImageSourceParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "img" and attrs.get("src"):
            self.urls.append(attrs["src"])
        if tag == "a" and attrs.get("href"):
            href = attrs["href"]
            if "user-attachments" in href or "private-user-images" in href:
                self.urls.append(href)


def download_attachments(issue_number: int, output_dir: str = ".") -> list[dict]:
    out = Path(output_dir).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    found = comments(issue_number)
    urls = []
    for comment in found:
        parser = ImageSourceParser()
        parser.feed(comment.get("body_html") or "")
        urls.extend(parser.urls)
        body = comment.get("body") or ""
        urls.extend(re.findall(r"https://(?:github\.com/user-attachments/assets|private-user-images\.githubusercontent\.com)/[^\s)>\"']+", body))
    unique = list(dict.fromkeys(html.unescape(u) for u in urls))
    # GitHub's full media type returns signed image URLs alongside the canonical attachment links.
    # Prefer the signed URLs; the canonical github.com attachment path is not directly downloadable.
    if any("private-user-images.githubusercontent.com" in url for url in unique):
        unique = [url for url in unique if "github.com/user-attachments/assets/" not in url]
    saved = []
    for index, url in enumerate(unique, 1):
        try:
            req = Request(url, headers={"User-Agent": "arena-bridge-single-file-client"})
            with urlopen(req, timeout=45) as response:
                data = response.read()
                content_type = response.headers.get("Content-Type", "")
                suffix = ".png" if "png" in content_type.lower() or url.lower().endswith(".png") else ".bin"
            destination = out / f"arena-bridge-{issue_number}-{index}{suffix}"
            destination.write_bytes(data)
            saved.append({"path": str(destination.resolve()), "bytes": len(data)})
        except Exception as exc:
            saved.append({"error": str(exc)})
    return saved


def doctor() -> dict:
    user, _ = request("GET", f"{API}/user")
    repo, _ = request("GET", f"{API}/repos/{REPOSITORY}")
    rate, _ = request("GET", f"{API}/rate_limit")
    login = user.get("login", "")
    allowed = login.lower() in {a.lower() for a in ALLOWED_ACTORS}
    return {
        "ok": repo.get("private") is True and allowed,
        "github_user": login,
        "author_allowed": allowed,
        "repository": repo.get("full_name"),
        "private_repository": repo.get("private"),
        "device": DEVICE,
        "poll_interval_seconds": POLL_SECONDS,
        "remaining_api_requests": rate.get("resources", {}).get("core", {}).get("remaining"),
        "token_configured": bool(TOKEN),
    }


def emit(value) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser(description="One-file client for Arena Bridge. Tool schemas are printed on demand.")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("doctor", help="check GitHub access and mailbox identity")
    p.set_defaults(action="doctor")

    p = sub.add_parser("schema", help="print one tool's schema only")
    p.add_argument("tool")
    p.set_defaults(action="schema")

    p = sub.add_parser("submit", help="submit a tool call without waiting")
    p.add_argument("tool")
    p.add_argument("args", nargs="?", default="{}")
    p.add_argument("--title")
    p.add_argument("--expires-minutes", type=int, default=15)
    p.set_defaults(action="submit")

    p = sub.add_parser("call", help="submit a tool call and wait for its result")
    p.add_argument("tool")
    p.add_argument("args", nargs="?", default="{}")
    p.add_argument("--title")
    p.add_argument("--timeout", type=int, default=1800)
    p.set_defaults(action="call")

    p = sub.add_parser("wait", help="wait for a submitted issue")
    p.add_argument("issue", type=int)
    p.add_argument("--timeout", type=int, default=1800)
    p.set_defaults(action="wait")

    p = sub.add_parser("result", help="check an issue once")
    p.add_argument("issue", type=int)
    p.set_defaults(action="result")

    p = sub.add_parser("download", help="download screenshot/image attachments from an issue")
    p.add_argument("issue", type=int)
    p.add_argument("--output", default=".")
    p.set_defaults(action="download")

    args = parser.parse_args()
    try:
        if args.action == "doctor":
            result = doctor()
            emit(result)
            if not result["ok"]:
                raise BridgeError("GitHub identity or mailbox configuration did not pass validation")
        elif args.action == "schema":
            item = next((x for x in TOOLS if x["name"] == args.tool), None)
            if not item:
                raise BridgeError(f"Unknown tool: {args.tool}")
            emit({"name": item["name"], "description": item.get("description"), "inputSchema": item.get("inputSchema", {})})
        elif args.action == "submit":
            emit(submit(args.tool, load_args(args.args), args.title, args.expires_minutes))
        elif args.action == "call":
            wait_minutes = max(15, math.ceil((args.timeout + 300) / 60))
            created = submit(args.tool, load_args(args.args), args.title, wait_minutes)
            state = wait_issue(created["issue_number"], args.timeout)
            state["request"] = created
            emit(state)
            if state["status"] in ("rejected", "interrupted", "timeout"):
                raise BridgeError(f"Tool call ended with status: {state['status']}")
        elif args.action == "wait":
            state = wait_issue(args.issue, args.timeout)
            emit(state)
            if state["status"] in ("rejected", "interrupted", "timeout"):
                raise BridgeError(f"Issue ended with status: {state['status']}")
        elif args.action == "result":
            emit(inspect_issue(args.issue))
        elif args.action == "download":
            emit({"issue_number": args.issue, "attachments": download_attachments(args.issue, args.output)})
    except (BridgeError, OSError, ValueError) as exc:
        log(f"ERROR: {exc}")
        raise SystemExit(1)


if __name__ == "__main__":
    main()