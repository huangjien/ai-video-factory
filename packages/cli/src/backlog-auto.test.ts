import * as fc from "fast-check";
import { initBacklogStore, recordProgress } from "./backlog-store.js";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import type * as PanelModule from "./backlog-judge-panel.js";
import { tmpdir } from "node:os";
import path from "node:path";

/** Write a file and backdate its mtime (the idle scanner reads mtimes). */
function touch(file: string, when: number): void {
  writeFileSync(
    file,
    existsSync(file) ? readFileSync(file, "utf8") : "",
    "utf8",
  );
  utimesSync(file, new Date(when), new Date(when));
}

// The auto producer orchestrates four stages; every one is stubbed so the
// trigger/lock/pick logic runs offline.
const draftMock = vi.fn();
const makeMock = vi.fn();
const translateMock = vi.fn();
const judgeMock = vi.fn();
const approveMock = vi.fn();
vi.mock("./backlog-draft.js", () => ({
  runDraftFromBacklog: (...a: unknown[]) =>
    (draftMock as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("./make-command.js", () => ({
  runMakeCli: (...a: unknown[]) =>
    (makeMock as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("./translate-command.js", () => ({
  runTranslate: (...a: unknown[]) =>
    (translateMock as (...x: unknown[]) => unknown)(...a),
  l10nRootOrThrow: (projectRoot: string) =>
    path.join(projectRoot, "l10n", "en-US"),
}));
const shortsMock = vi.fn();
vi.mock("./shorts-command.js", () => ({
  runShorts: (...a: unknown[]) =>
    (shortsMock as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("./youtube-command.js", () => ({
  resolveYouTubeCredentials: async () => {
    throw new Error("offline test");
  },
  runYouTube: vi.fn(),
}));
const verticalMock = vi.fn();
vi.mock("./vertical-command.js", () => ({
  runVertical: (...a: unknown[]) =>
    (verticalMock as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("./backlog-judge-panel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PanelModule>()),
  runBacklogJudgePanel: (...a: unknown[]) =>
    (judgeMock as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("@video/workflow", () => ({
  writeRun: vi.fn(async () => undefined),
  safeGitHead: () => "unknown",
  formatRunId: (stage: string) => `${stage}-test`,
  approveCheckpoint: (...a: unknown[]) =>
    (approveMock as (...x: unknown[]) => unknown)(...a),
}));

import {
  oldestOpenId,
  pickTopOpenId,
  runBacklogAuto,
  stageTook,
  minimaxIdleMinutes,
  acquireAutoLock,
  fetchMiniMaxQuota,
  publishModel,
  shortsDescription,
} from "./backlog-auto.js";
import {
  loadBacklogStore,
  saveBacklogStore,
  type BacklogEntry,
} from "./backlog-store.js";
import {
  expectedJudgeIds,
  makeJudgeCacheRecord,
  PANEL_JUDGE_CACHE,
  writeJudgeCache,
} from "./backlog-judge-cache.js";
import { panelInputs } from "./backlog-judge-panel.js";
import { writeRun } from "@video/workflow";

let repoRoot: string;
let consoleOutput: string[];
let consoleErrors: string[];
const origLog = console.log;
const origErr = console.error;
const NOW = Date.parse("2026-11-19T12:00:00Z");

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-backlog-auto-"));
  initBacklogStore(repoRoot);
  consoleOutput = [];
  consoleErrors = [];
  console.log = (...a: unknown[]) => consoleOutput.push(a.join(" "));
  console.error = (...a: unknown[]) => consoleErrors.push(a.join(" "));
  draftMock.mockReset().mockResolvedValue(0);
  makeMock.mockReset().mockResolvedValue(0);
  translateMock.mockReset().mockResolvedValue(0);
  verticalMock.mockReset().mockResolvedValue(0);
  shortsMock
    .mockReset()
    .mockImplementation(async ({ project }: { project: string }) => {
      mkdirSync(path.join(project, "youtube"), { recursive: true });
      writeFileSync(path.join(project, "youtube", "shorts.mp4"), "test");
      return 0;
    });
  // The real judge writes a ranking the contract accepts; the stub must
  // do the same or the auto flow refuses the pick it just judged.
  judgeMock.mockReset().mockImplementation(async () => {
    writeValidJudgeCache();
    return 0;
  });
  approveMock.mockReset().mockResolvedValue({ ok: true });
  process.env["MINIMAX_API_KEY"] = "test-key";
});
afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  rmSync(repoRoot, { recursive: true, force: true });
  delete process.env["MINIMAX_API_KEY"];
});

function seed(partial: Partial<BacklogEntry>): BacklogEntry {
  const store = loadBacklogStore(repoRoot);
  const entry: BacklogEntry = {
    id: "2026-11-19-top-idea",
    topic: "为什么停火线能冻结几十年",
    status: "proposed",
    source: "harvest:docs/plans/x.md",
    created: "2026-11-19",
    ...partial,
  };
  store.ideas.push(entry);
  saveBacklogStore(repoRoot, store);
  return entry;
}

/** Write a judge cache the CURRENT contract accepts: one row per OPEN
 *  idea (the ranking length must match), under the fingerprint of the
 *  current inputs. `rankFirstId`, when still open, goes first. */
function writeValidJudgeCache(rankFirstId?: string, eligible = true): void {
  const store = loadBacklogStore(repoRoot);
  const fingerprint = panelInputs(repoRoot, store).fingerprint;
  const ids = expectedJudgeIds(store);
  const first =
    rankFirstId !== undefined && ids.includes(rankFirstId)
      ? rankFirstId
      : ids[0];
  const ordered =
    first !== undefined ? [first, ...ids.filter((id) => id !== first)] : [];
  writeJudgeCache(
    repoRoot,
    makeJudgeCacheRecord({
      fingerprint,
      provider: "glm",
      created: "2026-11-19T00:00:00.000Z",
      ranking: ordered.map((id, index) => ({
        id,
        rank: index + 1,
        reason: "r",
        eligible,
      })),
    }),
    PANEL_JUDGE_CACHE,
  );
}

function seedJudgeCache(rankFirstId: string): void {
  writeValidJudgeCache(rankFirstId);
}

/** What the real judge leaves in the cache when a run fails. */
function writeJudgeFailure(
  failure: { message: string; no_judge?: boolean },
  fingerprint = "current",
): void {
  writeJudgeCache(
    repoRoot,
    makeJudgeCacheRecord({
      fingerprint:
        fingerprint === "current"
          ? panelInputs(repoRoot, loadBacklogStore(repoRoot)).fingerprint
          : fingerprint,
      provider: "google+openai",
      created: "2026-11-28T00:00:00.000Z",
      failure,
    }),
    PANEL_JUDGE_CACHE,
  );
}

/** The quota fetch is the network seam: default = healthy (both windows 90%). */
function quotaOk(): typeof fetch {
  return quotaFetch(90, 90);
}

function quotaFetch(interval: number, weekly: number): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        model_remains: [
          {
            model_name: "general",
            current_interval_remaining_percent: interval,
            current_weekly_remaining_percent: weekly,
          },
        ],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
}

function readyToFire(): Record<string, unknown> {
  seed({ status: "proposed" });
  seedJudgeCache("2026-11-19-top-idea");
  return {
    cwd: repoRoot,
    fetchImpl: quotaOk(),
    runPublish: async () => 0,
  };
}

/** A storyboard whose scenes carry durations — what
 *  `projectDurationSec` and the zh-resume ordering read. */
function seedStoryboard(slug: string, durations: number[]): void {
  const root = path.join(repoRoot, "projects", slug);
  mkdirSync(path.join(root, "storyboard"), { recursive: true });
  writeFileSync(
    path.join(root, "storyboard", "storyboard.yaml"),
    `scenes:\n${durations.map((d) => `  - duration: ${d}`).join("\n")}\n`,
  );
}

describe("oldestOpenId — the unranked fallback", () => {
  const base = {
    topic: "t",
    source: "manual",
    created: "2026-12-31",
  };
  const scored = (id: string, score: number) => ({
    id,
    ...base,
    status: "idea" as const,
    judge: { score, rank: 1, eligible: true, judged_at: "2026-12-31" },
  });

  it("skips a deferred entry even when it is the oldest open one", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push(
      {
        ...scored("2026-12-01-a-held", 100),
        deferred_until: "2099-01-01",
      },
      scored("2026-12-02-b-open", 50),
    );
    expect(oldestOpenId(store)).toBe("2026-12-02-b-open");
  });

  it("an expired hold un-holds the entry", () => {
    const store = initBacklogStore(repoRoot);
    store.ideas.push({
      ...scored("2026-12-01-a-expired", 100),
      deferred_until: "2020-01-01",
    });
    expect(oldestOpenId(store)).toBe("2026-12-01-a-expired");
  });
});

describe("fetchMiniMaxQuota", () => {
  it("returns the general-bucket window percentages", async () => {
    const q = await fetchMiniMaxQuota(quotaOk());
    expect(q).toEqual({ intervalRemaining: 90, weeklyRemaining: 90 });
  });

  it("fails loudly without a key or without the general bucket", async () => {
    delete process.env["MINIMAX_API_KEY"];
    await expect(fetchMiniMaxQuota(quotaOk())).rejects.toThrow(
      /MINIMAX_API_KEY is not set/,
    );
    process.env["MINIMAX_API_KEY"] = "test-key";
    const noBucket = (async () =>
      new Response(
        JSON.stringify({ model_remains: [{ model_name: "video" }] }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(fetchMiniMaxQuota(noBucket)).rejects.toThrow(
      /no general-bucket percentages/,
    );
  });
});
describe("stageTook", () => {
  it("reads seconds under a minute, then minutes, then hours and minutes", () => {
    expect(stageTook(45_400)).toBe("45s");
    expect(stageTook(59_900)).toBe("1m");
    expect(stageTook(3_301_000)).toBe("55m");
    expect(stageTook(4_320_000)).toBe("1h12m");
  });
});

describe("minimaxIdleMinutes", () => {
  it("is Infinity with no minimax evidence anywhere", () => {
    expect(minimaxIdleMinutes(repoRoot, NOW)).toBe(Number.POSITIVE_INFINITY);
  });

  it("sees a fresh minimax run record as recent work", () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    const f = path.join(runs, "draft-judge-x.yaml");
    writeFileSync(f, "provider: minimax\nmodel: MiniMax-M3\n");
    touch(f, NOW - 5 * 60 * 1000);
    expect(minimaxIdleMinutes(repoRoot, NOW)).toBeLessThan(10);
  });

  it("a glm-only record is NOT minimax work", () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    const f = path.join(runs, "draft-judge-x.yaml");
    writeFileSync(f, "provider: glm\n");
    touch(f, NOW - 5 * 60 * 1000);
    expect(minimaxIdleMinutes(repoRoot, NOW)).toBe(Number.POSITIVE_INFINITY);
  });

  it("fresh TTS audio counts even without a run record", () => {
    const audio = path.join(repoRoot, "projects", "demo", "assets", "audio");
    mkdirSync(audio, { recursive: true });
    const f = path.join(audio, "scene-1.wav");
    writeFileSync(f, "wav");
    touch(f, NOW - 30 * 60 * 1000);
    expect(minimaxIdleMinutes(repoRoot, NOW)).toBeLessThan(60);
  });
});

describe("acquireAutoLock", () => {
  it("second acquire fails while the first holds it", () => {
    expect(acquireAutoLock(repoRoot, NOW).acquired).toBe(true);
    const second = acquireAutoLock(repoRoot, NOW);
    expect(second.acquired).toBe(false);
    expect(second.acquired === false ? second.reason : "").toMatch(
      /another backlog auto is running/,
    );
  });

  it("a stale lock from a dead pid is taken over after 3h", () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    const lock = path.join(runs, "backlog-auto.lock");
    writeFileSync(lock, "pid: 999999999\ntaken: 2026-11-19T00:00:00Z\n");
    utimesSync(
      lock,
      new Date(NOW - 4 * 60 * 60 * 1000),
      new Date(NOW - 4 * 60 * 60 * 1000),
    );
    expect(acquireAutoLock(repoRoot, NOW).acquired).toBe(true);
  });
});

describe("runBacklogAuto — trigger gates", () => {
  it("drafts only when a quota window is below the bar — no make runs", async () => {
    seedJudgeCache("2026-11-19-top-idea");
    seed({});
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaFetch(90, 40),
    });
    expect(code).toBe(0);
    expect(draftMock).toHaveBeenCalledTimes(1);
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-top-idea",
      draft: { model: "glm", judgeModel: "glm", noAsk: true },
    });
    expect(makeMock).not.toHaveBeenCalled();
    const text = consoleOutput.join("\n");
    expect(text).toMatch(/quota below the bar/);
    expect(text).toMatch(/draft-only complete/);
    expect(text).toMatch(/make deferred/);
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
  });

  it("the draft-only lane refuses at the drafting cap", async () => {
    seedJudgeCache("2026-11-19-top-idea");
    seed({});
    for (const suffix of ["b1", "b2", "b3"]) {
      seed({
        id: `2026-11-19-${suffix}`,
        topic: `忙碌${suffix}`,
        status: "drafting",
        drafting_at: new Date().toISOString(),
      });
    }
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaFetch(90, 40),
    });
    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toMatch(/already drafting \(cap 3\)/);
  });

  it("a below-bar dry run names the would-pick and writes nothing", async () => {
    seedJudgeCache("2026-11-19-top-idea");
    seed({});
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaFetch(90, 40),
      dryRun: true,
    });
    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(loadBacklogStore(repoRoot).ideas[0]?.status).toBe("proposed");
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
    expect(consoleOutput.join("\n")).toMatch(
      /dry run — would draft-only 2026-11-19-top-idea, make deferred/,
    );
  });

  it("the draft-only lane seats the panel with glm alone", async () => {
    seed({ status: "idea" });
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaFetch(90, 40),
    });
    expect(code).toBe(0);
    expect(judgeMock).toHaveBeenCalledWith(
      expect.objectContaining({ seats: ["glm"] }),
    );
    expect(draftMock).toHaveBeenCalledTimes(1);
  });

  it("records the reset time next to each quota window when the reply has one", async () => {
    seedJudgeCache("2026-11-19-top-idea");
    seed({});
    const now = Date.now();
    const withReset = (async () =>
      new Response(
        JSON.stringify({
          model_remains: [
            {
              model_name: "general",
              current_interval_remaining_percent: 90,
              current_weekly_remaining_percent: 40,
              end_time: now + 1 * 3_600_000,
              weekly_end_time: now + 5.2 * 3_600_000,
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await runBacklogAuto({ cwd: repoRoot, fetchImpl: withReset });
    const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
      error?: string;
    };
    expect(written.error).toContain(
      "quota: 5h 90% (reset 1.0h), week 40% (reset 5.2h) (bar 80%)",
    );
  });

  it("refuses when MiniMax worked within the hour", async () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    const f = path.join(runs, "tts-x.yaml");
    writeFileSync(f, "provider: minimax\n");
    const code = await runBacklogAuto(readyToFire());
    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toMatch(/worked .* ago/);
    void f;
  });

  it("a mid-pipeline drafting entry no longer blocks the run", async () => {
    seed({
      id: "2026-11-19-stuck",
      topic: "卡住的点子",
      status: "drafting",
      drafting_at: new Date().toISOString(),
    });
    const code = await runBacklogAuto(readyToFire());
    expect(code).toBe(0);
    expect(draftMock).toHaveBeenCalled();
    expect(consoleOutput.join("\n")).not.toMatch(/mid-pipeline/);
  });
});

describe("runBacklogAuto — the subscription-provider mandate", () => {
  it("re-seats the panel and pins draft+translate to minimax/glm", async () => {
    seed({ status: "idea" });
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(judgeMock).toHaveBeenCalledWith(
      expect.objectContaining({ seats: ["minimax", "glm"] }),
    );
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      draft: { model: "glm", judgeModel: "minimax" },
    });
    expect(translateMock.mock.calls[0]?.[0]).toMatchObject({ model: "glm" });
  });

  it("zh-resume picks by completion target, judge score, then scene count", async () => {
    const stamp = (score: number) => ({
      score,
      rank: 1,
      eligible: true,
      judged_at: "2026-11-19T00:00:00Z",
    });
    // 400s planned — target missed, so the 95-point judge score cannot
    // buy the first slot.
    seed({
      id: "2026-11-19-long-judged",
      topic: "长片甲",
      status: "drafted",
      judge: stamp(95),
    });
    seedStoryboard("长片甲", [200, 200]);
    // Target met, best score, fewest scenes — the winner.
    seed({
      id: "2026-11-19-short-b",
      topic: "短片乙",
      status: "drafted",
      judge: stamp(70),
    });
    seedStoryboard("短片乙", [100]);
    // Same target and score as 乙 but 5 scenes — the cost proxy ranks it
    // behind.
    seed({
      id: "2026-11-19-short-c",
      topic: "短片丙",
      status: "drafted",
      judge: stamp(70),
    });
    seedStoryboard("短片丙", [20, 20, 20, 20, 20]);
    // Target met but unscored — sorts behind every scored entry.
    seed({ id: "2026-11-19-short-d", topic: "短片丁", status: "drafted" });
    seedStoryboard("短片丁", [100]);

    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
      noShorts: true,
    });
    expect(code).toBe(0);
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({ project: "短片乙" });
    // The ordering reason lives in the run record's conditions, next to
    // the en-debt phase note — not on the console.
    const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
      error?: string;
    };
    expect(written?.error).toMatch(
      /zh-resume pick: 2026-11-19-short-b \(completion target met, judge 70\/100, scenes 1\)/,
    );
  });
});

describe("runBacklogAuto — the pipeline", () => {
  it("fires all four stages in order and auto-approves the idea", async () => {
    approveMock.mockImplementation(async (root: string) => {
      mkdirSync(path.join(root, "storyboard"), { recursive: true });
      writeFileSync(
        path.join(root, "storyboard", "storyboard.yaml"),
        "scenes:\n  - id: scene-01\n    duration: 1\n",
      );
      return { ok: true };
    });
    const footage = path.join(
      repoRoot,
      "projects",
      "为什么停火线能冻结几十年",
      "assets",
      "video",
    );
    mkdirSync(footage, { recursive: true });
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=64x64:d=1",
      "-c:v",
      "libx264",
      path.join(footage, "scene_1.mp4"),
    ]);

    const code = await runBacklogAuto(readyToFire());
    expect(code).toBe(0);
    expect(draftMock).toHaveBeenCalledTimes(1);
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-top-idea",
      draft: { cwd: repoRoot, noAsk: true },
    });
    expect(makeMock).toHaveBeenCalledTimes(2);
    // make-footage is operator-only (2026-12-11 cost mandate): a clip is
    // sitting on disk, yet the auto lane still renders from the stills.
    expect(makeMock.mock.calls[0]?.[0]).not.toHaveProperty("requireFootage");
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({
      project: "为什么停火线能冻结几十年",
      cwd: repoRoot,
    });
    expect(makeMock.mock.calls[1]?.[0]).not.toHaveProperty("requireFootage");
    expect(makeMock.mock.calls[1]?.[0]).toMatchObject({
      project: "为什么停火线能冻结几十年",
      lang: "en-US",
    });
    expect(translateMock).toHaveBeenCalledTimes(1);
    expect(translateMock.mock.calls[0]?.[0]).toMatchObject({
      project: "为什么停火线能冻结几十年",
      lang: "en-US",
    });
    // Both storyboards are approved before their renders — the gate that
    // killed the first real auto run (render-preview refuses otherwise).
    expect(approveMock).toHaveBeenCalledTimes(2);
    expect(approveMock.mock.calls[0]?.[1]).toMatchObject({
      stage: "storyboard",
    });
    expect(String(approveMock.mock.calls[0]?.[0])).toContain("projects");
    expect(String(approveMock.mock.calls[1]?.[0])).toContain(
      path.join("l10n", "en-US"),
    );
    // The draft stage is mocked here, so the FINAL drafted stamp belongs
    // to the real draft — auto's own visible effect is the approval.
    const entry = loadBacklogStore(repoRoot).ideas.find(
      (e) => e.id === "2026-11-19-top-idea",
    );
    expect(entry?.status).toBe("idea");
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
  });

  it("a novel adaptation stops after the draft — no paid stage fires", async () => {
    // 2026-12-07 operator mandate: 原文对照 + 人物定妆 need a human; the
    // nightly run drafts and parks the entry at the approval gates.
    seed({
      status: "idea",
      source: "manual",
      kind: "novel",
      topic: "毛大福",
    });
    seedJudgeCache("2026-11-19-top-idea");

    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });

    expect(code).toBe(0);
    expect(draftMock).toHaveBeenCalledTimes(1);
    expect(approveMock).not.toHaveBeenCalled();
    expect(makeMock).not.toHaveBeenCalled();
    expect(translateMock).not.toHaveBeenCalled();
    expect(shortsMock).not.toHaveBeenCalled();
    const text = consoleOutput.join("\n");
    expect(text).toMatch(/停在两道人工审批门前/);
    expect(text).toMatch(/video backlog record 毛大福 script-review/);
    expect(text).toMatch(/video backlog record 毛大福 characters/);
    expect(vi.mocked(writeRun).mock.calls.at(-1)?.[1]).toMatchObject({
      status: "succeeded", // awaiting-approval maps onto it; the reason lives in error
      error: expect.stringMatching(/novel: stopped after draft/),
    });
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
  });

  it("records how long each stage took", async () => {
    // Only Date is faked — the make stub moves the clock, nothing waits.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      makeMock.mockImplementationOnce(async () => {
        vi.setSystemTime(NOW + 37 * 60_000);
        return 0;
      });
      const code = await runBacklogAuto(readyToFire());
      expect(code).toBe(0);
      const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
        error?: string;
      };
      expect(written?.error).toMatch(
        /draft-zh 0s \| approve-storyboard-zh 0s \| make-zh 37m \| publish-wechat-zh 0s \| translate-en 0s/,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("records stage timings when production fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      makeMock.mockImplementationOnce(async () => {
        vi.setSystemTime(NOW + 37 * 60_000);
        return 1;
      });
      await runBacklogAuto(readyToFire());
      expect(vi.mocked(writeRun).mock.calls.at(-1)?.[1]).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/draft-zh 0s .* make-zh 37m/),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-approves a proposed entry and takes the first OPEN ranked idea when the top one is drafted", async () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(
      path.join(runs, "backlog-judge-" + "b".repeat(64) + ".yaml"),
      `schema: backlog-judge/1\nranking:\n  - id: 2026-11-19-top-idea\n    rank: 1\n    reason: stale — drafted since\n  - id: 2026-11-19-second\n    rank: 2\n    reason: next open\n`,
      "utf8",
    );
    seed({ id: "2026-11-19-second", topic: "第二个点子", status: "idea" });
    seed({ id: "2026-11-19-top-idea", status: "drafted", project: "x" });

    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-second",
    });
  });

  it("picks the highest stored judge score without running the judge again", async () => {
    // Records-first (2026-12-06): a scored entry is never re-computed —
    // with every open idea scored, the judge is not called at all.
    seed({
      id: "2026-11-19-top-idea",
      topic: "第一个点子",
      status: "idea",
      judge: {
        score: 91,
        rank: 1,
        eligible: true,
        judged_at: "2026-11-18T00:00:00Z",
      },
    });
    seed({
      id: "2026-11-19-second",
      topic: "第二个点子",
      status: "idea",
      judge: {
        score: 55,
        rank: 2,
        eligible: true,
        judged_at: "2026-11-18T00:00:00Z",
      },
    });

    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(judgeMock).not.toHaveBeenCalled();
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-top-idea",
    });
  });

  it("an ineligible top score refuses with a re-stock hint, not a judge run", async () => {
    seed({
      id: "2026-11-19-top-idea",
      status: "idea",
      judge: {
        score: 91,
        rank: 1,
        eligible: false,
        judged_at: "2026-11-18T00:00:00Z",
      },
    });
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(judgeMock).not.toHaveBeenCalled();
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toMatch(/judged a retell or duplicate/);
  });

  it("a failed stage aborts, keeps the lock released, and leaves the idea approved-but-unstamped", async () => {
    makeMock.mockResolvedValueOnce(1); // make-zh fails
    const code = await runBacklogAuto(readyToFire());
    expect(code).toBe(1);
    expect(translateMock).not.toHaveBeenCalled();
    expect(draftMock).toHaveBeenCalledTimes(1);
    const entry = loadBacklogStore(repoRoot).ideas.find(
      (e) => e.id === "2026-11-19-top-idea",
    );
    // The real draft stamps drafting→drafted; with it mocked the entry
    // rests at the auto-approved state, ready for a manual resume.
    expect(entry?.status).toBe("idea");
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
    expect(consoleErrors.join("\n")).toMatch(/stage make-zh failed/);
  });

  it("never renders a language whose storyboard approval was refused", async () => {
    const original = repoRoot;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("zh", "en"), async (refused) => {
        repoRoot = mkdtempSync(path.join(tmpdir(), "video-approval-"));
        initBacklogStore(repoRoot);
        try {
          makeMock.mockClear();
          consoleErrors.length = 0;
          approveMock.mockReset().mockImplementation(async (root: string) => {
            const language = root.includes(path.join("l10n", "en-US"))
              ? "en"
              : "zh";
            return language === refused
              ? { ok: false, error: "refused" }
              : { ok: true };
          });
          expect(await runBacklogAuto(readyToFire())).toBe(1);
          expect(makeMock).toHaveBeenCalledTimes(refused === "zh" ? 0 : 1);
          expect(consoleErrors.join("\n")).toContain(
            "stage approve-storyboard-" + refused + " failed",
          );
          expect(
            existsSync(path.join(repoRoot, "runs", "backlog-auto.lock")),
          ).toBe(false);
        } finally {
          rmSync(repoRoot, { recursive: true, force: true });
          repoRoot = original;
        }
      }),
      { numRuns: 2, examples: [["zh"], ["en"]] },
    );
  });

  it("a live lock blocks the run", async () => {
    acquireAutoLock(repoRoot, NOW);
    const code = await runBacklogAuto(readyToFire());
    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toMatch(/another backlog auto is running/);
  });

  it("dry run decides but writes nothing", async () => {
    const code = await runBacklogAuto({ ...readyToFire(), dryRun: true });
    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(loadBacklogStore(repoRoot).ideas[0]?.status).toBe("proposed");
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
    expect(consoleOutput.join("\n")).toMatch(/dry run — nothing executed/);
  });

  it("ignores the legacy per-hash judge caches", async () => {
    // The judge cache is ONE file (runs/backlog-judge.yaml, fingerprinted
    // against the current inputs). The old per-hash files are removed on
    // sight and must never decide the pick — here they rank a stale entry
    // first, and the pick must still be the open idea.
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(
      path.join(runs, "backlog-judge-" + "f".repeat(64) + ".yaml"),
      `schema: backlog-judge/1\nranking:\n  - id: stale-entry\n    rank: 1\n    reason: old\n`,
      "utf8",
    );
    const newer = path.join(runs, "backlog-judge-" + "0".repeat(64) + ".yaml");
    writeFileSync(
      newer,
      `schema: backlog-judge/1\nranking:\n  - id: 2026-11-19-top-idea\n    rank: 1\n    reason: fresh\n`,
      "utf8",
    );
    seed({});
    // backdate the stale cache so mtime order = [newer, stale]
    const st = statSync(newer);
    utimesSync(
      path.join(runs, "backlog-judge-" + "f".repeat(64) + ".yaml"),
      new Date(st.mtimeMs - 60_000),
      new Date(st.mtimeMs - 60_000),
    );
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-top-idea",
    });
  });

  it("skips production when the panel ranking has no eligible idea", async () => {
    const opts = readyToFire();
    writeValidJudgeCache(undefined, false);
    expect(await runBacklogAuto(opts)).toBe(0);
    expect(judgeMock).not.toHaveBeenCalled();
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toContain("no eligible");
  });

  it("runs the judge first when no cache exists", async () => {
    seed({});
    judgeMock.mockImplementation(async () => {
      seedJudgeCache("2026-11-19-top-idea");
      return 0;
    });
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(judgeMock).toHaveBeenCalledTimes(1);
    expect(draftMock).toHaveBeenCalled();
  });

  it("keeps producing from the oldest open idea when no judge answers", async () => {
    // 2026-11-28: OpenAI ran out of credits, the weighted judge required
    // BOTH judges, and three nightly checks in a row did not fire while
    // MiniMax sat idle at 100%. The judge ranks; it must never gate.
    seed({ id: "2026-11-20-newer", topic: "较新的点子", status: "idea" });
    seed({ id: "2026-11-18-already-made", status: "drafted", project: "x" });
    seed({ status: "proposed" });
    judgeMock.mockImplementation(async () => {
      writeJudgeFailure({
        message:
          "openai click_1: OpenAI Decisions API 429: no credits | google click_1: 429",
        no_judge: true,
      });
      return 1;
    });
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(judgeMock).toHaveBeenCalledTimes(1);
    // The oldest OPEN idea — the judge's own candidate order.
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-top-idea",
    });
    expect(consoleOutput.join("\n")).toMatch(/unranked/);
    expect(vi.mocked(writeRun).mock.calls.at(-1)?.[1]).toMatchObject({
      error: expect.stringMatching(/pick: 2026-11-19-top-idea \(unranked/),
    });
  });

  it.each([
    {
      what: "the ranking was lost to a changing backlog, not to an outage",
      failure: { message: "backlog changed while judging — rerun the judge" },
      fingerprint: "current",
    },
    {
      what: "the outage record belongs to an earlier backlog",
      failure: {
        message: "openai click_1: 429 | google click_1: 429",
        no_judge: true,
      },
      fingerprint: "stale",
    },
  ])("still refuses when $what", async ({ failure, fingerprint }) => {
    seed({});
    judgeMock.mockImplementation(async () => {
      writeJudgeFailure(failure, fingerprint === "stale" ? "f" : undefined);
      return 1;
    });
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toMatch(
      /panel judge failed \(exit 1\) — no ranking to pick from/,
    );
  });

  it("produces from a ranking that one judge supplied alone", async () => {
    seed({});
    const store = loadBacklogStore(repoRoot);
    writeJudgeCache(
      repoRoot,
      makeJudgeCacheRecord({
        fingerprint: panelInputs(repoRoot, store).fingerprint,
        provider: "gemini",
        created: "2026-11-19T00:00:00.000Z",
        ranking: expectedJudgeIds(store).map((id, index) => ({
          id,
          rank: index + 1,
          reason: "r",
          eligible: true,
        })),
        degraded: [
          {
            judge: "openai",
            reason: "OPENAI_API_KEY not set",
          },
        ],
      }),
      PANEL_JUDGE_CACHE,
    );
    expect(
      await runBacklogAuto({
        cwd: repoRoot,
        fetchImpl: quotaOk(),
        runPublish: async () => 0,
      }),
    ).toBe(0);
    expect(judgeMock).not.toHaveBeenCalled();
    expect(draftMock.mock.calls[0]?.[0]).toMatchObject({
      id: "2026-11-19-top-idea",
    });
  });

  it("still skips when the judges answered and ranked nothing eligible", async () => {
    // A verdict is not an outage: the judge spoke, and it said no.
    seed({});
    judgeMock.mockImplementation(async () => {
      writeValidJudgeCache(undefined, false);
      return 0;
    });
    expect(
      await runBacklogAuto({
        cwd: repoRoot,
        fetchImpl: quotaOk(),
        runPublish: async () => 0,
      }),
    ).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(consoleOutput.join("\n")).toContain("no eligible");
  });

  it("publishes WeChat after the Chinese master and the other lanes after the English master", async () => {
    const publishCalls: string[] = [];
    const fire = (ytZhFails: boolean): Promise<number> => {
      const priorMakes = makeMock.mock.calls.length;
      const id = `2026-11-19-idea-${publishCalls.length}`;
      seed({ id, topic: `点子 ${publishCalls.length}`, status: "idea" });
      seedJudgeCache(id);
      return runBacklogAuto({
        cwd: repoRoot,
        fetchImpl: quotaOk(),
        runPublish: async (step) => {
          expect(makeMock).toHaveBeenCalledTimes(
            priorMakes + (step.kind === "wechat-zh" ? 1 : 2),
          );
          publishCalls.push(step.kind);
          return step.kind === "yt-zh" && ytZhFails ? 1 : 0;
        },
      });
    };

    let code = await fire(false);
    expect(code).toBe(0);
    expect(publishCalls).toEqual([
      "wechat-zh",
      "bili-zh",
      "yt-zh",
      "yt-en",
    ]);

    // One lane failing must not fail the run — the MP4s exist, uploads
    // are individually retryable by hand.
    consoleErrors = [];
    const firstRunCalls = publishCalls.length;
    code = await fire(true);
    expect(code).toBe(0);
    expect(publishCalls.slice(firstRunCalls)).toEqual([
      "wechat-zh",
      "bili-zh",
      "yt-zh",
      "yt-en",
    ]);
    expect(consoleErrors.join("\n")).toMatch(
      /publish-yt-zh failed .* non-fatal/,
    );
  });

  it("records the publish links into the store after a successful publish", async () => {
    // Links live on the entry (2026-12-06 operator mandate): after a lane
    // uploads, its public URL is read from the receipt it wrote and
    // stamped into backlog.yaml next to the publish receipt.
    seed({
      id: "2026-11-19-link-idea",
      topic: "链接点子",
      status: "idea",
      project: "链接点子",
    });
    seedJudgeCache("2026-11-19-link-idea");
    const zh = path.join(repoRoot, "projects", "链接点子");
    const en = path.join(zh, "l10n", "en-US");
    mkdirSync(path.join(zh, "bilibili"), { recursive: true });
    writeFileSync(path.join(zh, "bilibili", "bvid.txt"), "BV1ZhLink\n");
    mkdirSync(path.join(zh, "youtube"), { recursive: true });
    writeFileSync(
      path.join(zh, "youtube", "upload.json"),
      JSON.stringify({
        videoId: "ZhVid123",
        watchUrl: "https://youtu.be/ZhVid123",
        privacy: "private",
      }),
    );
    mkdirSync(path.join(en, "bilibili"), { recursive: true });
    writeFileSync(path.join(en, "bilibili", "bvid.txt"), "BV1EnLink\n");
    mkdirSync(path.join(zh, "douyin"), { recursive: true });
    writeFileSync(
      path.join(zh, "douyin", "share_url.txt"),
      "https://v.douyin.com/zh1\n",
    );
    mkdirSync(path.join(zh, "wechat"), { recursive: true });
    writeFileSync(
      path.join(zh, "wechat", "upload.json"),
      JSON.stringify({
        watchUrl: "https://weixin.qq.com/sph/WechatZhLink",
        title: "《财神与爱神》｜欧·亨利",
        description: "兰特里小姐只给理查德留了六到八分钟。",
        topics: ["欧亨利", "经典短篇"],
        width: 1920,
        height: 1080,
        duration_sec: 467,
        collection: "欧亨利短篇",
        visibleType: 1,
        publishedAt: "2026-12-10T23:23:53Z",
      }),
    );

    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
    });
    expect(code).toBe(0);
    const entry = loadBacklogStore(repoRoot).ideas.find(
      (e) => e.id === "2026-11-19-link-idea",
    );
    expect(entry?.links).toMatchObject({
      "bili-zh": "https://www.bilibili.com/video/BV1ZhLink",
      "yt-zh": "https://youtu.be/ZhVid123",
      // douyin-zh suspended 2027-01-01 — the lane no longer publishes or records.
      "wechat-zh": "https://weixin.qq.com/sph/WechatZhLink",
    });
    // The public lanes also stamp the publish receipts.
    expect(entry?.progress?.["publish-zh"]).toBeDefined();
    expect(entry?.links?.["bili-en"]).toBeUndefined();
    expect(entry?.progress?.["publish-en"]).toBeUndefined();
    expect(entry?.progress?.["publish-wechat-zh"]).toBeDefined();
    // The WeChat lane keeps WHAT it published next to the link.
    expect(entry?.publish?.["wechat-zh"]).toMatchObject({
      title: "《财神与爱神》｜欧·亨利",
      width: 1920,
      height: 1080,
      durationSec: 467,
      collection: "欧亨利短篇",
      visible: 1,
    });
    expect(entry?.publish?.["wechat-zh"]?.topics).toEqual([
      "欧亨利",
      "经典短篇",
    ]);
  });

  it("runs the shorts derivative + uploads to YouTube Shorts + writes the TikTok lane", async () => {
    const uploads: { slug: string; topic: string }[] = [];
    const seeded = seed({});
    seedJudgeCache(seeded.id);
    const enYoutube = path.join(
      repoRoot,
      "projects",
      seeded.topic,
      "l10n/en-US/youtube",
    );
    mkdirSync(enYoutube, { recursive: true });
    writeFileSync(
      path.join(enYoutube, "title.txt"),
      "Why ceasefire lines freeze",
    );
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
      uploadShorts: async (input) => {
        uploads.push(input);
        return 0;
      },
      shortsCredentials: {
        clientId: "c",
        clientSecret: "s",
        refreshToken: "r",
      },
    });
    expect(code).toBe(0);
    expect(uploads).toMatchObject([
      {
        slug: "为什么停火线能冻结几十年",
        topic: seeded.topic,
      },
      {
        slug: seeded.topic + "/l10n/en-US",
        topic: "Why ceasefire lines freeze",
      },
    ]);
    const tiktokPath = path.join(
      repoRoot,
      "projects",
      "为什么停火线能冻结几十年",
      "tiktok",
      "package.json",
    );
    expect(existsSync(tiktokPath)).toBe(true);
    const tiktok = JSON.parse(readFileSync(tiktokPath, "utf8")) as {
      platform: string;
      visibility: string;
    };
    expect(tiktok.platform).toBe("tiktok");
    expect(tiktok.visibility).toBe("public");
  });

  it("fails the run when the English Shorts export is missing", async () => {
    const entry = seed({});
    seedJudgeCache(entry.id);
    shortsMock
      .mockImplementationOnce(async ({ project }: { project: string }) => {
        mkdirSync(path.join(project, "youtube"), { recursive: true });
        writeFileSync(path.join(project, "youtube", "shorts.mp4"), "test");
        return 0;
      })
      .mockResolvedValueOnce(0);
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
      uploadShorts: async () => 0,
    });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toContain("shorts-en");
  });

  it("--no-shorts skips the derivative, the upload, and the TikTok lane", async () => {
    seed({});
    seedJudgeCache("2026-11-19-top");
    const uploadShorts = vi.fn(async () => 0);
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async () => 0,
      uploadShorts,
      noShorts: true,
    });
    expect(code).toBe(0);
    expect(uploadShorts).not.toHaveBeenCalled();
    expect(verticalMock).not.toHaveBeenCalled();
    const runsDir = path.join(
      repoRoot,
      "projects",
      "为什么停火线能冻结几十年",
      "tiktok",
    );
    expect(existsSync(runsDir)).toBe(false);
  });
});

