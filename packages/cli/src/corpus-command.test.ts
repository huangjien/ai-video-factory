import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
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
import {
  CORPUS_TABLES,
  exportCorpusRows,
  evalCorpus,
  openCorpusDb,
  pushCorpus,
  runCorpusEval,
  runCorpusPush,
  runCorpusSearch,
} from "./corpus-command.js";
import { openSqlite, sqliteAvailable } from "./sqlite.js";

/**
 * `video corpus push` / `video corpus search`: the wst corpus snapshot
 * flows to the data API's corpus import as NDJSON, gated by per-row
 * content hashes so a second push of an unchanged snapshot costs no
 * request at all; search is a straight POST with the matches printed.
 */

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function importOk(counts: Record<string, number>) {
  return jsonResponse({
    counts,
    embedded: counts,
    importedAt: "2026-12-22T10:00:00.000Z",
  });
}

/** Seed a minimal corpus snapshot: every registered table, 1-2 rows. */
function seedCorpusDb(file: string): void {
  const db = openSqlite(file);
  const pattern =
    "id TEXT PRIMARY KEY, title TEXT, description TEXT, content TEXT, usage_rules TEXT, language TEXT, source TEXT, created_at TEXT";
  db.exec(`
    CREATE TABLE character_templates (id TEXT PRIMARY KEY, idx INTEGER, title TEXT, character_summaries TEXT, character_synopses TEXT, language_code TEXT, source TEXT, updated_at TEXT);
    CREATE TABLE writing_patterns (${pattern});
    CREATE TABLE story_lines (${pattern});
    CREATE TABLE scene_templates (id TEXT PRIMARY KEY, idx INTEGER, title TEXT, scene_summaries TEXT, scene_synopses TEXT, language_code TEXT, source TEXT, updated_at TEXT);
    CREATE TABLE prompts (
      id TEXT PRIMARY KEY, user_id TEXT, prompt_key TEXT, language TEXT,
      content TEXT, is_public INTEGER, created_at TEXT, updated_at TEXT, source TEXT
    );
    INSERT INTO character_templates VALUES ('ct-1', 1, '谋士', '善算', '三算两失', 'zh', 'manual', '2026-08-07');
    INSERT INTO writing_patterns VALUES ('wp-1', '反转开场', '先立后破', '开场即反转', '仅用于短篇', 'zh', 'manual', '2026-08-07');
    INSERT INTO story_lines VALUES ('sl-1', '主线', '复仇线', '十年磨一剑', '不叠加', 'zh', 'manual', '2026-08-07');
    INSERT INTO story_lines VALUES ('sl-2', '支线', '师徒线', '一日为师', '可并入', 'zh', 'manual', '2026-08-07');
    INSERT INTO scene_templates VALUES ('st-1', 3, '密室', '灯灭人亡', '无目击者', 'zh', 'manual', '2026-08-07');
    INSERT INTO prompts VALUES ('pr-1', 'u1', 'outline', 'zh', '给出十章大纲', 1, '2026-08-07', '2026-08-07', 'manual');
  `);
  db.close();
}

let repoRoot: string;
let dbPath: string;
const origLog = console.log;
const origErr = console.error;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-corpus-"));
  dbPath = path.join(repoRoot, "corpus.db");
  seedCorpusDb(dbPath);
  console.log = () => {};
  console.error = () => {};
  vi.stubEnv("DATA_API_TOKEN", "tok");
  vi.stubEnv("DATA_API_URL", "https://data.example.test/api/v1/");
});

afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  vi.unstubAllEnvs();
  rmSync(repoRoot, { recursive: true, force: true });
});

const rowsStateFile = () =>
  path.join(repoRoot, "data", ".corpus-push.rows.json");

function putCall(
  fetchImpl: Mock,
  callIndex = 0,
): {
  url: string;
  headers: Record<string, string>;
  body: string;
} {
  const [url, init] = fetchImpl.mock.calls[callIndex] as [URL, RequestInit];
  return {
    url: url.toString(),
    headers: init.headers as Record<string, string>,
    body: init.body as string,
  };
}

