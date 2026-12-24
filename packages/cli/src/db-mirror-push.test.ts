import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDbImport } from "./db-command.js";
import { pushMirror, syncStoreToCloudflareQuietly } from "./db-mirror-push.js";
import { openBacklogDb } from "./backlog-db.js";
import { sqliteAvailable } from "./sqlite.js";

/**
 * The D1 mirror push behind `video db push` and the pipeline's quiet
 * hook: the manifest gates the shape, the content hash skips an
 * already-mirrored database, and a failed import keeps the old hash so
 * the next hook retries the same rows.
 */

const BACKLOG_YAML = `schema: backlog/1
ideas:
  - id: 2026-12-16-demo-1
    topic: 板桥三娘子
    status: idea
    source: manual
    created: "2026-12-16"
    project: demo-1
    links:
      yt-zh: https://youtu.be/def
`;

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function importOk() {
  return jsonResponse({
    schemaVersion: 3,
    counts: { ideas: 1, links: 1 },
    importedAt: "2026-12-16T10:00:00.000Z",
  });
}

let repoRoot: string;
const origLog = console.log;
const origErr = console.error;

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-mirror-push-"));
  console.log = () => {};
  console.error = () => {};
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

const stateFile = () => path.join(repoRoot, "data", ".mirror-push.sha256");
const rowsStateFile = () =>
  path.join(repoRoot, "data", ".mirror-push.rows.json");

