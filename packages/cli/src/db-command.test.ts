import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  runDbExport,
  runDbImport,
  runDbRestore,
  runDbStats,
  runDbVerify,
} from "./db-command.js";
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
  seedBacklogFromYaml(repoRoot, BACKLOG_YAML);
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
    // The ideas are the database's: the import does not write them.
    expect(
      consoleOutput.some((line) =>
        line.includes("ideas: 1 (the database is their source)"),
      ),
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
    rmSync(path.join(repoRoot, "data"), { recursive: true, force: true });
    consoleErrors = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("video db restore");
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
    rmSync(path.join(repoRoot, "data"), { recursive: true, force: true });
    consoleErrors = [];
    expect(runDbStats({ cwd: repoRoot })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("no database at");
    expect(existsSync(path.join(repoRoot, "data"))).toBe(false);
  });
});

describe.skipIf(!sqliteAvailable())("video db export and restore", () => {
  it("writes one line per row, and the lines are the tables' rows", async () => {
    await runDbImport({ cwd: repoRoot });
    const out = path.join(repoRoot, "export.jsonl");
    expect(await runDbExport({ cwd: repoRoot, jsonl: true, out })).toBe(0);
    const lines = readFileSync(out, "utf8").split("\n").filter(Boolean);
    const db = openBacklogDb(repoRoot);
    try {
      const counts = tableCounts(db);
      expect(lines.length).toBe(
        Object.values(counts).reduce((sum, n) => sum + n, 0),
      );
      expect(lines[0]).toContain('"table":"ideas"');
    } finally {
      db.close();
    }
  });

  it("writes the rows to stdout when no file is named", async () => {
    await runDbImport({ cwd: repoRoot });
    const written: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    try {
      expect(await runDbExport({ cwd: repoRoot, jsonl: true })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(written.join("")).toContain('"table":"ideas"');
  });

  it("rebuilds the database from the export", async () => {
    await runDbImport({ cwd: repoRoot });
    const out = path.join(repoRoot, "export.jsonl");
    await runDbExport({ cwd: repoRoot, jsonl: true, out });
    const before = tableCounts(openBacklogDb(repoRoot));
    rmSync(path.join(repoRoot, "data", "factory.db"));
    rmSync(path.join(repoRoot, "data", "factory.db-wal"), { force: true });
    rmSync(path.join(repoRoot, "data", "factory.db-shm"), { force: true });

    expect(await runDbRestore({ cwd: repoRoot, file: out })).toBe(0);
    const after = tableCounts(openBacklogDb(repoRoot));
    expect(after).toEqual(before);
    consoleOutput = [];
    expect(runDbVerify({ cwd: repoRoot })).toBe(0);
    expect(consoleOutput.join("\n")).toContain("no drift");
  });

  it("rebuilds the database from a byte copy", async () => {
    await runDbImport({ cwd: repoRoot });
    const out = path.join(repoRoot, "backup.db");
    expect(await runDbExport({ cwd: repoRoot, sqlite: true, out })).toBe(0);
    const before = tableCounts(openBacklogDb(repoRoot));
    rmSync(path.join(repoRoot, "data", "factory.db"));

    expect(await runDbRestore({ cwd: repoRoot, file: out })).toBe(0);
    expect(tableCounts(openBacklogDb(repoRoot))).toEqual(before);
    const db = openBacklogDb(repoRoot);
    try {
      expect(
        db.prepare("PRAGMA integrity_check").get()?.["integrity_check"],
      ).toBe("ok");
    } finally {
      db.close();
    }
  });

  it("keeps the database it replaces beside the new one", async () => {
    await runDbImport({ cwd: repoRoot });
    const out = path.join(repoRoot, "export.jsonl");
    await runDbExport({ cwd: repoRoot, jsonl: true, out });
    expect(await runDbRestore({ cwd: repoRoot, file: out })).toBe(0);
    expect(existsSync(path.join(repoRoot, "data", "factory.db.bak"))).toBe(
      true,
    );
  });

  it("says so when the export is not there", async () => {
    consoleErrors = [];
    expect(
      await runDbRestore({ cwd: repoRoot, file: path.join(repoRoot, "nope") }),
    ).toBe(1);
    expect(consoleErrors.join("\n")).toContain("no such export");
  });
});

describe.skipIf(!sqliteAvailable())(
  "the export reaches the backup channel",
  () => {
    it("pushes the export to the assets namespace", async () => {
      await runDbImport({ cwd: repoRoot });
      vi.stubEnv("DATA_API_TOKEN", "test-token");
      vi.stubEnv("DATA_API_URL", "https://data.example.com/api/v1/");
      const puts: string[] = [];
      const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          puts.push(String(url));
          return new Response("{}", { status: 201 });
        }
        return new Response("not_found", { status: 404 });
      }) as typeof fetch;
      try {
        expect(
          await runDbExport({
            cwd: repoRoot,
            jsonl: true,
            out: path.join(repoRoot, "export.jsonl"),
            push: true,
            fetchImpl,
          }),
        ).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(puts).toHaveLength(1);
      expect(puts[0]).toContain("/api/v1/assets/db/factory-");
    });
  },
);

