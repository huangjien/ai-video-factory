import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import {
  PUBLISH_LANES,
  registerPublish,
  runPublishLanes,
  type LaneRunner,
  type PublishLaneId,
} from "./publish-command.js";
import { initBacklogStore, loadBacklogStore } from "./backlog-store.js";
import { publishModel } from "./backlog-auto.js";
import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { runYouTube } from "./youtube-command.js";
import { runShorts } from "./shorts-command.js";
import { publishWechat } from "./wechat-command.js";
import { runBilibili } from "./bilibili-command.js";

// The default lane runners shell out to the platform commands. Mock the
// four entry points (plus the python uploader they exec) so the runner
// wiring — arg shapes, error paths, exit codes — is testable offline.
const bili = vi.hoisted(() => {
  const state: { error: (Error & { code?: number | string }) | null } = {
    error: null,
  };
  const execFileMock = vi.fn(
    (
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (error: (Error & { code?: number | string }) | null) => void,
    ) => {
      queueMicrotask(() => cb(state.error));
      return {
        stdout: {
          on: (_event: string, fn: (chunk: Buffer) => void) =>
            fn(Buffer.alloc(0)),
        },
        stderr: {
          on: (_event: string, fn: (chunk: Buffer) => void) =>
            fn(Buffer.alloc(0)),
        },
      };
    },
  );
  return { state, execFileMock };
});

vi.mock("./youtube-command.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runYouTube: vi.fn(async () => 0),
}));
vi.mock("./shorts-command.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runShorts: vi.fn(async () => 0),
}));
vi.mock("./wechat-command.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishWechat: vi.fn(async () => undefined),
}));
vi.mock("./bilibili-command.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runBilibili: vi.fn(async () => 0),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFile: bili.execFileMock,
}));

let repoRoot: string;

const SLUG = "test-film";

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-publish-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  bili.state.error = null;
});

/** Lay out a master project (plus optional edition/vertical targets) in
 *  the temp repo — exactly the shape the lane existence checks probe. */
function makeProject(
  parts: { en?: boolean; vertical?: boolean; enVertical?: boolean } = {},
): string {
  const masterRoot = path.join(repoRoot, "projects", SLUG);
  mkdirSync(masterRoot, { recursive: true });
  writeFileSync(path.join(masterRoot, "article.md"), "# T\n\nbody\n");
  if (parts.en === true) {
    mkdirSync(path.join(masterRoot, "l10n", "en-US"), { recursive: true });
  }
  if (parts.vertical === true) {
    mkdirSync(path.join(masterRoot, "vertical"), { recursive: true });
  }
  if (parts.enVertical === true) {
    mkdirSync(path.join(masterRoot, "l10n", "en-US", "vertical"), {
      recursive: true,
    });
  }
  return masterRoot;
}

function seedEntry(extra: Record<string, unknown> = {}): void {
  seedBacklogFromYaml(
    repoRoot,
    [
      "schema: backlog/1",
      "ideas:",
      '  - id: "2026-12-01-test-film"',
      "    topic: test film",
      "    status: drafted",
      "    source: manual",
      '    created: "2026-12-01"',
      `    project: ${SLUG}`,
      ...Object.entries(extra).map(
        ([key, value]) => `    ${key}: ${JSON.stringify(value)}`,
      ),
    ].join("\n"),
  );
}

/** A runner record for every lane: notes the lane id, waits, returns the
 *  given code (constant or per-lane map). Lanes are keyed so the pool's
 *  injection is one object. */
function mockRunners(code: number | Partial<Record<PublishLaneId, number>>) {
  const calls: PublishLaneId[] = [];
  const runners = {} as Record<PublishLaneId, LaneRunner>;
  for (const lane of PUBLISH_LANES) {
    runners[lane] = async () => {
      calls.push(lane);
      return typeof code === "number" ? code : (code[lane] ?? 0);
    };
  }
  return { calls, runners };
}

function logs(): string {
  return vi
    .mocked(console.log)
    .mock.calls.map((args) => args.join(" "))
    .join("\n");
}