describe.skipIf(!sqliteAvailable())("pushMirror", () => {
  it("pushes the rows, then records the content hash", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    const result = await pushMirror({ cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("synced");
    expect(result.detail).toContain("ideas: 1 row(s)");
    expect(result.detail).toContain("mirror imported at");
    expect(existsSync(stateFile())).toBe(true);
    expect(readFileSync(stateFile(), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [putUrl, putInit] = fetchImpl.mock.calls[1] as [URL, RequestInit];
    expect(putUrl.toString()).toBe(
      "https://data.example.test/api/v1/factory/import",
    );
    expect(
      (putInit.headers as Record<string, string>)["X-Factory-Tables"],
    ).toBe("ideas,links");
  });

  it("skips the import when the database is already mirrored", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    expect(await pushMirror({ cwd: repoRoot, fetchImpl: first })).toBeTruthy();
    expect(first).toHaveBeenCalledTimes(2);

    const second = vi.fn().mockResolvedValueOnce(jsonResponse(MANIFEST));
    const result = await pushMirror({ cwd: repoRoot, fetchImpl: second });
    expect(result.status).toBe("unchanged");
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("pushes again after the database changed", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: first });
    seedBacklogFromYaml(
      repoRoot,
      `${BACKLOG_YAML}
  - id: 2026-12-17-demo-2
    topic: 夜星子
    status: idea
    source: manual
    created: "2026-12-17"
`,
    );
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const second = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    const result = await pushMirror({ cwd: repoRoot, fetchImpl: second });
    expect(result.status).toBe("synced");
    expect(second).toHaveBeenCalledTimes(2);
    const body = (second.mock.calls[1]![1] as RequestInit).body as string;
    expect(body).toContain("2026-12-17-demo-2");
  });

  it("a merge push sends only the changed rows and updates the row state", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: first });
    const firstRowState = readFileSync(rowsStateFile(), "utf8");

    // The same idea, one field changed: the diff carries that row alone.
    seedBacklogFromYaml(
      repoRoot,
      BACKLOG_YAML.replace("status: idea", "status: drafted"),
    );
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const second = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    const result = await pushMirror({ cwd: repoRoot, fetchImpl: second });
    expect(result.status).toBe("synced");
    const [putUrl, putInit] = second.mock.calls[1] as [URL, RequestInit];
    expect(putUrl.toString()).toBe(
      "https://data.example.test/api/v1/factory/import",
    );
    const headers = putInit.headers as Record<string, string>;
    expect(headers["X-Factory-Mode"]).toBe("merge");
    expect(headers["X-Factory-Tables"]).toBe("ideas");
    const body = putInit.body as string;
    expect(body).toContain("2026-12-16-demo-1");
    expect(body.trim().split("\n")).toHaveLength(1);
    expect(readFileSync(rowsStateFile(), "utf8")).not.toBe(firstRowState);
  });

  it("a refused merge keeps the row state so the retry resends the rows", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: first });
    const rowStateBefore = readFileSync(rowsStateFile(), "utf8");

    seedBacklogFromYaml(
      repoRoot,
      BACKLOG_YAML.replace("status: idea", "status: drafted"),
    );
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const refused = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(jsonResponse({ error: "internal_error" }, 500));
    expect(
      (await pushMirror({ cwd: repoRoot, fetchImpl: refused })).status,
    ).toBe("failed");
    expect(readFileSync(rowsStateFile(), "utf8")).toBe(rowStateBefore);

    const retry = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: retry });
    const body = (retry.mock.calls[1]![1] as RequestInit).body as string;
    expect(body).toContain("2026-12-16-demo-1");
    expect(body.trim().split("\n")).toHaveLength(1);
  });

  it("a missing row state self-heals by resending every row as a merge", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: first });
    rmSync(rowsStateFile());

    seedBacklogFromYaml(
      repoRoot,
      `${BACKLOG_YAML}
  - id: 2026-12-17-demo-2
    topic: 夜星子
    status: idea
    source: manual
    created: "2026-12-17"
`,
    );
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const second = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: second });
    const headers = (second.mock.calls[1]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers["X-Factory-Mode"]).toBe("merge");
    expect(headers["X-Factory-Tables"]).toBe("ideas,links");
    const body = (second.mock.calls[1]![1] as RequestInit).body as string;
    expect(body).toContain("2026-12-16-demo-1");
    expect(body).toContain("2026-12-17-demo-2");
    expect(body).toContain("yt-zh");
  });

  it("force repair sends every row in full-swap mode", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: first });

    const second = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    const result = await pushMirror({
      cwd: repoRoot,
      fetchImpl: second,
      force: true,
    });
    expect(result.status).toBe("synced");
    const headers = (second.mock.calls[1]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers["X-Factory-Mode"]).toBe("full");
    expect(headers["X-Factory-Tables"]).toBe("ideas,links");
    const body = (second.mock.calls[1]![1] as RequestInit).body as string;
    expect(body).toContain("2026-12-16-demo-1");
    expect(body).toContain("yt-zh");
  });

  it("force pushes even when the hash already matches", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const first = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: first });
    const second = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    const result = await pushMirror({
      cwd: repoRoot,
      fetchImpl: second,
      force: true,
    });
    expect(result.status).toBe("synced");
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("keeps the old hash when the import is refused", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const good = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    await pushMirror({ cwd: repoRoot, fetchImpl: good });
    const oldHash = readFileSync(stateFile(), "utf8");

    const refused = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(
        jsonResponse({ error: "unsupported_schema_version" }, 409),
      );
    const result = await pushMirror({
      cwd: repoRoot,
      fetchImpl: refused,
      force: true,
    });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("HTTP 409");
    expect(readFileSync(stateFile(), "utf8")).toBe(oldHash);

    // A redundant identical push is correctly "unchanged": the refused
    // attempt was force, and the mirror still holds the first push's rows.
    const redundant = vi.fn().mockResolvedValueOnce(jsonResponse(MANIFEST));
    expect(
      (await pushMirror({ cwd: repoRoot, fetchImpl: redundant })).status,
    ).toBe("unchanged");
    expect(redundant).toHaveBeenCalledTimes(1);

    // The next hook retries when the rows actually differ.
    seedBacklogFromYaml(
      repoRoot,
      `${BACKLOG_YAML}
  - id: 2026-12-17-demo-2
    topic: 夜星子
    status: idea
    source: manual
    created: "2026-12-17"
`,
    );
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const retry = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(MANIFEST))
      .mockResolvedValueOnce(importOk());
    const retried = await pushMirror({ cwd: repoRoot, fetchImpl: retry });
    expect(retried.status).toBe("synced");
    expect(retry).toHaveBeenCalledTimes(2);
    expect((retry.mock.calls[1]![1] as RequestInit).body as string).toContain(
      "2026-12-17-demo-2",
    );
  });

  it("fails without a token", async () => {
    vi.stubEnv("DATA_API_TOKEN", "");
    const fetchImpl = vi.fn();
    const result = await pushMirror({ cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("skipped");
    expect(result.detail).toContain("DATA_API_TOKEN not set");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails when the mirror speaks another schema", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ ...MANIFEST, schema: "factory/2" }),
      );
    const result = await pushMirror({ cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("factory/2");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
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
    const result = await pushMirror({ cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("the mirror implements 3");
  });

  it("fails cleanly when the worker is unreachable", async () => {
    expect(await runDbImport({ cwd: repoRoot })).toBe(0);
    const fetchImpl = vi.fn().mockRejectedValue(new Error("binding down"));
    const result = await pushMirror({ cwd: repoRoot, fetchImpl });
    expect(result.status).toBe("failed");
    expect(result.detail).toContain("binding down");
    expect(existsSync(stateFile())).toBe(false);
  });
});

describe("syncStoreToCloudflareQuietly", () => {
  it("never throws when both pushes fail", () => {
    vi.stubEnv("VITEST", "");
    try {
      expect(() =>
        syncStoreToCloudflareQuietly(repoRoot, {
          fetchImpl: vi.fn().mockRejectedValue(new Error("down")),
        }),
      ).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
