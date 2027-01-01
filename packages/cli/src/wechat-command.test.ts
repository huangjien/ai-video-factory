import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { parse as parseYaml } from "yaml";

// probeVideoMetaOrNull shells out to ffprobe — mock it (keeping every other
// @video/media export intact: @video/draft re-exports constants from there).
const { probeMock, execFileMock, execState, qaState } = vi.hoisted(() => ({
  probeMock: vi.fn(),
  execFileMock: vi.fn(),
  execState: {
    failure: undefined as (Error & { stderr?: string }) | undefined,
  },
  qaState: { findings: [] as { level: string; message: string }[] },
}));

vi.mock("@video/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@video/media")>();
  return {
    ...actual,
    probeVideoMetaOrNull: (...a: unknown[]) =>
      (probeMock as (...x: unknown[]) => unknown)(...a),
  };
});

// execFile serves two callers here: the ffmpeg cover grab (binary stdout)
// and the wechat-upload.py publish (text stdout). Promisified at import
// time in the module under test, so the callback convention must hold.
vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

vi.mock("@video/video-renderer", () => ({
  loadOrCompileStoryboard: async () => ({ renderPlan: { scenes: 1 } }),
}));

vi.mock("@video/qa", () => ({
  writeQaArtifacts: async () => ({ findings: qaState.findings }),
}));

import {
  publishWechat,
  registerWechat,
  wechatAuthExpired,
  wechatPreflight,
  wechatUploadTitle,
} from "./wechat-command.js";

let consoleOutput: string[] = [];
let consoleErrors: string[] = [];
const origLog = console.log;
const origErr = console.error;
let fixtureRoot: string | undefined;

const ARTICLE = `---
project: demo
language: zh-CN
duration_target_sec: 60
voice: zh-CN-YunjianNeural
---

# 欧·亨利：忙碌经纪人的罗曼史

> **Hook** (≤20s): 一个经纪人在忙碌中把人名记错了
> 却在收盘后把两桩交易撮合成了婚姻

## 1. 开场

正文段落。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 60
    caption: 开场
    visual: 清单 (要点)
    narration: |
      旁白。
\`\`\`
`;

beforeEach(() => {
  consoleOutput = [];
  consoleErrors = [];
  probeMock.mockReset();
  probeMock.mockResolvedValue({
    width: 1920,
    height: 1080,
    durationSec: 60,
    hasAudio: true,
  });
  execFileMock.mockReset();
  execState.failure = undefined;
  execFileMock.mockImplementation(
    (file: string, _args: string[], _opts: unknown, cb: unknown) => {
      const callback = cb as (
        err: Error | null,
        out: { stdout: string | Buffer; stderr: string },
      ) => void;
      if (execState.failure !== undefined) {
        callback(execState.failure, {
          stdout: "",
          stderr: "",
        });
        return;
      }
      callback(null, {
        // ffmpeg cover extraction is read back as bytes; python output as text.
        stdout:
          file === "ffmpeg"
            ? Buffer.from("FAKE-JPEG-BYTES")
            : "上传完成 item_id=123",
        stderr: "",
      });
    },
  );
  qaState.findings = [];
  process.exitCode = undefined;
});

afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  vi.unstubAllEnvs();
  if (fixtureRoot !== undefined) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = undefined;
  }
});

function captureConsole() {
  console.log = (...a: unknown[]) => {
    consoleOutput.push(a.join(" "));
  };
  console.error = (...a: unknown[]) => {
    consoleErrors.push(a.join(" "));
  };
}

function mkFixture() {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "video-wechat-"));
  const proj = path.join(fixtureRoot, "projects", "demo");
  mkdirSync(path.join(proj, "output"), { recursive: true });
  mkdirSync(path.join(proj, "youtube"), { recursive: true });
  mkdirSync(path.join(proj, "bilibili"), { recursive: true });
  writeFileSync(path.join(proj, "article.md"), ARTICLE);
  writeFileSync(path.join(proj, "output", "final-mixed.mp4"), "master");
  writeFileSync(path.join(proj, "state.yaml"), "status: DRAFT\n");
  return { root: fixtureRoot, proj };
}

/** The branded cover — present, so the ffmpeg frame grab never runs. */
function writeYouTubeCover(proj: string): void {
  writeFileSync(path.join(proj, "youtube", "thumbnail.jpg"), "cover");
}

