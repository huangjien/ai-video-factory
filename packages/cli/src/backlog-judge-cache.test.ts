import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  expectedJudgeIds,
  JUDGE_CACHE_FILENAME,
  JUDGE_CACHE_SCHEMA,
  JUDGE_PROMPT_VERSION,
  judgeCachePath,
  judgeFingerprint,
  judgeRoute,
  latestAnalyticsReport,
  makeJudgeCacheRecord,
  PANEL_JUDGE_CACHE,
  readJudgeCache,
  removeLegacyJudgeCaches,
  validCachedRanking,
  writeJudgeCache,
  type JudgeCacheRecord,
} from "./backlog-judge-cache.js";
import type { BacklogEntry, BacklogStore } from "./backlog-store.js";
import { sha256Hex } from "@video/shared";

let repoRoot: string;
beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-judge-cache-"));
});
afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

function entry(partial: Partial<BacklogEntry>): BacklogEntry {
  return {
    id: "2026-12-01-demo",
    topic: "为什么停火线能冻结几十年",
    status: "idea",
    source: "manual",
    created: "2026-12-01",
    ...partial,
  };
}

function store(entries: BacklogEntry[]): BacklogStore {
  return { schema: "backlog/1", ideas: entries };
}

const ROUTE = { primary: "gemini", fallback: "openai" };

function validRecord(fingerprint: string, ids: string[]): JudgeCacheRecord {
  return {
    schema: JUDGE_CACHE_SCHEMA,
    fingerprint,
    provider: "gemini",
    created: "2026-12-24T00:00:00Z",
    ranking: ids.map((id, i) => ({
      id,
      rank: i + 1,
      reason: `reason ${i}`,
    })),
  };
}

const FINGERPRINT = sha256Hex("fingerprint-of-this-run");
const IDS = ["a", "b", "c"];

describe("judgeCachePath", () => {
  it("puts the cache under runs/ with the default name", () => {
    expect(judgeCachePath("/repo")).toBe(
      path.join("/repo", "runs", JUDGE_CACHE_FILENAME),
    );
  });

  it("accepts the panel's own filename", () => {
    expect(judgeCachePath("/repo", PANEL_JUDGE_CACHE)).toBe(
      path.join("/repo", "runs", PANEL_JUDGE_CACHE),
    );
  });
});

describe("latestAnalyticsReport", () => {
  it("returns null when the analytics directory is missing", () => {
    expect(latestAnalyticsReport(repoRoot)).toBeNull();
  });

  it("returns null when no report file matches the dated pattern", () => {
    mkdirSync(path.join(repoRoot, "docs", "analytics"), { recursive: true });
    writeFileSync(
      path.join(repoRoot, "docs", "analytics", "notes.md"),
      "not a report",
      "utf8",
    );
    expect(latestAnalyticsReport(repoRoot)).toBeNull();
  });

  it("reads the newest dated report", () => {
    const dir = path.join(repoRoot, "docs", "analytics");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "2026-12-01-report.md"), "old", "utf8");
    writeFileSync(path.join(dir, "2026-12-24-report.md"), "new", "utf8");
    const report = latestAnalyticsReport(repoRoot);
    expect(report).toEqual({ date: "2026-12-24", content: "new" });
  });
});