describe("runPublishLanes", () => {
  it("runs all six lanes concurrently and respects the limit of 4", async () => {
    makeProject({ en: true, vertical: true, enVertical: true });
    seedEntry();
    const calls: PublishLaneId[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const runners = {} as Record<PublishLaneId, LaneRunner>;
    for (const lane of PUBLISH_LANES) {
      runners[lane] = async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        inFlight--;
        calls.push(lane);
        return 0;
      };
    }

    vi.useFakeTimers();
    const run = runPublishLanes({ project: SLUG, cwd: repoRoot, runners });
    await vi.advanceTimersByTimeAsync(40);
    const code = await run;

    expect(code).toBe(0);
    expect(calls).toHaveLength(PUBLISH_LANES.length);
    expect(maxInFlight).toBe(4);
    expect(logs()).toContain("✓ publish-yt-zh");
    expect(logs()).toContain("publish: 6 ok · 0 failed · 0 skipped");
  });

  it("skips lanes whose target does not exist, with a reason", async () => {
    makeProject();
    seedEntry();
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
    });

    expect(code).toBe(0);
    expect(calls.sort()).toEqual([
      "publish-bili-zh",
      "publish-wechat-zh",
      "publish-yt-zh",
    ]);
    expect(logs()).toContain(
      "⏭ publish-yt-en — skipped: no l10n/en-US edition",
    );
    expect(logs()).toContain("⏭ shorts-zh — skipped: no vertical/ master");
    expect(logs()).toContain("⏭ shorts-en — skipped: no l10n/en-US/vertical");
    expect(logs()).toContain("publish: 3 ok · 0 failed · 3 skipped");
  });

  it("skips a lane that already has a backlog link — unless --force", async () => {
    makeProject({ en: true, vertical: true, enVertical: true });
    seedEntry({
      links: { "yt-zh": "https://youtu.be/abcdefghijk" },
      progress: { "publish-yt-zh": "2026-12-10T00:00:00.000Z" },
    });
    const { calls, runners } = mockRunners(0);

    const first = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
    });
    expect(first).toBe(0);
    expect(calls).not.toContain("publish-yt-zh");
    expect(logs()).toContain(
      "⏭ publish-yt-zh — skipped: already published: https://youtu.be/abcdefghijk",
    );

    calls.length = 0;
    const forced = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      force: true,
    });
    expect(forced).toBe(0);
    expect(calls).toContain("publish-yt-zh");
  });

  it("skips a lane whose on-disk upload receipt already has a link (manual upload)", async () => {
    const masterRoot = makeProject({
      en: true,
      vertical: true,
      enVertical: true,
    });
    mkdirSync(path.join(masterRoot, "youtube"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "youtube", "upload.json"),
      JSON.stringify({
        videoId: "zzzzzzzzzzz",
        watchUrl: "https://youtu.be/zzzzzzzzzzz",
      }),
    );
    seedEntry();
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
    });

    expect(code).toBe(0);
    expect(calls).not.toContain("publish-yt-zh");
    expect(logs()).toContain("already published: https://youtu.be/zzzzzzzzzzz");
  });

  it("--only runs exactly the requested lanes; unknown lanes fail the run", async () => {
    makeProject({ en: true, vertical: true, enVertical: true });
    seedEntry();
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["publish-yt-zh", "shorts-en"],
    });

    expect(code).toBe(0);
    expect(calls.sort()).toEqual(["publish-yt-zh", "shorts-en"]);

    const bad = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["yt-zh"],
    });
    expect(bad).toBe(1);
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain("unknown lane(s): yt-zh");
  });

  it("--dry-run lists planned lanes and targets, runs nothing, writes nothing", async () => {
    const masterRoot = makeProject({
      en: true,
      vertical: true,
      enVertical: true,
    });
    seedEntry();
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      dryRun: true,
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain("dry-run");
    expect(logs()).toContain(
      `would publish ${path.join("projects", SLUG, "l10n", "en-US")}`,
    );
    expect(logs()).toContain("nothing executed");
    const entry = loadBacklogStore(repoRoot).ideas[0]!;
    expect(entry.links).toBeUndefined();
    expect(entry.progress).toBeUndefined();
    expect(readFileSync(path.join(masterRoot, "article.md"), "utf8")).toContain(
      "body",
    );
  });

  it("stamps write-once receipts for the wechat and bilibili lanes", async () => {
    const masterRoot = makeProject();
    mkdirSync(path.join(masterRoot, "bilibili"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "bilibili", "bvid.txt"),
      "BV1ABCD2EFGH\n",
    );
    mkdirSync(path.join(masterRoot, "wechat"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "wechat", "upload.json"),
      JSON.stringify({
        title: "测试标题",
        description: "正文",
        topics: ["a", "b"],
        watchUrl: "https://weixin.qq.com/sph/abc",
      }),
    );
    seedEntry();
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      force: true,
    });

    expect(code).toBe(0);
    expect(calls.sort()).toEqual([
      "publish-bili-zh",
      "publish-wechat-zh",
      "publish-yt-zh",
    ]);
    const entry = loadBacklogStore(repoRoot).ideas[0]!;
    expect(entry.progress?.["publish-bili-zh"]).toBeDefined();
    expect(entry.progress?.["publish-zh"]).toBeDefined();
    expect(entry.progress?.["publish-wechat-zh"]).toBeDefined();
    expect(entry.links?.["bili-zh"]).toBe(
      "https://www.bilibili.com/video/BV1ABCD2EFGH",
    );
    expect(entry.links?.["wechat-zh"]).toBe("https://weixin.qq.com/sph/abc");
    expect(entry.publish?.["wechat-zh"]?.title).toBe("测试标题");
  });

  it("never clobbers an existing link (write-once) — but still stamps progress", async () => {
    const masterRoot = makeProject();
    mkdirSync(path.join(masterRoot, "bilibili"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "bilibili", "bvid.txt"),
      "BV1ABCD2EFGH\n",
    );
    seedEntry({ links: { "bili-zh": "https://old.example/bv" } });
    const { runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      force: true,
    });

    expect(code).toBe(0);
    const entry = loadBacklogStore(repoRoot).ideas[0]!;
    expect(entry.links?.["bili-zh"]).toBe("https://old.example/bv");
    expect(entry.progress?.["publish-bili-zh"]).toBeDefined();
  });

  it("reports a failed lane and exits non-zero", async () => {
    makeProject({ en: true });
    seedEntry();
    const { runners } = mockRunners({ "publish-yt-en": 1 });

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
    });

    expect(code).toBe(1);
    expect(logs()).toContain("✗ publish-yt-en — exit 1");
    expect(logs()).toContain("publish: 3 ok · 1 failed · 2 skipped");
  });

  it("turns a thrown lane into a failed outcome", async () => {
    makeProject();
    seedEntry();
    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners: {
        "publish-wechat-zh": async () => {
          throw new Error("boom");
        },
      },
    });

    expect(code).toBe(1);
    expect(logs()).toContain("✗ publish-wechat-zh — boom");
  });
});
describe("default lane runners — platform paths", () => {
  beforeEach(() => {
    vi.mocked(runYouTube).mockClear();
    vi.mocked(runShorts).mockClear();
    vi.mocked(publishWechat).mockClear();
    vi.mocked(runBilibili).mockClear();
    bili.execFileMock.mockClear();
  });

  it("publish-yt-zh uploads the master root, private, with a minimax thumbnail", async () => {
    const masterRoot = makeProject();
    seedEntry();
    vi.mocked(runYouTube).mockResolvedValue(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-yt-zh"],
    });

    expect(code).toBe(0);
    expect(runYouTube).toHaveBeenCalledWith({
      project: masterRoot,
      cwd: repoRoot,
      upload: true,
      privacy: "private",
      thumbnailProvider: "minimax",
      model: publishModel(),
    });
    // No receipt on disk → the lane still counts as ok, with the plain
    // "published" detail and no backlog write.
    expect(logs()).toContain("✓ publish-yt-zh — published");
  });

  it("publish-yt-en targets the l10n/en-US edition", async () => {
    const masterRoot = makeProject({ en: true });
    seedEntry();
    vi.mocked(runYouTube).mockResolvedValue(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-yt-en"],
    });

    expect(code).toBe(0);
    expect(runYouTube).toHaveBeenCalledWith(
      expect.objectContaining({
        project: path.join(masterRoot, "l10n", "en-US"),
      }),
    );
  });

  it("the shorts lanes upload the vertical masters", async () => {
    const masterRoot = makeProject({ vertical: true, enVertical: true });
    seedEntry();
    vi.mocked(runShorts).mockResolvedValue(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["shorts-zh", "shorts-en"],
    });

    expect(code).toBe(0);
    expect(runShorts).toHaveBeenCalledWith({
      project: path.join(masterRoot, "vertical"),
      cwd: repoRoot,
      upload: true,
    });
    expect(runShorts).toHaveBeenCalledWith({
      project: path.join(masterRoot, "l10n", "en-US", "vertical"),
      cwd: repoRoot,
      upload: true,
    });
  });

  it("the wechat lane succeeds quietly", async () => {
    const masterRoot = makeProject();
    seedEntry();
    vi.mocked(publishWechat).mockResolvedValue(undefined);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-wechat-zh"],
    });

    expect(code).toBe(0);
    expect(publishWechat).toHaveBeenCalledWith(masterRoot, { cwd: repoRoot });
  });

  it("the wechat lane turns a rejected upload into a failed outcome", async () => {
    makeProject();
    seedEntry();
    vi.mocked(publishWechat).mockRejectedValue(new Error("wechat oauth dead"));

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-wechat-zh"],
    });

    expect(code).toBe(1);
    expect(logs()).toContain("✗ publish-wechat-zh — exit 1");
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain("wechat oauth dead");
  });

  it("the bilibili lane stops before the python uploader when packaging fails", async () => {
    makeProject();
    seedEntry();
    vi.mocked(runBilibili).mockResolvedValue(3);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-bili-zh"],
    });

    expect(code).toBe(1);
    expect(logs()).toContain("✗ publish-bili-zh — exit 3");
    expect(bili.execFileMock).not.toHaveBeenCalled();
  });

  it("the bilibili lane runs scripts/bilibili-upload.py after packaging", async () => {
    const masterRoot = makeProject();
    seedEntry();
    vi.mocked(runBilibili).mockResolvedValue(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-bili-zh"],
    });

    expect(code).toBe(0);
    expect(runBilibili).toHaveBeenCalledWith({
      project: masterRoot,
      cwd: repoRoot,
      model: publishModel(),
    });
    expect(bili.execFileMock).toHaveBeenCalledWith(
      "python3",
      [path.join(repoRoot, "scripts", "bilibili-upload.py"), SLUG],
      expect.objectContaining({ cwd: repoRoot }),
      expect.any(Function),
    );
    // The lane succeeded and stamped its progress stages.
    const entry = loadBacklogStore(repoRoot).ideas[0]!;
    expect(entry.progress?.["publish-bili-zh"]).toBeDefined();
    expect(entry.progress?.["publish-zh"]).toBeDefined();
  });

  it("the bilibili lane surfaces the uploader's numeric exit code", async () => {
    makeProject();
    seedEntry();
    vi.mocked(runBilibili).mockResolvedValue(0);
    bili.state.error = Object.assign(new Error("uploader exploded"), {
      code: 7,
    });

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-bili-zh"],
    });

    expect(code).toBe(1);
    expect(logs()).toContain("✗ publish-bili-zh — exit 7");
  });

  it("a non-numeric uploader failure exits 1 with the message on stderr", async () => {
    makeProject();
    seedEntry();
    vi.mocked(runBilibili).mockResolvedValue(0);
    bili.state.error = new Error("python3: command not found");

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      only: ["publish-bili-zh"],
    });

    expect(code).toBe(1);
    expect(logs()).toContain("✗ publish-bili-zh — exit 1");
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain("python3: command not found");
  });
});

