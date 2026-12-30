#!/usr/bin/env python3
"""Refresh the WeChat Channels (视频号助手) session cookie for wechat-upload.py.

Opens channels.weixin.qq.com in a visible Playwright Chromium with a
persistent profile. If the profile still holds a live session the login is
automatic; otherwise a QR code appears and the account owner scans it with
the WeChat app (the only human step). Once the dashboard loads, every
channels.weixin.qq.com cookie is captured and written as a single Cookie
header to ~/.config/secrets/wechat-cookie.txt (mode 0600), the file
scripts/wechat-upload.py consumes.

Usage: ~/.venvs/zhihu/bin/python scripts/wechat-cookie-refresh.py [--timeout 300]
"""
import argparse
import json
import os
import pathlib
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

TARGET = "https://channels.weixin.qq.com/platform/post/create"
COOKIE_FILE = pathlib.Path.home() / ".config" / "secrets" / "wechat-cookie.txt"
PROFILE_DIR = pathlib.Path.home() / ".config" / "ai-video-factory" / "wechat" / "browser-profile"


def cookie_header(context) -> str:
    cookies = context.cookies([
        "https://channels.weixin.qq.com",
        "https://qq.com",
    ])
    return "; ".join(f"{c['name']}={c['value']}" for c in cookies)


def auth_ok(header: str) -> bool:
    """A live session answers /auth/auth_data with errCode 0.

    The console's DOM is useless for detection: on /platform/post/create
    the body reads empty (closed shadow roots, content in an iframe), so
    the old text check ("发表动态", "视频管理") never matched a working
    session and the refresh script timed out while the profile was
    already logged in. URL alone is not proof either — the login flow
    shares the /platform path and an anonymous cookie still gets a
    sessionid from the page. Asking the same endpoint wechat-upload.py
    needs is the only check that matches what publishing requires.
    """
    if "sessionid=" not in header:
        return False
    body = json.dumps({
        "timestamp": int(time.time() * 1000),
        "_log_finder_uin": "",
        "_log_finder_id": "",
        "rawKeyBuff": "",
        "pluginSessionId": None,
        "scene": 7,
        "reqScene": 7,
    }).encode()
    request = urllib.request.Request(
        "https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/auth/auth_data"
        "?_aid=x&_rid=y&_pageUrl=https://channels.weixin.qq.com/platform/post/create",
        data=body,
        headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Origin": "https://channels.weixin.qq.com",
            "Referer": "https://channels.weixin.qq.com/platform/post/create",
            "User-Agent": "Mozilla/5.0",
            "X-WECHAT-UIN": "0000000000",
            "Cookie": header,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            payload = json.loads(response.read())
    except Exception:
        return False
    return payload.get("errCode") == 0 and bool(
        (payload.get("data") or {}).get("finderUser")
        or (payload.get("data") or {}).get("userAttr")
    )


def logged_in(page, context) -> bool:
    try:
        if "/login.html" in page.url or "/platform" not in page.url:
            return False
    except Exception:
        return False
    return auth_ok(cookie_header(context))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--timeout", type=int, default=300, help="seconds to wait for a scan")
    ap.add_argument(
        "--force-reset",
        action="store_true",
        help="clear the profile's cookies first. For a stale session that still "
        "renders the SPA shell (post/create page loads, avatar shows) while "
        "auth_data already answers 300334 — the login QR never appears on its "
        "own, and the auth probe can never pass. Measured 2026-12-30.",
    )
    args = ap.parse_args()

    COOKIE_FILE.parent.mkdir(parents=True, exist_ok=True)
    PROFILE_DIR.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        context = p.chromium.launch_persistent_context(
            str(PROFILE_DIR),
            headless=False,
            viewport={"width": 1440, "height": 960},
            args=["--start-maximized"],
        )
        page = context.pages[0] if context.pages else context.new_page()
        if args.force_reset:
            context.clear_cookies()
        page.goto(TARGET, wait_until="domcontentloaded")

        deadline = time.time() + args.timeout
        ok = logged_in(page, context)
        while not ok and time.time() < deadline:
            time.sleep(3)
            try:
                page.url
            except Exception:
                pages = context.pages
                page = pages[-1] if pages else page
            ok = logged_in(page, context)

        if not ok:
            shot = pathlib.Path("/tmp/wechat-login-timeout.png")
            try:
                page.screenshot(path=str(shot))
            except Exception:
                pass
            print(f"✗ {args.timeout}s 内未检测到登录（扫码未完成？）— 截图 {shot}", file=sys.stderr)
            return 1

        # The page visited above IS the post-create page (TARGET), where
        # the SPA settles its auth cookies; give it a moment, then capture.
        time.sleep(8)
        cookies = context.cookies([
            "https://channels.weixin.qq.com",
            "https://qq.com",
        ])
        # 2026-12-17: finder-auth cookies live on .qq.com too — a
        # weixin-only domain filter kept 2 cookies and every upload then
        # failed with errCode 300333 (auth_data incomplete). Capture all.
        header = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
        if not header:
            print("✗ 未抓到 channels.weixin.qq.com 的任何 cookie", file=sys.stderr)
            return 1

        COOKIE_FILE.write_text(header, encoding="utf-8")
        os.chmod(COOKIE_FILE, 0o600)
        n = len(header)
        print(f"✓ 会话已写入 {COOKIE_FILE}（0600，{n} 字符，{len(cookies)} 条 cookie）")

        context.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