describe("judgeFingerprint", () => {
  it("is deterministic for the same inputs", () => {
    const s = store([
      entry({ id: "a", topic: "t1" }),
      entry({ id: "b", topic: "t2", status: "proposed" }),
    ]);
    expect(judgeFingerprint(repoRoot, s, ROUTE)).toBe(
      judgeFingerprint(repoRoot, s, ROUTE),
    );
  });

  it("changes with the route", () => {
    const s = store([entry({})]);
    const a = judgeFingerprint(repoRoot, s, ROUTE);
    const b = judgeFingerprint(repoRoot, s, {
      primary: "openai",
      fallback: "gemini",
    });
    expect(a).not.toBe(b);
  });

  it("changes with a judgeable entry's topic, note and anchors", () => {
    const base = entry({});
    const variants = [
      entry({ topic: "另一个题目" }),
      entry({ note: "加了一条笔记" }),
      entry({ anchors: ["朝鲜战争"] }),
    ];
    const baseline = judgeFingerprint(repoRoot, store([base]), ROUTE);
    for (const v of variants) {
      expect(judgeFingerprint(repoRoot, store([v]), ROUTE)).not.toBe(baseline);
    }
  });

  it("is independent of entry order", () => {
    const a = store([entry({ id: "a" }), entry({ id: "b" })]);
    const b = store([entry({ id: "b" }), entry({ id: "a" })]);
    expect(judgeFingerprint(repoRoot, a, ROUTE)).toBe(
      judgeFingerprint(repoRoot, b, ROUTE),
    );
  });

  it("counts drafted ideas by topic and project, but only to 200 chars of note", () => {
    const drafted = store([
      entry({ id: "a", status: "drafted", project: "proj-1" }),
    ]);
    const renamed = store([
      entry({ id: "a", status: "drafted", project: "proj-2" }),
    ]);
    expect(judgeFingerprint(repoRoot, drafted, ROUTE)).not.toBe(
      judgeFingerprint(repoRoot, renamed, ROUTE),
    );

    const withLongNote = store([
      entry({ note: "x".repeat(200) + "A".repeat(100) }),
    ]);
    const withTruncatedNote = store([
      entry({ note: "x".repeat(200) + "B".repeat(100) }),
    ]);
    // Different beyond the 200-char cut → the judge never saw the
    // difference, so the fingerprint may not change either.
    expect(judgeFingerprint(repoRoot, withLongNote, ROUTE)).toBe(
      judgeFingerprint(repoRoot, withTruncatedNote, ROUTE),
    );
    // A drafted entry with no project differs from one with a project.
    const noProject = store([entry({ id: "a", status: "drafted" })]);
    expect(judgeFingerprint(repoRoot, drafted, ROUTE)).not.toBe(
      judgeFingerprint(repoRoot, noProject, ROUTE),
    );
  });
});

describe("validCachedRanking", () => {
  it("accepts a complete valid ranking and returns it in rank order", () => {
    const record = validRecord(FINGERPRINT, IDS);
    record.ranking = [
      { id: "b", rank: 2, reason: "second" },
      { id: "a", rank: 1, reason: "first" },
      { id: "c", rank: 3, reason: "third" },
    ];
    expect(validCachedRanking(record, FINGERPRINT, IDS)).toEqual([
      { id: "a", rank: 1, reason: "first" },
      { id: "b", rank: 2, reason: "second" },
      { id: "c", rank: 3, reason: "third" },
    ]);
  });

  it("rejects null records and schema mismatches", () => {
    expect(validCachedRanking(null, FINGERPRINT, IDS)).toBeNull();
    const record = validRecord(FINGERPRINT, IDS);
    record.schema = "backlog-judge/1";
    expect(validCachedRanking(record, FINGERPRINT, IDS)).toBeNull();
  });

  it("rejects a different or malformed fingerprint", () => {
    const record = validRecord(FINGERPRINT, IDS);
    expect(validCachedRanking(record, sha256Hex("other"), IDS)).toBeNull();
    record.fingerprint = "not-a-hash";
    expect(validCachedRanking(record, "not-a-hash", IDS)).toBeNull();
    record.fingerprint = sha256Hex("x").toUpperCase();
    expect(validCachedRanking(record, record.fingerprint, IDS)).toBeNull();
  });

  it("rejects a missing provider or an unparseable created stamp", () => {
    // The cache file is external input: the record may legitimately come
    // back with a required field absent or holding garbage.
    const noProvider: Partial<JudgeCacheRecord> = {
      ...validRecord(FINGERPRINT, IDS),
    };
    delete noProvider.provider;
    expect(
      validCachedRanking(noProvider as JudgeCacheRecord, FINGERPRINT, IDS),
    ).toBeNull();
    const badDate = validRecord(FINGERPRINT, IDS);
    badDate.created = "yesterday-ish";
    expect(validCachedRanking(badDate, FINGERPRINT, IDS)).toBeNull();
  });

  it("rejects a ranking whose length does not match the expected ids", () => {
    const record = validRecord(FINGERPRINT, ["a", "b"]);
    expect(validCachedRanking(record, FINGERPRINT, IDS)).toBeNull();
  });

  it("rejects duplicate ids, duplicate ranks, bad ranks and missing ids", () => {
    const dupId = validRecord(FINGERPRINT, IDS);
    dupId.ranking = [
      { id: "a", rank: 1, reason: "" },
      { id: "a", rank: 2, reason: "" },
      { id: "c", rank: 3, reason: "" },
    ];
    expect(validCachedRanking(dupId, FINGERPRINT, IDS)).toBeNull();

    const dupRank = validRecord(FINGERPRINT, IDS);
    dupRank.ranking = [
      { id: "a", rank: 1, reason: "" },
      { id: "b", rank: 1, reason: "" },
      { id: "c", rank: 2, reason: "" },
    ];
    expect(validCachedRanking(dupRank, FINGERPRINT, IDS)).toBeNull();

    const badRank = validRecord(FINGERPRINT, IDS);
    badRank.ranking = [
      { id: "a", rank: 0, reason: "" },
      { id: "b", rank: 2, reason: "" },
      { id: "c", rank: 3, reason: "" },
    ];
    expect(validCachedRanking(badRank, FINGERPRINT, IDS)).toBeNull();

    const nonInteger = validRecord(FINGERPRINT, IDS);
    nonInteger.ranking = [
      { id: "a", rank: 1.5, reason: "" },
      { id: "b", rank: 2, reason: "" },
      { id: "c", rank: 3, reason: "" },
    ];
    expect(validCachedRanking(nonInteger, FINGERPRINT, IDS)).toBeNull();

    const missingId = validRecord(FINGERPRINT, IDS);
    missingId.ranking = [
      { id: "a", rank: 1, reason: "" },
      { id: "b", rank: 2, reason: "" },
      { id: "d", rank: 3, reason: "" },
    ];
    expect(validCachedRanking(missingId, FINGERPRINT, IDS)).toBeNull();
  });

  it("rejects rows with malformed fields", () => {
    // Row missing its reason field.
    const noReason = validRecord(FINGERPRINT, IDS);
    noReason.ranking = [
      { id: "a", rank: 1, reason: "" },
      { id: "b", rank: 2, reason: "" },
      { id: "c", rank: 3, reason: "" },
    ];
    const mangled = JSON.parse(JSON.stringify(noReason)) as {
      ranking: { id: string; rank: number; reason?: string }[];
    };
    delete mangled.ranking[0]?.reason;
    expect(
      validCachedRanking(
        mangled as unknown as JudgeCacheRecord,
        FINGERPRINT,
        IDS,
      ),
    ).toBeNull();

    // Ranking not an array at all.
    const notArray = JSON.parse(
      JSON.stringify(validRecord(FINGERPRINT, IDS)),
    ) as { ranking: unknown };
    notArray.ranking = "a,b,c";
    expect(
      validCachedRanking(
        notArray as unknown as JudgeCacheRecord,
        FINGERPRINT,
        IDS,
      ),
    ).toBeNull();
  });

  it("rejects duplicate expected ids — the caller's own bug, not a cache hit", () => {
    const record = validRecord(FINGERPRINT, IDS);
    expect(validCachedRanking(record, FINGERPRINT, ["a", "a", "b"])).toBeNull();
  });
});

