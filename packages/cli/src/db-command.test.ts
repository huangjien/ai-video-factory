import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDbImport, runDbStats, runDbVerify } from "./db-command.js";
import { sqliteAvailable } from "./sqlite.js";
import { openBacklogDb, tableCounts } from "./backlog-db.js";

/**
 * `video db` against a real repo tree: the import must land what is on
 * disk, a second import must write nothing new, and `verify` must say
 * so when the YAML moves away from the database.
 */

const BACKLOG_YAML = `schema: backlog/1
ideas:
  - id: 2026-12-11-demo-1
    topic: 为什么停火线能冻结几十年
    status: drafted
    source: manual
    created: "2026-12-11"
    project: demo-1
    judge:
      score: 88
      rank: 2
      eligible: true
      judged_at: "2026-12-11T08:00:00.000Z"
    progress:
      make-zh: "2026-12-11T09:00:00.000Z"
    links:
      yt-en: https://youtu.be/abc
    publish:
      wechat-zh:
        title: 停火线
        publishedAt: "2026-12-11T12:00:00.000Z"
      yt-zh:
        title: The Ceasefire Line
        publishedAt: "2026-12-11T13:00:00.000Z"
`;

const SNAPSHOT = {
  schema: "channel-analytics/1",
  generatedAt: "2026-12-11T00:00:00.000Z",
  notes: [],
  rows: [
    {
      platform: "youtube",
      id: "vid-1",
      title: "为什么停火线能冻结几十年",
      durationSec: 240,
      publishedAt: "2026-12-01",
      views: 100,
      likes: 8,
      comments: 2,
    },
  ],
};

const LESSONS_YAML = `schema: learn-lessons/1
lessons:
  - id: image-prompt:keep the lower third clear
    scope: image-prompt
    statement: keep the lower third clear
    seenCount: 2
    projects: [demo-1]
    firstSeenAt: "2026-12-10T00:00:00.000Z"
    lastSeenAt: "2026-12-11T00:00:00.000Z"
    highConfidence: false
`;

const RUN_RECORD_YAML = `run_id: make-zh-2026-12-11T09-00-00.000Z-001
stage: make-zh
status: succeeded
actor: tool
tool: video-make
input_commit: abc123
input_files: []
output_files: []
created_at: "2026-12-11T09:00:00.000Z"
duration_ms: 1200
estimated_cost_usd: 0.25
`;

const JUDGE_CACHE_YAML = `schema: backlog-judge/2
fingerprint: fffffeeeeggg
provider: gemini+openai
created: "2026-12-11T08:00:00.000Z"
ranking:
  - id: 2026-12-11-demo-1
    rank: 1
    reason: the strongest idea in the pool
    eligible: true
`;

let repoRoot: string;
let consoleOutput: string[];
let consoleErrors: string[];
const origLog = console.log;
const origErr = console.error;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-db-cmd-"));
  consoleOutput = [];
  consoleErrors = [];
  console.log = (...a: unknown[]) => consoleOutput.push(a.join(" "));
  console.error = (...a: unknown[]) => consoleErrors.push(a.join(" "));
  writeFileSync(path.join(repoRoot, "backlog.yaml"), BACKLOG_YAML, "utf8");
  mkdirSync(path.join(repoRoot, "docs", "analytics"), { recursive: true });
  writeFileSync(
    path.join(repoRoot, "docs", "analytics", "2026-12-11-data.json"),
    JSON.stringify(SNAPSHOT),
    "utf8",
  );
  mkdirSync(path.join(repoRoot, "learnings"), { recursive: true });
  writeFileSync(
    path.join(repoRoot, "learnings", "lessons.yaml"),
    LESSONS_YAML,
    "utf8",
  );
  mkdirSync(path.join(repoRoot, "runs"), { recursive: true });
  writeFileSync(
    path.join(repoRoot, "runs", "make-zh-2026-12-11T09-00-00.000Z-001.yaml"),
    RUN_RECORD_YAML,
    "utf8",
  );
  // Not a run record — the launchd tick logs are raw text, and the
  // import must skip them instead of failing.
  writeFileSync(
    path.join(repoRoot, "runs", "backlog-auto-2026-12-11.yaml"),
    "launchd transcript, not a record\n",
    "utf8",
  );
  writeFileSync(
    path.join(repoRoot, "runs", "backlog-judge-panel.yaml"),
    JUDGE_CACHE_YAML,
    "utf8",
  );
});

afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  rmSync(repoRoot, { recursive: true, force: true });
});

describe.skipIf(!sqliteAvailable())("video db import", () => {
  it("lands the backlog, the analytics and the lessons", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const db = openBacklogDb(repoRoot);
    try {
      const counts = tableCounts(db);
      expect(counts["ideas"]).toBe(1);
      expect(counts["idea_events"]).toBe(1);
      expect(counts["publish_receipts"]).toBe(2);
      expect(counts["links"]).toBe(1);
      expect(counts["videos"]).toBe(1);
      expect(counts["video_metrics"]).toBe(1);
      expect(counts["lessons"]).toBe(1);
      expect(counts["run_steps"]).toBe(1);
      expect(counts["judge_rankings"]).toBe(1);
    } finally {
      db.close();
    }
  });

  it("writes nothing the second time", async () => {
    await runDbImport({ cwd: repoRoot });
    consoleOutput = [];
    await runDbImport({ cwd: repoRoot });
    expect(
      consoleOutput.some((line) => line.includes("1 written, 0 unchanged")),
    ).toBe(false);
    expect(
      consoleOutput.some((line) => line.includes("0 written, 1 unchanged")),
    ).toBe(true);
  });

  it("takes the rows of a source that is gone", async () => {
    await runDbImport({ cwd: repoRoot });
    rmSync(path.join(repoRoot, "docs", "analytics", "2026-12-11-data.json"));
    await runDbImport({ cwd: repoRoot });
    const db = openBacklogDb(repoRoot);
    try {
      const counts = tableCounts(db);
      expect(counts["video_metrics"]).toBe(0);
      expect(counts["videos"]).toBe(0);
    } finally {
      db.close();
    }
  });

  it("takes the run record whose file is gone", async () => {
    await runDbImport({ cwd: repoRoot });
    rmSync(
      path.join(repoRoot, "runs", "make-zh-2026-12-11T09-00-00.000Z-001.yaml"),
    );
    await runDbImport({ cwd: repoRoot });
    const db = openBacklogDb(repoRoot);
    try {
      expect(tableCounts(db)["run_steps"]).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!sqliteAvailable())("video db verify", () => {
  it("reports no drift right after an import", async () => {
    await runDbImport({ cwd: repoRoot });
    consoleOutput = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(0);
    expect(consoleOutput.join("\n")).toContain("no drift");
  });

  it("reports the drift when the YAML moves on", async () => {
    await runDbImport({ cwd: repoRoot });
    writeFileSync(
      path.join(repoRoot, "backlog.yaml"),
      BACKLOG_YAML.replace("status: drafted", "status: dropped"),
      "utf8",
    );
    consoleOutput = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(1);
    expect(consoleOutput.join("\n")).toContain("differs: 2026-12-11-demo-1");
  });

  it("refuses to run without a database", () => {
    consoleErrors = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("video db import");
  });

  it("reports the drift when a table the sources own is empty", async () => {
    await runDbImport({ cwd: repoRoot });
    // The observations are gone from the database but still on disk:
    // the tables the sources own are compared, not just the ideas.
    const db = openBacklogDb(repoRoot);
    try {
      db.exec("DELETE FROM video_metrics");
    } finally {
      db.close();
    }
    consoleOutput = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(1);
    expect(consoleOutput.join("\n")).toContain("video_metrics");
  });

  it("reports the drift when a table holds rows the sources do not", async () => {
    await runDbImport({ cwd: repoRoot });
    rmSync(path.join(repoRoot, "docs", "analytics", "2026-12-11-data.json"));
    consoleOutput = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(1);
    expect(consoleOutput.join("\n")).toContain("only in db");
  });
});

describe.skipIf(!sqliteAvailable())("video db stats", () => {
  it("answers the questions the YAML could not", async () => {
    await runDbImport({ cwd: repoRoot });
    consoleOutput = [];
    expect(runDbStats({ cwd: repoRoot })).toBe(0);
    const out = consoleOutput.join("\n");
    expect(out).toContain("drafted: 1");
    expect(out).toContain("youtube /");
    expect(out).toContain("88  2026-12-11-demo-1");
    expect(out).toContain("published on more than one lane");
  });

  it("reports nothing for a repo without a database", () => {
    consoleErrors = [];
    expect(runDbStats({ cwd: repoRoot })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("no database at");
    expect(existsSync(path.join(repoRoot, "data"))).toBe(false);
  });
});
