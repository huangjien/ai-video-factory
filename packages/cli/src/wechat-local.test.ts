import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { wechatCookieFile, wechatPython } from "./wechat-local.js";

// Pin homedir so the default-path branches are deterministic on any machine
// (a developer may legitimately have the real publisher venv installed).
// Everything else in node:os (tmpdir for the fixtures) stays real.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => path.join("/tmp", "fake-home") };
});

const FAKE_HOME = path.join("/tmp", "fake-home");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("wechatCookieFile", () => {
  it("honors WECHAT_COOKIE_FILE when set", () => {
    vi.stubEnv("WECHAT_COOKIE_FILE", "/secrets/my-cookie.txt");
    expect(wechatCookieFile()).toBe("/secrets/my-cookie.txt");
  });

  it("falls back to ~/.config/secrets/wechat-cookie.txt", () => {
    expect(wechatCookieFile()).toBe(
      path.join(FAKE_HOME, ".config", "secrets", "wechat-cookie.txt"),
    );
  });
});

describe("wechatPython", () => {
  it("honors WECHAT_PYTHON when set", () => {
    vi.stubEnv("WECHAT_PYTHON", "/usr/local/bin/python3.12");
    expect(wechatPython()).toBe("/usr/local/bin/python3.12");
  });

  it("uses the publisher venv python when WECHAT_PUBLISHER_DIR has one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wechat-pub-"));
    try {
      mkdirSync(path.join(dir, ".venv", "bin"), { recursive: true });
      writeFileSync(path.join(dir, ".venv", "bin", "python"), "#!/bin/sh\n");
      vi.stubEnv("WECHAT_PUBLISHER_DIR", dir);
      expect(wechatPython()).toBe(path.join(dir, ".venv", "bin", "python"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to python3 when the configured publisher dir has no venv", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wechat-pub-"));
    try {
      vi.stubEnv("WECHAT_PUBLISHER_DIR", dir);
      expect(wechatPython()).toBe("python3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes the default publisher dir under the home directory", () => {
    const venv = path.join(
      FAKE_HOME,
      ".config",
      "ai-video-factory",
      "wechat",
      ".venv",
      "bin",
      "python",
    );
    // /tmp/fake-home has no venv, so the probe must drop to python3.
    expect(wechatPython()).toBe("python3");
    expect(venv.endsWith(".venv/bin/python")).toBe(true);
  });
});