describe("readJudgeCache / writeJudgeCache", () => {
  it("returns null when no cache file exists", () => {
    expect(readJudgeCache(repoRoot)).toBeNull();
  });

  it("round-trips a record through YAML", () => {
    const record = validRecord(FINGERPRINT, IDS);
    writeJudgeCache(repoRoot, record);
    expect(readJudgeCache(repoRoot)).toEqual(record);
    expect(readJudgeCache(repoRoot, JUDGE_CACHE_FILENAME)).toEqual(record);
  });

  it("returns null for corrupt YAML instead of throwing", () => {
    mkdirSync(path.join(repoRoot, "runs"), { recursive: true });
    writeFileSync(judgeCachePath(repoRoot), "schema: [unclosed", "utf8");
    expect(readJudgeCache(repoRoot)).toBeNull();
  });

  it("returns null when the cache file is empty (parses to null)", () => {
    mkdirSync(path.join(repoRoot, "runs"), { recursive: true });
    writeFileSync(judgeCachePath(repoRoot), "", "utf8");
    expect(readJudgeCache(repoRoot)).toBeNull();
  });

  it("writes atomically — no .tmp litter beside the cache", () => {
    const record = validRecord(FINGERPRINT, IDS);
    writeJudgeCache(repoRoot, record);
    const runsDir = path.join(repoRoot, "runs");
    expect(
      readdirSync(runsDir).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
    // And a second write replaces the first in place.
    const updated = validRecord(sha256Hex("new-run"), ["z"]);
    writeJudgeCache(repoRoot, updated);
    expect(readJudgeCache(repoRoot)).toEqual(updated);
  });

  it("reads and writes the panel cache under its own filename", () => {
    const record = validRecord(FINGERPRINT, ["a"]);
    record.ranking = [
      {
        id: "a",
        rank: 1,
        reason: "r",
        panel: {
          panel: { gemini: 1 },
          stable: true,
          status: "verify",
          retells: [{ slug: "s", title: "t", by: ["gemini"], why: "w" }],
        },
      },
    ];
    writeJudgeCache(repoRoot, record, PANEL_JUDGE_CACHE);
    expect(existsSync(judgeCachePath(repoRoot, PANEL_JUDGE_CACHE))).toBe(true);
    expect(readJudgeCache(repoRoot, PANEL_JUDGE_CACHE)).toEqual(record);
    expect(readJudgeCache(repoRoot)).toBeNull();
  });
});

describe("removeLegacyJudgeCaches", () => {
  it("deletes hash-named caches (including failed ones) and keeps current files", () => {
    const runsDir = path.join(repoRoot, "runs");
    mkdirSync(runsDir, { recursive: true });
    const hash = sha256Hex("legacy").slice(0, 64);
    const legacy = path.join(runsDir, `backlog-judge-${hash}.yaml`);
    const legacyFailed = path.join(
      runsDir,
      `backlog-judge-${hash}-failed.yaml`,
    );
    const current = path.join(runsDir, JUDGE_CACHE_FILENAME);
    const other = path.join(runsDir, "run-1.yaml");
    for (const file of [legacy, legacyFailed, current, other]) {
      writeFileSync(file, "x", "utf8");
    }
    removeLegacyJudgeCaches(repoRoot);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(legacyFailed)).toBe(false);
    expect(existsSync(current)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("does nothing when the runs directory is missing", () => {
    expect(() => removeLegacyJudgeCaches(repoRoot)).not.toThrow();
  });
});

describe("judgeRoute", () => {
  const config = { review: { primary: "gemini", fallback: "openai" } };

  it("uses the configured pair when no preference is given", () => {
    expect(judgeRoute(config)).toEqual({
      primary: "gemini",
      fallback: "openai",
    });
  });

  it("keeps the fallback when the preference is the configured primary", () => {
    expect(judgeRoute(config, "gemini")).toEqual({
      primary: "gemini",
      fallback: "openai",
    });
  });

  it("swaps the pair when the preference is the configured fallback", () => {
    expect(judgeRoute(config, "openai")).toEqual({
      primary: "openai",
      fallback: "gemini",
    });
  });

  it("drops the fallback when the preference is an unrelated judge", () => {
    const route = judgeRoute(config, "kimi");
    expect(route.primary).toBe("kimi");
    expect("fallback" in route).toBe(false);
  });
});

describe("makeJudgeCacheRecord", () => {
  it("stamps the schema and passes through the fields", () => {
    const record = makeJudgeCacheRecord({
      fingerprint: FINGERPRINT,
      provider: "gemini",
      created: "2026-12-24T00:00:00Z",
      ranking: [{ id: "a", rank: 1, reason: "r" }],
      degraded: [{ judge: "openai", reason: "no key" }],
    });
    expect(record.schema).toBe(JUDGE_CACHE_SCHEMA);
    expect(record.fingerprint).toBe(FINGERPRINT);
    expect(record.ranking).toEqual([{ id: "a", rank: 1, reason: "r" }]);
    expect(record.degraded).toEqual([{ judge: "openai", reason: "no key" }]);
    expect(record.failure).toBeUndefined();
  });

  it("omits ranking, failure and degraded when not supplied", () => {
    const record = makeJudgeCacheRecord({
      fingerprint: FINGERPRINT,
      provider: "openai",
      created: "2026-12-24T00:00:00Z",
      failure: { message: "both editors down", no_judge: true },
    });
    expect("ranking" in record).toBe(false);
    expect("degraded" in record).toBe(false);
    expect(record.failure).toEqual({
      message: "both editors down",
      no_judge: true,
    });
  });
});

describe("expectedJudgeIds", () => {
  it("lists only open entries that carry no judge score", () => {
    const s = store([
      entry({ id: "idea-1", status: "idea" }),
      entry({ id: "prop-1", status: "proposed" }),
      entry({
        id: "scored",
        status: "idea",
        judge: { score: 10, rank: 1, eligible: true, judged_at: "2026-12-01" },
      }),
      entry({ id: "drafted-1", status: "drafted" }),
      entry({ id: "dropped-1", status: "dropped" }),
    ]);
    expect(expectedJudgeIds(s)).toEqual(["idea-1", "prop-1"]);
  });
});