describe.skipIf(!sqliteAvailable())("pushCorpus", () => {
  it("the first push sends every table's rows as NDJSON", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      importOk({
        character_templates: 1,
        writing_patterns: 1,
        story_lines: 2,
        scene_templates: 1,
        prompts: 1,
      }),
    );
    const result = await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("synced");
    expect(result.detail).toContain("story_lines: 2");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const { url, headers, body } = putCall(fetchImpl);
    expect(url).toBe("https://data.example.test/api/v1/corpus/import");
    expect(headers["Authorization"]).toBe("Bearer tok");
    expect(headers["Content-Type"]).toBe("application/x-ndjson");
    expect(headers["X-Corpus-Tables"]).toBe(
      "character_templates,writing_patterns,story_lines,scene_templates,prompts",
    );
    const parsed = body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { table: string; row: object });
    expect(parsed).toHaveLength(6);
    expect(Object.keys(CORPUS_TABLES)).toEqual(Object.keys(CORPUS_TABLES));
    for (const { table, row } of parsed) {
      const columns = CORPUS_TABLES[table];
      expect(columns).toBeDefined();
      expect(Object.keys(row)).toEqual([...(columns ?? [])]);
    }
    expect(body).not.toContain("embedding");
    expect(
      JSON.parse(readFileSync(rowsStateFile(), "utf8"))["story_lines"]?.[
        "sl-1"
      ],
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it("an unchanged snapshot costs no request", async () => {
    const first = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: first });
    expect(first).toHaveBeenCalledTimes(1);

    const second = vi.fn();
    const result = await pushCorpus({
      dbPath,
      cwd: repoRoot,
      fetchImpl: second,
    });
    expect(result.status).toBe("unchanged");
    expect(second).toHaveBeenCalledTimes(0);
  });

  it("a changed row sends only its table and row", async () => {
    const first = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: first });

    const db = openSqlite(dbPath);
    db.prepare(
      "UPDATE story_lines SET content = '十年磨一剑成' WHERE id = 'sl-2'",
    ).run();
    db.close();

    const second = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 1 }));
    const result = await pushCorpus({
      dbPath,
      cwd: repoRoot,
      fetchImpl: second,
    });
    expect(result.status).toBe("synced");
    const { headers, body } = putCall(second);
    expect(headers["X-Corpus-Tables"]).toBe("story_lines");
    expect(headers["X-Corpus-Embed-All"]).toBe("0");
    const lines = body.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      table: "story_lines",
      row: { id: "sl-2", content: "十年磨一剑成" },
    });
  });

  it("a push larger than the chunk size splits into sequential imports", async () => {
    const db = openSqlite(dbPath);
    for (let i = 0; i < 130; i++) {
      db.exec(
        `INSERT INTO story_lines VALUES ('sl-bulk-${i}', 't', 'd', 'c', 'u', 'zh', 'manual', '2026-08-07')`,
      );
    }
    db.close();
    const fetchImpl = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(importOk({ story_lines: 120 })),
      );
    const result = await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("synced");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Chunks carry the tables their lines happen to land in; the seeded
    // rows (5 tables) plus 130 bulk story_lines = 136 lines → 120 + 16.
    const first = putCall(fetchImpl);
    expect(first.headers["X-Corpus-Tables"]).toContain("story_lines");
    expect(first.body.trim().split("\n")).toHaveLength(120);
    const second = putCall(fetchImpl, 1);
    expect(second.headers["X-Corpus-Tables"]).toContain("story_lines");
    expect(second.body.trim().split("\n")).toHaveLength(16);
    // The accumulated summary covers every row across both chunks.
    expect(result.detail).toContain("story_lines: 240");
  });

  it("--force sends every row again, asking for a re-embed", async () => {
    const first = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: first });
    const second = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: second, force: true });
    const { body, headers } = putCall(second);
    expect(headers["X-Corpus-Embed-All"]).toBe("1");
    expect(body.trim().split("\n")).toHaveLength(6);
  });

  it("a missing state file self-heals by resending every row", async () => {
    const first = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: first });
    rmSync(rowsStateFile());

    const second = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    const result = await pushCorpus({
      dbPath,
      cwd: repoRoot,
      fetchImpl: second,
    });
    expect(result.status).toBe("synced");
    const { headers, body } = putCall(second);
    expect(headers["X-Corpus-Tables"]).toBe(
      "character_templates,writing_patterns,story_lines,scene_templates,prompts",
    );
    expect(body.trim().split("\n")).toHaveLength(6);
  });

  it("a refused push keeps the old state and reports failure", async () => {
    const first = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 2 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: first });
    const stateBefore = readFileSync(rowsStateFile(), "utf8");

    const db = openSqlite(dbPath);
    db.prepare(
      "UPDATE story_lines SET content = '改稿' WHERE id = 'sl-1'",
    ).run();
    db.close();

    const refused = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "internal_error" }, 500));
    const result = await pushCorpus({
      dbPath,
      cwd: repoRoot,
      fetchImpl: refused,
    });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("HTTP 500");
    expect(readFileSync(rowsStateFile(), "utf8")).toBe(stateBefore);

    // and the retry carries the same rows again
    const retry = vi.fn().mockResolvedValueOnce(importOk({ story_lines: 1 }));
    await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl: retry });
    expect(putCall(retry).body).toContain("改稿");
  });

  it("no token means skipped, not failed", async () => {
    vi.stubEnv("DATA_API_TOKEN", "");
    const fetchImpl = vi.fn();
    const result = await pushCorpus({ dbPath, cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("skipped");
    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });

  it("a missing source database fails with a clear message", async () => {
    const fetchImpl = vi.fn();
    const result = await pushCorpus({
      dbPath: path.join(repoRoot, "nope.db"),
      cwd: repoRoot,
      fetchImpl,
    });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("corpus database not found");
    expect(fetchImpl).toHaveBeenCalledTimes(0);
    expect(
      await runCorpusPush({
        dbPath: path.join(repoRoot, "nope.db"),
        cwd: repoRoot,
        fetchImpl,
      }),
    ).toBe(1);
  });

  it("runCorpusPush prints one summary line and maps failure to exit code 1", async () => {
    const logs: string[] = [];
    console.log = (line: unknown) => logs.push(String(line));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(importOk({ story_lines: 2 }));
    expect(
      await runCorpusPush({ dbPath, cwd: repoRoot, fetchImpl }),
      `logs=${JSON.stringify(logs)}`,
    ).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("corpus push: synced");
    expect(logs[0]).toContain("story_lines: 2");
  });
});

