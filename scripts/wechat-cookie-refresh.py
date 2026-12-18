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
import os
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

TARGET = "https://channels.weixin.qq.com/platform/post/create"
COOKIE_FILE = pathlib.Path.home() / ".config" / "secrets" / "wechat-cookie.txt"
PROFILE_DIR = pathlib.Path.home() / ".config" / "ai-video-factory" / "wechat" / "browser-profile"


def logged_in(page) -> bool:
    # The login flow renders at the same /platform URL, so the URL alone says
    # nothing — 2026-12-15: a URL-only "logged" check wrote an anonymous
    # cookie, and a later scan-success check passed in the transitional
    # 扫描成功 panel (scan done, 允许 not yet tapped in the WeChat app).
    # Logged in = BOTH the login prompt and the QR/scan panel are gone.
    try:
        # The goto → login redirect passes through a /platform URL for a
        # moment; requiring /login.html's ABSENCE plus settled cookies is
        # the only reliable signal (2026-12-18: the transitional /platform
        # URL produced three false-positive captures of an anonymous
        # session, every one of them failing uploads with 300334).
        if "/login.html" in page.url or "/platform" not in page.url:
            return False
        body = page.inner_text("body")
        if "登录视频号助手" in body or "扫描成功" in body:
            return False
        # Session cookies for channels.weixin.qq.com live only in the
        # open browser (a fresh profile probe shows 0 — they are never
        # persisted), so cookie COUNT is not a login signal. The dashboard
        # body is: the create page renders only for a real session.
        return "发表动态" in body or "视频管理" in body
    except Exception:
        return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--timeout", type=int, default=300, help="seconds to wait for a scan")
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
        page.goto(TARGET, wait_until="domcontentloaded")

        deadline = time.time() + args.timeout
        ok = logged_in(page)
        while not ok and time.time() < deadline:
            time.sleep(3)
            try:
                page.url
            except Exception:
                pages = context.pages
                page = pages[-1] if pages else page
            ok = logged_in(page)

        if not ok:
            shot = pathlib.Path("/tmp/wechat-login-timeout.png")
            try:
                page.screenshot(path=str(shot))
            except Exception:
                pass
            print(f"✗ {args.timeout}s 内未检测到登录（扫码未完成？）— 截图 {shot}", file=sys.stderr)
            return 1

        # Give the SPA a moment to settle extra auth cookies, then walk the
        # SPA onto the post-create page: 2026-12-17 — capturing right after
        # login yielded only 2 cookies and every upload failed with
        # errCode 300333 (auth_data incomplete). Navigating to the create
        # page makes the finder-auth cookies settle before capture.
        page.goto(TARGET.rstrip("/") + "/platform/post/create", wait_until="domcontentloaded")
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