describe("registerPublish — commander wiring", () => {
  function cliProgram(): Command {
    const p = new Command();
    p.exitOverride(); // never process.exit on help/errors
    registerPublish(p);
    return p;
  }

  beforeEach(() => {
    vi.mocked(runYouTube).mockClear();
    vi.mocked(runShorts).mockClear();
    vi.mocked(publishWechat).mockClear();
    vi.mocked(runBilibili).mockClear();
    bili.execFileMock.mockClear();
  });

  it("maps --cwd/--only/--force/--dry-run through to the lane planner", async () => {
    makeProject({ en: true, vertical: true, enVertical: true });
    seedEntry();

    await cliProgram().parseAsync([
      "node",
      "video",
      "publish",
      SLUG,
      "--cwd",
      repoRoot,
      "--only",
      "publish-yt-zh, shorts-en",
      "--force",
      "--dry-run",
    ]);

    expect(process.exitCode).toBe(0);
    expect(logs()).toContain(
      "publish (dry-run): 2 lane(s) would run — nothing executed",
    );
    expect(logs()).toContain(`would publish ${path.join("projects", SLUG)}`);
    expect(logs()).toContain(
      path.join("projects", SLUG, "l10n", "en-US", "vertical"),
    );
    expect(runYouTube).not.toHaveBeenCalled();
    process.exitCode = 0;
  });

  it("drops empty --only segments", async () => {
    makeProject();
    seedEntry();

    await cliProgram().parseAsync([
      "node",
      "video",
      "publish",
      SLUG,
      "--cwd",
      repoRoot,
      "--only",
      " , publish-yt-zh ,",
      "--dry-run",
    ]);

    expect(process.exitCode).toBe(0);
    expect(logs()).toContain(
      "publish (dry-run): 1 lane(s) would run — nothing executed",
    );
    process.exitCode = 0;
  });

  it("publishes end to end through the CLI when --dry-run is absent", async () => {
    const masterRoot = makeProject();
    seedEntry();

    await cliProgram().parseAsync([
      "node",
      "video",
      "publish",
      SLUG,
      "--cwd",
      repoRoot,
      "--only",
      "publish-yt-zh",
    ]);

    expect(process.exitCode).toBe(0);
    expect(runYouTube).toHaveBeenCalledWith({
      project: masterRoot,
      cwd: repoRoot,
      upload: true,
      privacy: "private",
      thumbnailProvider: "minimax",
      model: publishModel(),
    });
    expect(logs()).toContain("✓ publish-yt-zh — published");
    process.exitCode = 0;
  });

  it("reports an empty project argument through the CLI", async () => {
    makeProject();

    await cliProgram().parseAsync([
      "node",
      "video",
      "publish",
      "",
      "--cwd",
      repoRoot,
    ]);

    expect(process.exitCode).toBe(1);
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain("project argument is empty");
    process.exitCode = 0;
  });
});