describe("runBacklogAuto — scheduler flags", () => {
  it("delegates --install-scheduler to the auto LaunchAgent", async () => {
    const launchArgs: string[][] = [];
    const code = await runBacklogAuto({
      installScheduler: true,
      plistDir: path.join(repoRoot, "LaunchAgents"),
      videoPath: "/usr/local/bin/video",
      runLaunchctl: async (args) => {
        launchArgs.push(args);
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(launchArgs[0]?.[0]).toBe("load");
    const plist = readFileSync(
      path.join(
        repoRoot,
        "LaunchAgents",
        "com.aivideofactory.backlog-auto.plist",
      ),
      "utf8",
    );
    expect(plist).toContain("com.aivideofactory.backlog-auto");
    expect(plist).toContain("StartCalendarInterval");
    expect(plist).toContain("VIDEO_ASK");
  });
});

describe("minimaxIdleMinutes — self-poisoning guard", () => {
  it("the auto verb's own run records are NOT minimax work", () => {
    const runs = path.join(repoRoot, "runs");
    mkdirSync(runs, { recursive: true });
    const f = path.join(runs, "backlog-auto-2026-11-19T17:04:31Z-001.yaml");
    writeFileSync(
      f,
      "provider: minimax+glm\nstage: backlog-auto\nstatus: succeeded\n",
    );
    touch(f, NOW - 5 * 60 * 1000);
    expect(minimaxIdleMinutes(repoRoot, NOW)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("publishModel", () => {
  afterEach(() => {
    delete process.env["BACKLOG_PUBLISH_MODEL"];
  });

  it("defaults to minimax — the GLM lane content-filters and breaks bilibili tags", () => {
    expect(publishModel()).toBe("minimax");
  });

  it("honours an explicit BACKLOG_PUBLISH_MODEL=glm override", () => {
    process.env["BACKLOG_PUBLISH_MODEL"] = "glm";
    expect(publishModel()).toBe("glm");
  });
});

describe("shortsDescription", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "video-shorts-desc-"));
    mkdirSync(path.join(dir, "youtube"), { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps only the spoken section of the hook file, not the cover prompt", () => {
    writeFileSync(
      path.join(dir, "youtube", "shorts-hook.txt"),
      "古代中国武士、战车车夫 · 镜头采用连续三个中景\n\n口播钩子（0—5秒）：\n同样是英雄，为什么有人等待封神？\n",
      "utf8",
    );
    const out = shortsDescription(dir, "TOPIC");
    expect(out).toContain("同样是英雄，为什么有人等待封神？");
    expect(out).not.toContain("镜头采用连续三个中景");
    expect(out.endsWith("TOPIC")).toBe(true);
  });

  it("falls back to the film description when the hook has no spoken section", () => {
    writeFileSync(
      path.join(dir, "youtube", "shorts-hook.txt"),
      "cover prompt only, no spoken script\n",
      "utf8",
    );
    writeFileSync(
      path.join(dir, "youtube", "description.md"),
      "FILM DESCRIPTION\n",
      "utf8",
    );
    const out = shortsDescription(dir, "TOPIC");
    expect(out).toContain("FILM DESCRIPTION");
    expect(out).not.toContain("cover prompt only");
  });

  it("falls back to the topic when neither file exists", () => {
    expect(shortsDescription(dir, "TOPIC")).toBe("TOPIC");
  });
});

describe("pickTopOpenId — the judge just scored the last unjudged ideas", () => {
  it("picks the top eligible score instead of failing on the pre-scoring cache", async () => {
    // F1 regression: the store holds one scored entry and one unjudged
    // entry; the on-disk cache is keyed to the PRE-scoring inputs. The
    // judge stamps the unjudged entry, which empties the judgeable set —
    // the old code then re-validated the cache against those emptied
    // inputs and answered "cannot pick" instead of reading the scores.
    const store = {
      schema: "backlog/1" as const,
      ideas: [
        {
          id: "2026-12-01-a",
          topic: "已评分的真点子",
          status: "idea" as const,
          source: "manual" as const,
          created: "2026-12-01",
          judge: {
            score: 90,
            rank: 2,
            eligible: true,
            judged_at: "2026-12-05T00:00:00Z",
          },
        },
        {
          id: "2026-12-02-b",
          topic: "还没评分",
          status: "idea" as const,
          source: "manual" as const,
          created: "2026-12-02",
        },
      ],
    };
    saveBacklogStore(repoRoot, store as never);
    writeJudgeCache(
      repoRoot,
      makeJudgeCacheRecord({
        fingerprint: "b".repeat(64),
        created: "2026-12-06T00:00:00Z",
        provider: "test",
        ranking: [
          { id: "2026-12-01-a", rank: 2, eligible: true, reason: "" },
          { id: "2026-12-02-b", rank: 1, eligible: true, reason: "" },
        ],
      }),
      PANEL_JUDGE_CACHE,
    );
    // The judge stamps the unjudged entry and exits 0.
    judgeMock.mockImplementation(() => {
      const fresh = loadBacklogStore(repoRoot);
      const b = fresh.ideas.find(
        (candidate) => candidate.id === "2026-12-02-b",
      );
      b!.judge = {
        score: 95,
        rank: 1,
        eligible: true,
        judged_at: "2026-12-06T12:00:00Z",
      };
      saveBacklogStore(repoRoot, fresh);
      return 0;
    });

    const pick = await pickTopOpenId(repoRoot);

    expect(pick.id).toBe("2026-12-02-b");
    expect(pick.message).toContain("judge score 95/100");
  });
});

describe("runBacklogAuto — phases (2026-12-28: one language-render per window)", () => {
  /** The storyboard the reportRender footage check reads. */
  function seedProject(slug: string, opts: { en?: boolean } = {}): void {
    const root = path.join(repoRoot, "projects", slug);
    const targets =
      opts.en === true
        ? [path.join(root, "l10n", "en-US")]
        : [root, path.join(root, "l10n", "en-US")];
    for (const dir of targets) {
      mkdirSync(path.join(dir, "storyboard"), { recursive: true });
      writeFileSync(
        path.join(dir, "storyboard", "storyboard.yaml"),
        "scenes: []\n",
        "utf8",
      );
    }
  }

  it("an en edition owed its render runs the en-debt phase — no draft, reuse images, en lanes only", async () => {
    const entry = seed({
      id: "2026-12-25-owed",
      topic: "欠账的英文版",
      status: "drafted",
      progress: {
        "make-zh": "2026-12-25T00:00:00Z",
        "translate-en": "2026-12-25T00:01:00Z",
        "make-en.partial": '{"done":[],"at":"2026-12-25T00:02:00Z"}',
      },
    });
    seedProject("欠账的英文版", { en: true });

    const published: string[] = [];
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async ({ kind }: { kind: string }) => {
        published.push(kind);
        return 0;
      },
      uploadShorts: async () => 0,
    });

    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    expect(makeMock).toHaveBeenCalledTimes(1);
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({
      project: "欠账的英文版",
      lang: "en-US",
      reuseImages: true,
    });
    expect(published).toEqual(["yt-en", "douyin-en"]);
    expect(publishFailuresOf()).toEqual([]);
    const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
      error?: string;
    };
    expect(written?.error).toContain(`phase: en — ${entry.id}`);
    expect(existsSync(path.join(repoRoot, "runs", "backlog-auto.lock"))).toBe(
      false,
    );
  });

  it("a fresh film defers make-en when the quota gate dips below the bar mid-run", async () => {
    seed({ status: "idea", project: "为什么停火线能冻结几十年" });
    seedJudgeCache("2026-11-19-top-idea");
    seedProject("为什么停火线能冻结几十年");
    let quotaCall = 0;
    const draining = (async () => {
      quotaCall += 1;
      const remaining = quotaCall <= 2 ? 90 : 5;
      return new Response(
        JSON.stringify({
          model_remains: [
            {
              model_name: "general",
              current_interval_remaining_percent: remaining,
              current_weekly_remaining_percent: remaining,
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    // The real translate command stamps the store (the debt marker the
    // next window's en phase reads); the mock mirrors that contract.
    translateMock.mockImplementationOnce(async () => {
      recordProgress(repoRoot, "为什么停火线能冻结几十年", ["translate-en"]);
      return 0;
    });
    const published: string[] = [];
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: draining,
      runPublish: async ({ kind }: { kind: string }) => {
        published.push(kind);
        return 0;
      },
      uploadShorts: async () => 0,
    });

    expect(code).toBe(0);
    expect(draftMock).toHaveBeenCalledTimes(1);
    // The zh render ran; the en render did not start.
    expect(makeMock).toHaveBeenCalledTimes(1);
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({
      project: "为什么停火线能冻结几十年",
    });
    expect(makeMock.mock.calls[0]?.[0]).not.toHaveProperty("lang");
    expect(published).not.toContain("yt-en");
    const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
      error?: string;
    };
    expect(written?.error).toContain(
      "deferred — quota below the bar at make-en",
    );
    // The debt is now visible to the next window's phase selection.
    const store = loadBacklogStore(repoRoot);
    const owed = store.ideas.find((e) => e.id === "2026-11-19-top-idea");
    expect(owed?.progress?.["translate-en"]).toBeDefined();
    expect(owed?.progress?.["make-en"]).toBeUndefined();

    // The next window's phase selection sees the debt and finishes the
    // edition — draft stays untouched, the en make adopts the base
    // frames, and only the en lanes publish.
    const secondPublished: string[] = [];
    const second = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async ({ kind }: { kind: string }) => {
        secondPublished.push(kind);
        return 0;
      },
      uploadShorts: async () => 0,
    });
    expect(second).toBe(0);
    expect(draftMock).toHaveBeenCalledTimes(1);
    expect(makeMock).toHaveBeenCalledTimes(2);
    expect(makeMock.mock.calls[1]?.[0]).toMatchObject({
      lang: "en-US",
      reuseImages: true,
    });
    expect(secondPublished).toEqual(["yt-en", "douyin-en"]);
  });

  it("a drafted-but-unmade film resumes in the zh phase without re-drafting", async () => {
    seed({
      id: "2026-11-19-resume",
      topic: "停在半路的中文片",
      status: "drafted",
    });
    seedProject("停在半路的中文片");

    const published: string[] = [];
    const code = await runBacklogAuto({
      cwd: repoRoot,
      fetchImpl: quotaOk(),
      runPublish: async ({ kind }: { kind: string }) => {
        published.push(kind);
        return 0;
      },
      uploadShorts: async () => 0,
    });

    expect(code).toBe(0);
    expect(draftMock).not.toHaveBeenCalled();
    // zh render resumed; the en tail ran too — quotaOk holds every gate,
    // and one window carrying zh + en when it can is the adaptive case.
    expect(makeMock).toHaveBeenCalledTimes(2);
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({
      project: "停在半路的中文片",
    });
    expect(makeMock.mock.calls[0]?.[0]).not.toHaveProperty("lang");
    expect(makeMock.mock.calls[1]?.[0]).toMatchObject({
      lang: "en-US",
      reuseImages: true,
    });
    const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
      error?: string;
    };
    expect(written?.error).toContain("phase: zh-resume — 2026-11-19-resume");
    // The fresh-pick machinery never ran: no judge cache was seeded and
    // none was needed.
  });

  function publishFailuresOf(): string[] {
    const written = vi.mocked(writeRun).mock.calls.at(-1)?.[1] as {
      error?: string;
    };
    return (written?.error ?? "").includes("publish failed (non-fatal)")
      ? ["x"]
      : [];
  }
});