describe.skipIf(!sqliteAvailable())("the export and restore edges", () => {
  it("says so when there is no database to export", async () => {
    rmSync(path.join(repoRoot, "data"), { recursive: true, force: true });
    consoleErrors = [];
    expect(await runDbExport({ cwd: repoRoot, jsonl: true })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("video db restore");
  });

  it("pushes the byte copy when asked", async () => {
    await runDbImport({ cwd: repoRoot });
    vi.stubEnv("DATA_API_TOKEN", "test-token");
    vi.stubEnv("DATA_API_URL", "https://data.example.com/api/v1/");
    const puts: string[] = [];
    const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts.push(String(url));
        return new Response("{}", { status: 201 });
      }
      return new Response("not_found", { status: 404 });
    }) as typeof fetch;
    try {
      expect(
        await runDbExport({
          cwd: repoRoot,
          sqlite: true,
          out: path.join(repoRoot, "backup.db"),
          push: true,
          fetchImpl,
        }),
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(puts[0]).toContain("/api/v1/assets/db/factory-");
    expect(puts[0]).toContain(".db");
  });

  it("writes the export to disk before it pushes it", async () => {
    await runDbImport({ cwd: repoRoot });
    vi.stubEnv("DATA_API_TOKEN", "test-token");
    vi.stubEnv("DATA_API_URL", "https://data.example.com/api/v1/");
    const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response("{}", { status: 201 });
      return new Response("not_found", { status: 404 });
    }) as typeof fetch;
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    try {
      expect(
        await runDbExport({
          cwd: repoRoot,
          jsonl: true,
          push: true,
          fetchImpl,
        }),
      ).toBe(0);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
    const written = readdirSync(path.join(repoRoot, "data")).filter((name) =>
      name.endsWith(".jsonl"),
    );
    expect(written).toHaveLength(1);
  });

  it("says so when the export is not one", async () => {
    await runDbImport({ cwd: repoRoot });
    const file = path.join(repoRoot, "broken.jsonl");
    writeFileSync(file, '{"nope": 1}\n', "utf8");
    consoleErrors = [];
    expect(await runDbRestore({ cwd: repoRoot, file })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("not an export line");
  });
});

describe.skipIf(!sqliteAvailable())("judge rankings — the retells", () => {
  it("reads the panel's own run directory, not just the caches", async () => {
    const runDir = path.join(repoRoot, "runs", "backlog-judge", "run-1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      path.join(runDir, "ranking.json"),
      JSON.stringify({
        schema: "backlog-judge/2",
        created: "2026-12-14T00:00:00.000Z",
        fingerprint: "fp",
        editors: { a: {}, b: {} },
        ranking: [
          {
            id: "2026-12-11-demo-1",
            rank: 1,
            reason: "the best",
            panel: { retells: [{ slug: "yt:abc", title: "已发的片子" }] },
          },
        ],
      }),
    );
    await runDbImport({ cwd: repoRoot });
    const db = openBacklogDb(repoRoot);
    try {
      // The cache and the panel run are two rows: one per run. The
      // panel's carries the retells; the cache's does not.
      const row = db
        .prepare(
          "SELECT panel FROM judge_rankings WHERE idea_id = ? AND run_id = ?",
        )
        .get("2026-12-11-demo-1", "run-1");
      expect(JSON.parse(String(row?.panel)).retells).toEqual([
        { slug: "yt:abc", title: "已发的片子" },
      ]);
    } finally {
      db.close();
    }
  });
});
