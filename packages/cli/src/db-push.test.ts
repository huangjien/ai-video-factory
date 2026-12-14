import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDbImport, runDbPush } from "./db-command.js";
import { sqliteAvailable } from "./sqlite.js";
import { openBacklogDb } from "./backlog-db.js";

/**
 * `video db push` against a real repo tree and a stubbed data API: the
 * manifest decides the shape, the import replaces the mirror, and every
 * refusal leaves the local database untouched.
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
      yt-zh:
        title: The Ceasefire Line
        publishedAt: "2026-12-11T13:00:00.000Z"
`;

/** The manifest the data-api worker answers with (columns mirror the
 *  source schema, per the website's services/data-api/factory.mjs). */
const MANIFEST = {
  schema: "factory/1",
  schemaVersion: 3,
  tables: {
    ideas: {
      source: "ideas",
      table: "factory_ideas",
      columns: [
        "id",
        "ordinal",
        "topic",
        "status",
        "project",
        "source",
        "created",
        "judge_score",
        "judge_rank",
        "judge_eligible",
        "judged_at",
        "payload",
      ],
      key: ["id"],
    },
    links: {
      source: "links",
      table: "factory_links",
      columns: ["idea_id", "lane", "url", "platform", "video_id"],
      key: ["idea_id", "lane"],
    },
  },
};

/** One NDJSON line of the import body. */
interface MirrorLine {
  table: string;
  row: Record<string, unknown>;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let repoRoot: string;
let consoleOutput: string[];
let consoleErrors: string[];
const origLog = console.log;
const origErr = console.error;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-db-push-"));
  consoleOutput = [];
  consoleErrors = [];
  console.log = (...a: unknown[]) => consoleOutput.push(a.join(" "));
  console.error = (...a: unknown[]) => consoleErrors.push(a.join(" "));
  seedBacklogFromYaml(repoRoot, BACKLOG_YAML);
  vi.stubEnv("DATA_API_TOKEN", "tok");
  vi.stubEnv("DATA_API_URL", "https://data.example.test/api/v1/");
});

afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  vi.unstubAllEnvs();
  rmSync(repoRoot, { recursive: true, force: true });
});

describe.skipIf(!sqliteAvailable())("video db push", () => {
  it("reads the manifest and PUTs exactly its tables and columns", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(
        jsonResponse({
          schemaVersion: 3,
          counts: { ideas: 1, links: 1 },
          importedAt: "2026-12-14T10:00:00.000Z",
        }),
      );
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(0);

    // The stubbed fetch was called with (URL, RequestInit) pairs.
    const [getUrl, getInit] = fetchImpl.mock.calls[0] as [URL, RequestInit];
    expect(getUrl.toString()).toBe(
      "https://data.example.test/api/v1/factory/schema",
    );
    const getHeaders = getInit.headers as Record<string, string>;
    expect(getHeaders.Authorization).toBe("Bearer tok");

    const [putUrl, putInit] = fetchImpl.mock.calls[1] as [URL, RequestInit];
    expect(putUrl.toString()).toBe(
      "https://data.example.test/api/v1/factory/import",
    );
    const headers = putInit.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/x-ndjson");
    expect(headers["X-Factory-Tables"]).toBe("ideas,links");
    expect(headers["X-Factory-Schema-Version"]).toBe("3");
    const body = putInit.body as string;
    const rows = body
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as MirrorLine);
    expect(rows.map((r) => r.table)).toEqual(["ideas", "links"]);
    expect(Object.keys(rows[0]!.row).sort()).toEqual(
      [...MANIFEST.tables.ideas!.columns].sort(),
    );
    expect(rows[0]!.row["topic"]).toBe("为什么停火线能冻结几十年");
    expect(rows[1]!.row["platform"]).toBe("youtube");
    expect(consoleOutput.join("\n")).toContain("ideas: 1 row(s)");
    expect(consoleOutput.join("\n")).toContain("mirror imported at");
  });

  it("orders rows by the manifest key so the same database yields the same body", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    seedBacklogFromYaml(
      repoRoot,
      `${BACKLOG_YAML}
  - id: 2026-12-12-demo-2
    topic: 第二支
    status: idea
    source: manual
    created: "2026-12-12"
`,
    );
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(
        jsonResponse({
          schemaVersion: 3,
          counts: { ideas: 2, links: 1 },
          importedAt: "2026-12-14T10:00:00.000Z",
        }),
      );
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(0);
    const body = (fetchImpl.mock.calls[1]![1] as RequestInit).body as string;
    const ideas = body
      .split("\n")
      .filter((line) => line.includes('"table":"ideas"'))
      .map((line) => JSON.parse(line) as MirrorLine);
    expect(ideas.map((r) => r.row.id)).toEqual([
      "2026-12-11-demo-1",
      "2026-12-12-demo-2",
    ]);
  });

  it("fails without a token and pushes nothing", async () => {
    vi.stubEnv("DATA_API_TOKEN", "");
    const fetchImpl = vi.fn();
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(consoleErrors.join("\n")).toContain("DATA_API_TOKEN not set");
  });

  it("fails when the mirror speaks another schema", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ ...MANIFEST, schema: "factory/2" }),
      );
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(consoleErrors.join("\n")).toContain("factory/2");
  });

  it("fails when the database is newer than the mirror", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const db = openBacklogDb(repoRoot);
    try {
      db.prepare("UPDATE schema_version SET version = 4").run();
    } finally {
      db.close();
    }
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(MANIFEST));
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(consoleErrors.join("\n")).toContain("the mirror implements 3");
  });

  it("fails when the import is refused and leaves the database alone", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(
        jsonResponse({ error: "unsupported_schema_version" }, 409),
      );
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("HTTP 409");
    // The refusal changed nothing locally.
    const db = openBacklogDb(repoRoot);
    try {
      const row = db.prepare("SELECT count(*) AS n FROM ideas").get() as {
        n: number;
      };
      expect(row.n).toBe(1);
    } finally {
      db.close();
    }
  });

  it("fails cleanly when the worker is unreachable", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi.fn().mockRejectedValue(new Error("binding down"));
    expect(await runDbPush({ cwd: repoRoot, fetchImpl })).toBe(1);
    expect(consoleErrors.join("\n")).toContain("binding down");
  });
});