describe("disk receipt probes — every lane reads its own receipt shape", () => {
  it("skips shorts-zh on a film-root short receipt", async () => {
    const masterRoot = makeProject({ vertical: true });
    mkdirSync(path.join(masterRoot, "youtube", "short"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "youtube", "short", "upload.json"),
      JSON.stringify({ watchUrl: "https://youtu.be/short000001" }),
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["shorts-zh"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain(
      "⏭ shorts-zh — skipped: already published: https://youtu.be/short000001",
    );
  });

  it("accepts the vertical-copy receipt shape when the film-root one is absent", async () => {
    const masterRoot = makeProject({ vertical: true });
    mkdirSync(path.join(masterRoot, "vertical", "youtube", "short"), {
      recursive: true,
    });
    writeFileSync(
      path.join(masterRoot, "vertical", "youtube", "short", "upload.json"),
      JSON.stringify({ watchUrl: "https://youtu.be/short000002" }),
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["shorts-zh"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain("already published: https://youtu.be/short000002");
  });

  it("runs the shorts lane when the only receipt has an empty watchUrl", async () => {
    const masterRoot = makeProject({ vertical: true });
    mkdirSync(path.join(masterRoot, "youtube", "short"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "youtube", "short", "upload.json"),
      JSON.stringify({ watchUrl: "" }),
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["shorts-zh"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual(["shorts-zh"]);
    expect(logs()).toContain("✓ shorts-zh — published");
  });

  it("skips shorts-en on an edition short receipt", async () => {
    const masterRoot = makeProject({ enVertical: true });
    mkdirSync(path.join(masterRoot, "l10n", "en-US", "youtube", "short"), {
      recursive: true,
    });
    writeFileSync(
      path.join(masterRoot, "l10n", "en-US", "youtube", "short", "upload.json"),
      JSON.stringify({ watchUrl: "https://youtu.be/short000003" }),
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["shorts-en"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain("already published: https://youtu.be/short000003");
  });

  it("skips yt-en on an edition upload receipt (videoId fallback)", async () => {
    const masterRoot = makeProject({ en: true });
    mkdirSync(path.join(masterRoot, "l10n", "en-US", "youtube"), {
      recursive: true,
    });
    writeFileSync(
      path.join(masterRoot, "l10n", "en-US", "youtube", "upload.json"),
      JSON.stringify({ videoId: "abcdefghijk" }),
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["publish-yt-en"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain("already published: https://youtu.be/abcdefghijk");
  });

  it("skips the wechat and bilibili lanes on their disk receipts", async () => {
    const masterRoot = makeProject();
    mkdirSync(path.join(masterRoot, "wechat"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "wechat", "upload.json"),
      JSON.stringify({ watchUrl: "https://weixin.qq.com/sph/xyz" }),
    );
    mkdirSync(path.join(masterRoot, "bilibili"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "bilibili", "bvid.txt"),
      "BV1XYZ4ABCD\n",
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["publish-wechat-zh", "publish-bili-zh"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain(
      "already published: https://weixin.qq.com/sph/xyz",
    );
    expect(logs()).toContain(
      "already published: https://www.bilibili.com/video/BV1XYZ4ABCD",
    );
  });

  it("skips a lane when the store matches the slug by entry id", async () => {
    makeProject();
    seedBacklogFromYaml(
      repoRoot,
      [
        "schema: backlog/1",
        "ideas:",
        '  - id: "test-film"',
        "    topic: test film",
        "    status: idea",
        "    source: manual",
        '    created: "2026-12-01"',
        "    links:",
        '      yt-zh: "https://youtu.be/abcdefghijk"',
      ].join("\n"),
    );
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["publish-yt-zh"],
    });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(logs()).toContain("already published: https://youtu.be/abcdefghijk");
  });
});

describe("runPublishLanes — resolution and receipt failures", () => {
  it("fails with a clear error when no project matches", async () => {
    makeProject();
    const { runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: "ghost-film",
      cwd: repoRoot,
      runners,
    });

    expect(code).toBe(1);
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain(`no project matching "ghost-film"`);
  });

  it("fails on an ambiguous prefix", async () => {
    makeProject();
    const other = path.join(repoRoot, "projects", "test-film-two");
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, "article.md"), "# T\n");
    const { runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: "test-fil",
      cwd: repoRoot,
      runners,
    });

    expect(code).toBe(1);
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain(`ambiguous project "test-fil"`);
  });

  it("keeps lanes green when the backlog store is broken (receipts best-effort)", async () => {
    const masterRoot = makeProject();
    mkdirSync(path.join(masterRoot, "youtube"), { recursive: true });
    writeFileSync(
      path.join(masterRoot, "youtube", "upload.json"),
      JSON.stringify({
        videoId: "abcdefghijk",
        watchUrl: "https://youtu.be/abcdefghijk",
      }),
    );
    initBacklogStore(repoRoot);
    writeFileSync(path.join(repoRoot, "data", "factory.db"), "not a database");
    const { calls, runners } = mockRunners(0);

    const code = await runPublishLanes({
      project: SLUG,
      cwd: repoRoot,
      runners,
      only: ["publish-yt-zh"],
      // The on-disk receipt would skip the lane; force runs it so the
      // broken store is actually hit while stamping.
      force: true,
    });

    expect(code).toBe(0);
    expect(calls).toEqual(["publish-yt-zh"]);
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((a) => a.join(" "))
        .join("\n"),
    ).toContain("backlog receipt failed");
    expect(logs()).toContain("✓ publish-yt-zh — published");
  });
});
