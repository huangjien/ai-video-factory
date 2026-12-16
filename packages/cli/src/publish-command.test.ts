import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUBLISH_LANES,
  runPublishLanes,
  type LaneRunner,
  type PublishLaneId,
} from "./publish-command.js";
import { loadBacklogStore } from "./backlog-store.js";
import { seedBacklogFromYaml } from "./test-backlog-seed.js";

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
