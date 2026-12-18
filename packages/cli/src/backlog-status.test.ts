import * as fc from "fast-check";
import { initBacklogStore } from "./backlog-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runBacklogStatus } from "./backlog-status.js";
import { writeRun, type RunRecord } from "@video/workflow";
import { acquireAutoLock, releaseAutoLock } from "./backlog-auto.js";
import {
  loadBacklogStore,
  saveBacklogStore,
  type BacklogEntry,
} from "./backlog-store.js";

let repoRoot: string;
let out: string[];
const origLog = console.log;
const NOW = Date.parse("2026-11-19T12:00:00Z");

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-backlog-status-"));
  initBacklogStore(repoRoot);
  out = [];
  console.log = (...a: unknown[]) => out.push(a.join(" "));
});
afterEach(() => {
  console.log = origLog;
  rmSync(repoRoot, { recursive: true, force: true });
});

function seed(partial: Partial<BacklogEntry>): BacklogEntry {
  const store = loadBacklogStore(repoRoot);
  const entry: BacklogEntry = {
    id: "2026-11-19-top",
    topic: "为什么停火线能冻结几十年",
    status: "proposed",
    source: "manual",
    created: "2026-11-19",
    ...partial,
  };
  store.ideas.push(entry);
  saveBacklogStore(repoRoot, store);
  return entry;
}

function autoRecord(status: string, error?: string, ageMin = 10): void {
  const runs = path.join(repoRoot, "runs");
  mkdirSync(runs, { recursive: true });
  const f = path.join(
    runs,
    `backlog-auto-2026-11-19T${String(10 + ageMin).padStart(2, "0")}:00:00Z-001.yaml`,
  );
  writeFileSync(
    f,
    `stage: backlog-auto\nstatus: ${status}\nprovider: glm\n${error !== undefined ? `error: ${error}\n` : ""}`,
  );
  utimesSync(
    f,
    new Date(NOW - ageMin * 60 * 1000),
    new Date(NOW - ageMin * 60 * 1000),
  );
}

