import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function wechatCookieFile(): string {
  return (
    process.env["WECHAT_COOKIE_FILE"] ??
    path.join(homedir(), ".config", "secrets", "wechat-cookie.txt")
  );
}

export function wechatPython(): string {
  const configured = process.env["WECHAT_PYTHON"];
  if (configured) return configured;
  const providerDirectory =
    process.env["WECHAT_PUBLISHER_DIR"] ??
    path.join(homedir(), ".config", "ai-video-factory", "wechat");
  const python = path.join(providerDirectory, ".venv", "bin", "python");
  return existsSync(python) ? python : "python3";
}

export function wechatRefreshPython(): string {
  const configured = process.env["WECHAT_REFRESH_PYTHON"];
  if (configured) return configured;
  const zhihu = path.join(homedir(), ".venvs", "zhihu", "bin", "python");
  return existsSync(zhihu) ? zhihu : "python3";
}