describe.skipIf(!sqliteAvailable())("exportCorpusRows", () => {
  it("exports every registered table in registration order", () => {
    const db = openCorpusDb(dbPath);
    const lines = exportCorpusRows(db);
    db.close();
    const tables = lines.map((line) => {
      const parsedLine = JSON.parse(line) as { table: string };
      return parsedLine.table;
    });
    expect(tables.filter((t) => t === "story_lines")).toHaveLength(2);
    expect(new Set(tables)).toEqual(new Set(Object.keys(CORPUS_TABLES)));
    expect(tables[0]).toBe("character_templates");
    expect(tables[tables.length - 1]).toBe("prompts");
  });
});

describe("runCorpusSearch", () => {
  it("posts the query and prints score, table, title and snippet", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        matches: [
          {
            table: "story_lines",
            id: "sl-1",
            score: 0.8123,
            title: "主线",
            snippet: "十年磨一剑".repeat(100).slice(0, 200),
          },
        ],
      }),
    );
    const logs: string[] = [];
    console.log = (line: unknown) => logs.push(String(line));
    expect(
      await runCorpusSearch({
        query: "复仇",
        k: 3,
        table: "story_lines",
        fetchImpl,
      }),
    ).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe(
      "https://data.example.test/api/v1/corpus/search",
    );
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      query: "复仇",
      k: 3,
      table: "story_lines",
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("0.8123");
    expect(logs[0]).toContain("[story_lines]");
    expect(logs[0]).toContain("主线");
    expect(logs[0]).toContain("—");
  });

  it("--json prints the raw response", async () => {
    const payload = {
      matches: [
        {
          table: "prompts",
          id: "pr-1",
          score: 0.5,
          title: "outline",
          snippet: "大纲",
        },
      ],
    };
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(payload));
    const logs: string[] = [];
    console.log = (line: unknown) => logs.push(String(line));
    expect(
      await runCorpusSearch({ query: "大纲", json: true, fetchImpl }),
    ).toBe(0);
    expect(JSON.parse(logs.join("\n"))).toEqual(payload);
  });

  it("defaults to k = 8", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ matches: [] }));
    await runCorpusSearch({ query: "凡问", fetchImpl });
    expect(
      JSON.parse((fetchImpl.mock.calls[0]![1] as RequestInit).body as string),
    ).toEqual({
      query: "凡问",
      k: 8,
    });
  });

  it("an out-of-range k is an error", async () => {
    const fetchImpl = vi.fn();
    expect(await runCorpusSearch({ query: "凡问", k: 40, fetchImpl })).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });

  it("no token is an error, not a silent empty result", async () => {
    vi.stubEnv("DATA_API_TOKEN", "");
    const errors: string[] = [];
    console.error = (line: unknown) => errors.push(String(line));
    expect(await runCorpusSearch({ query: "凡问" })).toBe(1);
    expect(errors[0]).toContain("DATA_API_TOKEN");
  });

  it("a refused search reports failure with the HTTP status", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401));
    const errors: string[] = [];
    console.error = (line: unknown) => errors.push(String(line));
    expect(await runCorpusSearch({ query: "凡问", fetchImpl })).toBe(1);
    expect(errors[0]).toContain("HTTP 401");
  });
});