describe("runBacklogStatus", () => {
  it("reports an idle scheduler, no lock, nothing in progress", async () => {
    const code = await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/scheduler: not installed/);
    expect(text).toMatch(/auto run: idle/);
    expect(text).toMatch(/in progress: nothing/);
  });

  it("shows a live lock as a running pipeline", async () => {
    acquireAutoLock(repoRoot, NOW);
    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });
    releaseAutoLock(repoRoot);
    expect(out.join("\n")).toMatch(/RUNNING \(pid/);
  });

  it("reports generated lock owners according to the liveness probe", async () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs);
    const probe = vi.spyOn(process, "kill");
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 2, max: 1_000_000 }),
          fc.boolean(),
          async (pid, alive) => {
            out.length = 0;
            probe.mockReset().mockImplementation((_pid, signal) => {
              expect(signal).toBe(0);
              if (!alive) throw new Error("ESRCH");
              return true;
            });
            writeFileSync(
              path.join(runs, "backlog-auto.lock"),
              "pid: " + pid + "\n",
            );
            expect(
              await runBacklogStatus({
                cwd: repoRoot,
                plistDir: path.join(repoRoot, "LA"),
                runLaunchctl: async () => 0,
              }),
            ).toBe(0);
            expect(probe).toHaveBeenCalledWith(pid, 0);
            const line = out.find((text) => text.startsWith("auto run:"));
            expect(line).toContain(
              alive
                ? "RUNNING (pid " + pid + ")"
                : "owner pid " + pid + " is DEAD",
            );
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      probe.mockRestore();
    }
  });

  it("reads the stage checklist from the store's progress receipts first", async () => {
    // Records-first (2026-12-06): the receipts decide, and a recorded
    // stage stays done even when the artifact later vanishes from disk.
    seed({
      status: "drafted",
      project: "demo-film",
      progress: {
        "make-zh": "2026-11-19T08:00:00Z",
        "translate-en": "2026-11-19T09:00:00Z",
        "make-en": "2026-11-19T10:00:00Z",
        "publish-zh": "2026-11-19T11:00:00Z",
      },
    });

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/make-zh ✓/);
    expect(text).toMatch(/translate-en ✓/);
    expect(text).toMatch(/make-en ✓/);
    expect(text).toMatch(/publish-zh ✓/);
    expect(text).toMatch(/publish-en 手动可选/);
  });

  it("does not probe a deleted project directory — the record stands", async () => {
    seed({ status: "drafted", project: " vanished-film ".trim() });

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/draft-zh ✓/);
    expect(text).toMatch(/make-zh ✗/);
    // No "video make" advice for a project that cannot run — the record
    // is the truth, and the next step names the recovery.
    expect(text).not.toMatch(/→ continue: video make/);
    expect(text).toMatch(/以 backlog 记录为准/);
    expect(text).toMatch(/video draft --from-backlog 2026-11-19-top/);
  });

  it("derives the stage checklist and continue command for a half-produced idea", async () => {
    const drafted = seed({
      status: "drafted",
      project: "为什么停火线能冻结几十年",
    });
    const zhRoot = path.join(repoRoot, "projects", "为什么停火线能冻结几十年");
    mkdirSync(path.join(zhRoot, "output"), { recursive: true });
    writeFileSync(path.join(zhRoot, "article.md"), "# 停火线\n");
    writeFileSync(path.join(zhRoot, "output", "final-mixed.mp4"), "mp4");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/draft-zh ✓/);
    expect(text).toMatch(/make-zh ✓/);
    expect(text).toMatch(/translate-en ✗/);
    expect(text).toMatch(/make-en ✗/);
    expect(text).toMatch(
      /→ continue: video translate 为什么停火线能冻结几十年 en-US/,
    );
    void drafted;
  });

  it("keeps a half-published episode open (zh published, English missing)", async () => {
    seed({ status: "drafted", project: "半集" });
    const zhRoot = path.join(repoRoot, "projects", "半集");
    mkdirSync(path.join(zhRoot, "output"), { recursive: true });
    mkdirSync(path.join(zhRoot, "bilibili"), { recursive: true });
    writeFileSync(path.join(zhRoot, "article.md"), "# 半集\n");
    writeFileSync(path.join(zhRoot, "output", "final-mixed.mp4"), "mp4");
    writeFileSync(path.join(zhRoot, "bilibili", "bvid.txt"), "BV1\n");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/publish-zh ✓/);
    expect(text).toMatch(/publish-en 手动可选/);
    expect(text).toMatch(/→ continue: video translate 半集 en-US/);
    expect(text).not.toMatch(/nothing to continue/);
  });

  it("recognizes an English master and a localized Chinese release without asking to remake either", async () => {
    seed({ status: "drafted", project: "the-memento" });
    const english = path.join(repoRoot, "projects", "the-memento");
    const chinese = path.join(english, "l10n", "zh-CN");
    for (const [dir, locale] of [
      [english, "en"],
      [chinese, "zh"],
    ] as const) {
      mkdirSync(path.join(dir, "output"), { recursive: true });
      mkdirSync(path.join(dir, "youtube"), { recursive: true });
      writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "mp4");
      writeFileSync(
        path.join(dir, "youtube", "upload.json"),
        JSON.stringify({
          locale,
          videoId: "testVideo01",
          privacy: "private",
        }),
      );
    }
    mkdirSync(path.join(chinese, "bilibili"), { recursive: true });
    writeFileSync(path.join(chinese, "bilibili", "bvid.txt"), "BV1ed1qzbEst\n");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
    });

    expect(out.join("\n")).toMatch(
      /draft-en ✓  make-en ✓  translate-zh ✓  make-zh ✓  publish-zh ✓  publish-yt-zh ✓  publish-yt-en ✓  publish-en 手动可选[\s\S]*youtube-zh private  youtube-en private[\s\S]*continue: video vertical the-memento/,
    );

    out.length = 0;
    mkdirSync(path.join(english, "bilibili"), { recursive: true });
    writeFileSync(path.join(english, "bilibili", "bvid.txt"), "BV1ManualEn\n");
    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
    });
    expect(out.join("\n")).toMatch(/publish-en ✓/);
    expect(out.join("\n")).toContain(
      "https://www.bilibili.com/video/BV1ManualEn",
    );
  });

  it("names the panel judge's own failure reason", async () => {
    seed({});
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(
      path.join(runs, "backlog-judge-panel.yaml"),
      "schema: backlog-judge/2\n" +
        "fingerprint: abc\n" +
        "provider: gemini+openai\n" +
        "created: 2026-11-19T00:00:00Z\n" +
        "failure:\n" +
        '  message: "openai: OpenAI API 429: no credits | gemini: 429"\n',
    );
    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });
    expect(out.join("\n")).toMatch(
      /latest panel judge failure: .*OpenAI API 429/,
    );
  });

  it("names a panel ranking that ran without one editor", async () => {
    seed({});
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(
      path.join(runs, "backlog-judge-panel.yaml"),
      "schema: backlog-judge/2\n" +
        "fingerprint: abc\n" +
        "provider: gemini\n" +
        "created: 2026-11-19T00:00:00Z\n" +
        "ranking: []\n" +
        "degraded:\n" +
        "  - judge: openai\n" +
        '    reason: "openai: OpenAI API 429: no credits"\n',
    );
    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });
    expect(out.join("\n")).toMatch(
      /panel ranking ran without openai: .*OpenAI API 429/,
    );
  });

  it("lists failed auto runs with their detail", async () => {
    seed({});
    autoRecord("failed", "make-zh failed (exit 1) — resume or reset", 30);
    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });
    const text = out.join("\n");
    expect(text).toMatch(/failed runs/);
    expect(text).toMatch(/make-zh failed \(exit 1\)/);
  });

  it("notes a stale drafting entry with the reset escape", async () => {
    seed({
      status: "drafting",
      drafting_at: new Date(NOW - 30 * 60 * 60 * 1000).toISOString(),
    });
    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });
    const text = out.join("\n");
    expect(text).toMatch(/STALE >24h/);
    expect(text).toMatch(/video backlog reset 2026-11-19-top/);
  });

  it("a novel adaptation shows its two approval gates and stops before make", async () => {
    seed({ status: "drafted", project: "novel-film", kind: "novel" });
    const root = path.join(repoRoot, "projects", "novel-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 小说\n");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/script-review ✗/);
    expect(text).toMatch(/characters ✗/);
    expect(text).toMatch(/等待审批：逐节拍原文对照表/);
    expect(text).toMatch(/video backlog record novel-film script-review/);
    expect(text).not.toMatch(/→ continue: video make/);
  });

  it("a novel's stamped gates move the stop to the next one", async () => {
    seed({
      status: "drafted",
      project: "novel-film",
      kind: "novel",
      progress: { "script-review": "2026-11-19T08:00:00Z" },
    });
    const root = path.join(repoRoot, "projects", "novel-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 小说\n");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/script-review ✓/);
    expect(text).toMatch(/characters ✗/);
    expect(text).toMatch(/等待审批：人物定妆/);
    expect(text).toMatch(/video backlog record novel-film characters/);
  });

  it("all three gates stamped, the novel continues to make", async () => {
    seed({
      status: "drafted",
      project: "novel-film",
      kind: "novel",
      progress: {
        "script-review": "2026-11-19T08:00:00Z",
        characters: "2026-11-19T09:00:00Z",
        "storyboard-frames": "2026-11-19T10:00:00Z",
      },
    });
    const root = path.join(repoRoot, "projects", "novel-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 小说\n");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/script-review ✓/);
    expect(text).toMatch(/characters ✓/);
    expect(text).toMatch(/→ continue: video make novel-film/);
  });

  it("stops suggesting stages for a closed entry", async () => {
    seed({ status: "drafted", project: "closed-film" });
    const root = path.join(repoRoot, "projects", "closed-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 完结的片\n");
    // The store receipt and the marker file — either is enough; both is
    // what the operator flow stamps.
    const store = loadBacklogStore(repoRoot);
    const entry = store.ideas.find((e) => e.project === "closed-film");
    entry?.progress ? (entry.progress["closed"] = "2026-12-08") : null;
    saveBacklogStore(repoRoot, store);
    writeFileSync(path.join(root, "closed"), "closed: 2026-12-08\n");

    await runBacklogStatus({ cwd: repoRoot });
    const text = out.join("\n");
    expect(text).toContain("已完结（不再投入）：1 个");
    // The entry is not listed as pending work...
    expect(text).not.toMatch(/in progress: .*closed-film/);
    // ...and no stage is suggested for it.
    expect(text).not.toContain("→ continue: video make closed-film");
  });

  it("lists a failed run from a project tree", async () => {
    seed({ status: "drafted", project: "broken-film" });
    const root = path.join(repoRoot, "projects", "broken-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 坏片\n");
    await writeRun(root, {
      run_id: "make-2026-11-19T11:00:00Z-001",
      stage: "make-zh",
      status: "failed",
      actor: "tool",
      tool: "video",
      input_commit: "abc1234",
      input_files: [],
      output_files: [],
      created_at: "2026-11-19T11:00:00Z",
      error: "  tts failed (exit 1)  ",
    } satisfies RunRecord);

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/failed project runs/);
    expect(text).toMatch(/broken-film · make-zh — tts failed \(exit 1\)/);
  });

  it("stamps each stage with when it ran and how long it took", async () => {
    seed({ status: "drafted", project: "stamped-film" });
    const root = path.join(repoRoot, "projects", "stamped-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 有时间戳的片\n");
    await writeRun(root, {
      run_id: "draft-2026-12-08T09:00:00Z-001",
      stage: "draft",
      status: "succeeded",
      actor: "tool",
      tool: "video-draft",
      input_commit: "abc1234",
      input_files: [],
      output_files: ["article.md"],
      created_at: "2026-12-08T09:00:00Z",
      duration_ms: 95_000,
    } satisfies RunRecord);

    await runBacklogStatus({ cwd: repoRoot });
    const text = out.join("\n");
    // The stage row carries the time and the duration.
    expect(text).toMatch(/draft-zh ✓ \(.*1m35s\)/);
  });

  it("shows how far a crashed make got (the journal is the receipt)", async () => {
    // No `make-zh` receipt in the store — the run died before the whole
    // make succeeded. The per-step journal is the evidence.
    seed({ status: "drafted", project: "half-film" });
    const root = path.join(repoRoot, "projects", "half-film");
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 半片\n");
    writeFileSync(
      path.join(root, "storyboard", "storyboard.yaml"),
      "scenes: []\n",
    );
    for (const [step, status] of [
      ["sync-storyboard", "succeeded"],
      ["generate-visuals", "succeeded"],
      ["tts", "failed"],
    ] as const) {
      await writeRun(root, {
        run_id: `make-${step}-2026-12-08T09:00:00Z-001`,
        stage: `make-${step}`,
        status,
        actor: "tool",
        tool: "make",
        input_commit: "abc1234",
        input_files: [],
        output_files: [],
        created_at: "2026-12-08T09:00:00Z",
        ...(status === "failed" ? { error: "tts died" } : {}),
      } satisfies RunRecord);
    }

    await runBacklogStatus({ cwd: repoRoot });
    const text = out.join("\n");
    expect(text).toContain("make-zh ●");
    expect(text).toContain("停在 tts");
  });

  it("does not list a project whose runs all succeeded", async () => {
    seed({ status: "drafted", project: "good-film" });
    const root = path.join(repoRoot, "projects", "good-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 好片\n");
    await writeRun(root, {
      run_id: "make-2026-11-19T11:00:00Z-001",
      stage: "make-zh",
      status: "succeeded",
      actor: "tool",
      tool: "video",
      input_commit: "abc1234",
      input_files: [],
      output_files: [],
      created_at: "2026-11-19T11:00:00Z",
    } satisfies RunRecord);

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).not.toMatch(/failed project runs/);
    expect(text).not.toMatch(/good-film · make-zh/);
  });

  it("skips a project tree that does not exist", async () => {
    seed({ status: "drafted", project: "ghost-film" });

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).not.toMatch(/failed project runs/);
    expect(text).not.toMatch(/ghost-film ·/);
  });

  it("lists a failed run from a project's l10n subtree", async () => {
    seed({ status: "drafted", project: "l10n-film" });
    const root = path.join(repoRoot, "projects", "l10n-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 片\n");
    const localized = path.join(root, "l10n", "en-US");
    await writeRun(localized, {
      run_id: "make-2026-11-19T10:00:00Z-001",
      stage: "make-en",
      status: "failed",
      actor: "tool",
      tool: "video",
      input_commit: "abc1234",
      input_files: [],
      output_files: [],
      created_at: "2026-11-19T10:00:00Z",
      error: "render crashed",
    } satisfies RunRecord);

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).toMatch(/l10n-film\/l10n\/en-US · make-en — render crashed/);
  });

  it("a non-novel entry never shows gates", async () => {
    seed({ status: "drafted", project: "essay-film" });
    const root = path.join(repoRoot, "projects", "essay-film");
    mkdirSync(path.join(root, "output"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), "# 随笔\n");

    await runBacklogStatus({
      cwd: repoRoot,
      plistDir: path.join(repoRoot, "LA"),
      runLaunchctl: async () => 0,
    });

    const text = out.join("\n");
    expect(text).not.toMatch(/script-review/);
    expect(text).not.toMatch(/等待审批/);
  });
});