async function runWechat(root: string, args: string[]) {
  captureConsole();
  const program = new Command();
  registerWechat(program);
  await program.parseAsync(["wechat", ...args, "--cwd", root], {
    from: "user",
  });
}

describe("registerWechat — wiring", () => {
  it("registers the wechat command with its options", () => {
    const program = new Command();
    registerWechat(program);
    const cmd = program.commands.find((c) => c.name() === "wechat");
    expect(cmd).toBeDefined();
    for (const opt of [
      "--cwd",
      "--vertical",
      "--video",
      "--cover",
      "--upload",
    ]) {
      expect(cmd?.options.map((o) => o.long)).toContain(opt);
    }
  });
});

describe("wechat packaging (registerWechat without --upload)", () => {
  it("packages the landscape master with the branded cover and bilibili tags", async () => {
    const { root, proj } = mkFixture();
    writeFileSync(path.join(proj, "youtube", "thumbnail.jpg"), "cover");
    writeFileSync(
      path.join(proj, "bilibili", "package.yaml"),
      'tags:\n  - "#AI 工程"\n  - AI\n  - 科技\n  - AI\n',
    );
    await runWechat(root, ["demo"]);

    expect(process.exitCode).toBeUndefined();
    expect(consoleOutput.join("\n")).toMatch(/已生成微信视频号发布包/);
    // The cover came from youtube/, so ffmpeg never ran for this packaging.
    expect(execFileMock).not.toHaveBeenCalled();

    const out = path.join(proj, "wechat");
    const pkg = parseYaml(readFileSync(path.join(out, "package.yaml"), "utf8"));
    expect(pkg.title).toBe("欧·亨利：忙碌经纪人的罗曼史");
    // The hook quote line becomes the description.
    expect(pkg.description).toBe(
      "一个经纪人在忙碌中把人名记错了 却在收盘后把两桩交易撮合成了婚姻",
    );
    // Tags from bilibili/package.yaml: # stripped, whitespace collapsed,
    // duplicates removed, capped at 5.
    expect(pkg.topics).toEqual(["AI工程", "AI", "科技"]);
    expect(pkg.video).toBe("../output/final-mixed.mp4");
    expect(pkg.cover).toBe("../youtube/thumbnail.jpg");
    expect(pkg.width).toBe(1920);
    expect(pkg.height).toBe(1080);
    expect(pkg.duration_sec).toBe(60);

    const post = readFileSync(path.join(out, "post.txt"), "utf8");
    expect(post.startsWith(`${pkg.description}\n\n`)).toBe(true);
    expect(post).toContain("#AI工程 #AI #科技");
    const checklist = readFileSync(path.join(out, "CHECKLIST.md"), "utf8");
    expect(checklist).toContain("视频号助手");
    expect(checklist).toContain("../output/final-mixed.mp4");
  });

  it("extracts a cover frame with ffmpeg when no branded cover exists", async () => {
    const { root, proj } = mkFixture();
    await runWechat(root, ["demo"]);

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args] = execFileMock.mock.calls[0] as [string, string[]];
    expect(file).toBe("ffmpeg");
    expect(args).toContain("-ss");
    // A 60 s master → the frame is grabbed at 10% of the runtime (6 s).
    expect(args[args.indexOf("-ss") + 1]).toBe("6");
    const cover = path.join(proj, "wechat", "cover.jpg");
    expect(readFileSync(cover)).toEqual(Buffer.from("FAKE-JPEG-BYTES"));
    const pkg = parseYaml(
      readFileSync(path.join(proj, "wechat", "package.yaml"), "utf8"),
    );
    expect(pkg.cover).toBe("cover.jpg");
  });

  it("packages the vertical cut from the vertical/ subroot with --vertical", async () => {
    const { root, proj } = mkFixture();
    mkdirSync(path.join(proj, "vertical", "output"), { recursive: true });
    mkdirSync(path.join(proj, "vertical", "youtube"), { recursive: true });
    writeFileSync(
      path.join(proj, "vertical", "output", "final-mixed.mp4"),
      "vertical",
    );
    writeFileSync(
      path.join(proj, "vertical", "youtube", "thumbnail-vertical.jpg"),
      "v-cover",
    );
    probeMock.mockResolvedValue({
      width: 1080,
      height: 1920,
      durationSec: 45,
      hasAudio: true,
    });
    await runWechat(root, ["demo", "--vertical"]);

    expect(process.exitCode).toBeUndefined();
    const out = path.join(proj, "wechat-vertical");
    const pkg = parseYaml(readFileSync(path.join(out, "package.yaml"), "utf8"));
    expect(pkg.video).toBe("../vertical/output/final-mixed.mp4");
    // No vertical/article.md — the root article is the fallback source.
    expect(pkg.title).toBe("欧·亨利：忙碌经纪人的罗曼史");
    expect(pkg.cover).toBe("../vertical/youtube/thumbnail-vertical.jpg");
    expect(pkg.height).toBe(1920);
    // The probe saw the vertical cut, not the landscape master.
    expect(probeMock.mock.calls[0]?.[0]).toContain(
      path.join("vertical", "output", "final-mixed.mp4"),
    );
  });

  it("refuses --vertical with a landscape master", async () => {
    const { root, proj } = mkFixture();
    mkdirSync(path.join(proj, "vertical", "output"), { recursive: true });
    writeFileSync(
      path.join(proj, "vertical", "output", "final-mixed.mp4"),
      "landscape",
    );
    await runWechat(root, ["demo", "--vertical"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/需要竖屏成片/);
  });

  it("fails with a clear message when the master is missing", async () => {
    const { root, proj } = mkFixture();
    rmSync(path.join(proj, "output", "final-mixed.mp4"));
    await runWechat(root, ["demo"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/找不到成片/);
  });

  it("accepts only MP4 masters via --video", async () => {
    const { root } = mkFixture();
    const mov = path.join(root, "master.mov");
    writeFileSync(mov, "quicktime");
    await runWechat(root, ["demo", "--video", mov]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/请选择 MP4/);
    // The extension gate runs before any probing.
    expect(probeMock).not.toHaveBeenCalled();
  });

  it("fails when the given cover does not exist", async () => {
    const { root } = mkFixture();
    await runWechat(root, ["demo", "--cover", "/no/such.jpg"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/找不到封面/);
  });

  it("fails when ffprobe cannot read the master", async () => {
    const { root } = mkFixture();
    probeMock.mockResolvedValue(null);
    await runWechat(root, ["demo"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/无法读取视频/);
  });

  it("fails when the master has no measurable duration", async () => {
    const { root } = mkFixture();
    probeMock.mockResolvedValue({
      width: 1920,
      height: 1080,
      durationSec: 0,
      hasAudio: true,
    });
    await runWechat(root, ["demo"]);
    expect(process.exitCode).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/无法读取视频/);
  });
});

describe("wechat preflight", () => {
  it("pads a short title with the 微信视频号 suffix and leaves long titles alone", () => {
    expect(wechatUploadTitle("《大鼠》｜蒲松龄")).toBe("大鼠蒲松龄 微信视频号");
    expect(wechatUploadTitle("欧·亨利：忙碌经纪人的罗曼史")).toBe(
      "欧亨利忙碌经纪人的罗曼史",
    );
  });

  it("flags missing topics, short titles and a landscape master", () => {
    expect(
      wechatPreflight({
        title: "《大鼠》｜蒲松龄",
        topics: [],
        width: 1920,
        height: 1080,
      }),
    ).toHaveLength(3);
    expect(
      wechatPreflight({
        title: "毛大福｜蒲松龄",
        topics: ["聊斋志异", "蒲松龄", "毛大福"],
        width: 1080,
        height: 1920,
      }),
    ).toEqual([]);
  });

  it("prints the preflight warnings and writes them into CHECKLIST.md", async () => {
    const { root, proj } = mkFixture();
    writeFileSync(
      path.join(proj, "article.md"),
      ARTICLE.replace(/^# .+$/m, "# 大鼠"),
    );
    writeFileSync(
      path.join(proj, "bilibili", "package.yaml"),
      "tags:\n  - 聊斋\n",
    );
    await runWechat(root, ["demo"]);

    const output = consoleOutput.join("\n");
    expect(output).toMatch(/微信发布前检查/);
    expect(output).toMatch(/话题只有 1 个/);
    expect(output).toMatch(/补成「大鼠 微信视频号」/);
    expect(output).toMatch(/横屏 1920×1080/);

    const checklist = readFileSync(
      path.join(proj, "wechat", "CHECKLIST.md"),
      "utf8",
    );
    expect(checklist).toContain("发布前检查");
    expect(checklist).toContain("本次检查");
    expect(checklist).toContain("话题只有 1 个");
  });
});

describe("publishWechat", () => {
  function stubCookie(existing: boolean): string {
    const cookie = path.join(
      tmpdir(),
      `wechat-cookie-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    if (existing) writeFileSync(cookie, "session cookie");
    vi.stubEnv("WECHAT_COOKIE_FILE", cookie);
    return cookie;
  }

  it("skips non-Chinese masters without packaging", async () => {
    const { root, proj } = mkFixture();
    writeFileSync(
      path.join(proj, "article.md"),
      ARTICLE.replace("language: zh-CN", "language: en-US"),
    );
    captureConsole();
    await publishWechat("demo", { cwd: root });
    expect(consoleOutput.join("\n")).toMatch(/仅发布中文成片/);
    expect(existsSync(path.join(proj, "wechat"))).toBe(false);
  });

  it("prints the preflight warnings before uploading", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    writeFileSync(
      path.join(proj, "article.md"),
      ARTICLE.replace(/^# .+$/m, "# 大鼠"),
    );
    stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    captureConsole();
    await publishWechat("demo", { cwd: root });
    expect(consoleOutput.join("\n")).toMatch(/微信发布前检查/);
    const [, args] = execFileMock.mock.calls[0] as [string, string[]];
    const request = JSON.parse(args[3]!) as { title: string };
    expect(request.title).toBe("大鼠 微信视频号");
  });

  it("runs QA, then hands the package to wechat-upload.py with the cookie", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    const cookie = stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    captureConsole();
    await publishWechat("demo", { cwd: root });

    // QA ran against the packaged video, then the uploader ran exactly once
    // (the youtube cover means the ffmpeg frame grab never fired).
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args] = execFileMock.mock.calls[0] as [string, string[]];
    expect(file).toBe("python3");
    expect(args[0]).toMatch(/scripts[\\/]wechat-upload\.py$/);
    expect(args[1]).toBe(path.join(proj, "wechat"));
    expect(args[2]).toBe(cookie);
    const request = JSON.parse(args[3]!) as {
      title: string;
      collection?: string;
      video: string;
      cover: string;
      duration_sec: number;
    };
    // The upload title strips punctuation and stays inside the 16-char cap.
    expect(request.title).toBe("欧亨利忙碌经纪人的罗曼史");
    // An O. Henry film lands in the 欧亨利短篇 collection.
    expect(request.collection).toBe("欧亨利短篇");
    expect(request.video).toBe(path.join(proj, "output", "final-mixed.mp4"));
    expect(request.cover).toBe(path.join(proj, "youtube", "thumbnail.jpg"));
    expect(request.duration_sec).toBe(60);
    expect(consoleOutput.join("\n")).toContain("上传完成 item_id=123");
  });

  it("pauses the publish when QA reports an error-level finding", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    qaState.findings = [{ level: "error", message: "字幕缺失" }];
    await expect(publishWechat("demo", { cwd: root })).rejects.toThrow(
      /发布已暂停/,
    );
    // The uploader never ran.
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("fails with the cookie path when credentials are missing", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    stubCookie(false);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    await expect(publishWechat("demo", { cwd: root })).rejects.toThrow(
      /凭据缺失/,
    );
  });

  it("surfaces the uploader's stderr when the python process fails", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    execState.failure = Object.assign(new Error("exit 1"), {
      stderr: "内容列表核对失败",
    });
    await expect(publishWechat("demo", { cwd: root })).rejects.toThrow(
      /内容列表核对失败/,
    );
  });

  it("uses a generic message when the python process fails silently", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    execState.failure = new Error("exit 1");
    await expect(publishWechat("demo", { cwd: root })).rejects.toThrow(
      /发布进程未完成/,
    );
  });

  it("refreshes the session and retries when the uploader reports a dead session", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    const cookie = stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    vi.stubEnv("WECHAT_REFRESH_PYTHON", "python3");
    let uploadFailed = false;
    execFileMock.mockImplementation(
      (file: string, args: string[], _opts: unknown, cb: unknown) => {
        const callback = cb as (
          err: Error | null,
          out: { stdout: string | Buffer; stderr: string },
        ) => void;
        const isUpload = args[0]!.endsWith("wechat-upload.py");
        if (file === "python3" && isUpload && !uploadFailed) {
          uploadFailed = true;
          callback(
            Object.assign(new Error("exit 1"), {
              stderr:
                "微信视频号阶段 /auth/auth_data 未完成（RuntimeError，errCode=300334）。",
            }),
            { stdout: "", stderr: "" },
          );
          return;
        }
        callback(null, { stdout: "上传完成 item_id=9", stderr: "" });
      },
    );
    captureConsole();
    await publishWechat("demo", { cwd: root });

    // python call #1 = failed upload, #2 = cookie refresh, #3 = retried upload.
    expect(execFileMock.mock.calls).toHaveLength(3);
    const refreshArgs = execFileMock.mock.calls[1] as [string, string[]];
    expect(refreshArgs[1][0]).toMatch(/scripts[\\/]wechat-cookie-refresh\.py$/);
    expect(refreshArgs[1]).toContain("300");
    const retryArgs = execFileMock.mock.calls[2] as [string, string[]];
    expect(retryArgs[1][1]).toBe(path.join(proj, "wechat"));
    expect(retryArgs[1][2]).toBe(cookie);
    expect(consoleOutput.join("\n")).toMatch(/自动刷新后重试/);
    expect(consoleOutput.join("\n")).toContain("上传完成 item_id=9");
  });

  it("gives up after 3 auth retries and surfaces the auth error", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    vi.stubEnv("WECHAT_REFRESH_PYTHON", "python3");
    execFileMock.mockImplementation(
      (file: string, args: string[], _opts: unknown, cb: unknown) => {
        const callback = cb as (
          err: Error | null,
          out: { stdout: string | Buffer; stderr: string },
        ) => void;
        if (file === "python3" && args[0]!.endsWith("wechat-upload.py")) {
          callback(
            Object.assign(new Error("exit 1"), {
              stderr:
                "微信视频号阶段 /auth/auth_data 未完成（RuntimeError，errCode=300334）。",
            }),
            { stdout: "", stderr: "" },
          );
          return;
        }
        // Refresh "succeeds" but the session keeps dying upstream.
        callback(null, { stdout: "", stderr: "" });
      },
    );
    await expect(publishWechat("demo", { cwd: root })).rejects.toThrow(
      /errCode=300334/,
    );
    const uploads = execFileMock.mock.calls.filter((c) => {
      const [file, args] = c as [string, string[]];
      return file === "python3" && args[0]!.endsWith("wechat-upload.py");
    });
    expect(uploads).toHaveLength(4); // 1 initial + 3 refresh-retries
  });

  it("fails with a clear message when the refresh cannot restore the session", async () => {
    const { root, proj } = mkFixture();
    writeYouTubeCover(proj);
    stubCookie(true);
    vi.stubEnv("WECHAT_PYTHON", "python3");
    vi.stubEnv("WECHAT_REFRESH_PYTHON", "python3");
    execFileMock.mockImplementation(
      (file: string, args: string[], _opts: unknown, cb: unknown) => {
        const callback = cb as (
          err: Error | null,
          out: { stdout: string | Buffer; stderr: string },
        ) => void;
        if (file === "python3" && args[0]!.endsWith("wechat-upload.py")) {
          callback(
            Object.assign(new Error("exit 1"), {
              stderr:
                "微信视频号阶段 /auth/auth_data 未完成（RuntimeError，errCode=300334）。",
            }),
            { stdout: "", stderr: "" },
          );
          return;
        }
        callback(
          Object.assign(new Error("exit 3"), { stderr: "扫码未完成" }),
          { stdout: "", stderr: "" },
        );
      },
    );
    await expect(publishWechat("demo", { cwd: root })).rejects.toThrow(
      /自动刷新失败[\s\S]*扫码未完成/,
    );
    expect(execFileMock.mock.calls).toHaveLength(2); // upload + one refresh
  });
});

describe("wechatAuthExpired", () => {
  it("matches only the refreshable auth codes", () => {
    expect(
      wechatAuthExpired(
        "微信视频号阶段 /auth/auth_data 未完成（RuntimeError，errCode=300334）。",
      ),
    ).toBe(true);
    expect(wechatAuthExpired("接口失败 errCode=300333")).toBe(true);
    expect(wechatAuthExpired("接口失败 errCode=300002")).toBe(false);
    expect(wechatAuthExpired(undefined)).toBe(false);
  });
});