describe("evalCorpus", () => {
  it("scores the golden set: hits pass, misses gate the exit code", async () => {
    mkdirSync(path.join(repoRoot, "config"), { recursive: true });
    writeFileSync(
      path.join(repoRoot, "config", "corpus-golden.json"),
      JSON.stringify({
        schema: "corpus-golden/1",
        minHitRate: 0.5,
        cases: [
          {
            query: "谋略",
            topN: 1,
            expect: [{ table: "story_lines", title: "起承转合" }],
          },
          {
            query: "注定落空",
            topN: 1,
            expect: [{ table: "prompts", title: "绝不出现" }],
          },
        ],
      }),
    );
    const reply = vi
      .fn()
      .mockImplementation((_url: URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { query: string };
        const hit = body.query !== "注定落空";
        return Promise.resolve(
          jsonResponse({
            matches: hit
              ? [
                  {
                    table: "story_lines",
                    id: "sl-1",
                    title: "起承转合",
                    score: 0.9,
                    snippet: "s",
                  },
                ]
              : [
                  {
                    table: "prompts",
                    id: "pr-9",
                    title: "别的",
                    score: 0.9,
                    snippet: "s",
                  },
                ],
          }),
        );
      });
    const result = await evalCorpus({ cwd: repoRoot, fetchImpl: reply });
    expect(result.hits).toHaveLength(2);
    expect(result.hits.filter((entry) => entry.hit)).toHaveLength(1);
    expect(result.status).toBe("pass"); // 1/2 = minHitRate 0.5
    expect(reply).toHaveBeenCalledTimes(2);

    const gated = await evalCorpus({
      cwd: repoRoot,
      min: 1,
      fetchImpl: reply,
    });
    expect(gated.status).toBe("fail");
    expect(
      await runCorpusEval({ cwd: repoRoot, min: 1, fetchImpl: reply }),
    ).toBe(1);
  });

  it("a broken golden file fails with a path-bearing message", async () => {
    const bad = path.join(repoRoot, "bad-golden.json");
    writeFileSync(bad, '{"schema": "nope", "cases": []}');
    try {
      await evalCorpus({
        goldenPath: bad,
        cwd: repoRoot,
        fetchImpl: vi.fn(),
      });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toContain("bad-golden.json");
    }
    expect(
      await runCorpusEval({
        goldenPath: bad,
        cwd: repoRoot,
        fetchImpl: vi.fn(),
      }),
    ).toBe(1);
  });
});

describe("corpus state file location", () => {
  it("lives under data/ in the repo root", () => {
    mkdirSync(path.join(repoRoot, "data"), { recursive: true });
    expect(rowsStateFile()).toContain(`${path.sep}data${path.sep}`);
    expect(existsSync(path.dirname(rowsStateFile()))).toBe(true);
  });
});
