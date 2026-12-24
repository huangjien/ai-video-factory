import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { sha256Hex } from "@video/shared";
import { DEFAULT_ENDPOINT, type CloudSyncResult } from "./backlog-cloud.js";
import { findRepoRoot } from "./repo-root.js";
import { openSqlite } from "./sqlite.js";
import type { Command } from "commander";
import type { DatabaseSync } from "node:sqlite";

/**
 * The wst novel corpus (`~/workspace/wst/novel_harness` snapshot) → the
 * data API's corpus namespace. The snapshot SQLite holds five source
 * tables; `video corpus push` exports their rows as NDJSON and merges
 * them into D1 (`PUT corpus/import`), where the worker embeds each row
 * with Workers AI and indexes it in Vectorize. `video corpus search`
 * queries that index (`POST corpus/search`). The embedding text is
 * built server-side — the client ships source columns only, never the
 * snapshot's stale local `embedding` column.
 *
 * Endpoint/token: the same `DATA_API_URL` / `DATA_API_TOKEN` pair the
 * backlog sync uses. A search without a token is an error (a query
 * always needs credentials); a push without one is skipped, like every
 * other cloud path.
 */

export const CORPUS_DEFAULT_DB = path.join(
  homedir(),
  "workspace/wst/novel_harness/data/snapshots/scribe-2026-08-07-authorconsole-restore.db",
);

/** Registered corpus tables → their source columns (the worker adds
 *  content_sha/embedded_at itself). */
export const CORPUS_TABLES: Record<string, readonly string[]> = {
  character_templates: [
    "id",
    "idx",
    "title",
    "character_summaries",
    "character_synopses",
    "language_code",
    "source",
    "updated_at",
  ],
  writing_patterns: [
    "id",
    "title",
    "description",
    "content",
    "usage_rules",
    "language",
    "source",
    "created_at",
  ],
  story_lines: [
    "id",
    "title",
    "description",
    "content",
    "usage_rules",
    "language",
    "source",
    "created_at",
  ],
  scene_templates: [
    "id",
    "idx",
    "title",
    "scene_summaries",
    "scene_synopses",
    "language_code",
    "source",
    "updated_at",
  ],
  prompts: [
    "id",
    "user_id",
    "prompt_key",
    "language",
    "content",
    "is_public",
    "created_at",
    "updated_at",
    "source",
  ],
};

// A forced push re-embeds the whole snapshot (~456 Workers AI calls'
// worth of batches), so the import window is generous.
const CORPUS_TIMEOUT_MS = 300_000;
const SEARCH_TIMEOUT_MS = 30_000;
const ROWS_STATE_FILE = ".corpus-push.rows.json";

export interface CorpusSearchMatch {
  table: string;
  id: string;
  score: number;
  title: string;
  snippet: string;
}

/** Open the corpus snapshot read-only. */
export function openCorpusDb(file: string): DatabaseSync {
  if (!existsSync(file)) {
    throw new Error(`corpus database not found: ${file}`);
  }
  return openSqlite(file, { readOnly: true });
}

/** Export every registered table's rows as NDJSON `{table, row}` lines,
 *  in registration order. */
export function exportCorpusRows(db: DatabaseSync): string[] {
  const lines: string[] = [];
  for (const [table, columns] of Object.entries(CORPUS_TABLES)) {
    const sql = `SELECT ${columns.join(", ")} FROM ${table}`;
    for (const row of db.prepare(sql).iterate()) {
      lines.push(JSON.stringify({ table, row }));
    }
  }
  return lines;
}

/** Push the corpus snapshot's rows to the data API's corpus import.
 *  Never throws — every outcome is a result. The per-row content hashes
 *  of the last successful push (data/.corpus-push.rows.json) carry only
 *  the changed rows; a missing state file self-heals by sending every
 *  row once, and `--force` always does. */
export async function pushCorpus(opts: {
  dbPath?: string | undefined;
  cwd?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  force?: boolean | undefined;
}): Promise<CloudSyncResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const token = (process.env["DATA_API_TOKEN"] ?? "").trim();
  if (token === "") {
    return { status: "skipped", detail: "DATA_API_TOKEN not set" };
  }
  const endpoint = new URL(process.env["DATA_API_URL"] ?? DEFAULT_ENDPOINT);
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const auth = { Authorization: `Bearer ${token}` };

  const dbPath = opts.dbPath ?? CORPUS_DEFAULT_DB;
  let repoRoot: string;
  let db: DatabaseSync;
  try {
    repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
    db = openCorpusDb(dbPath);
  } catch (err) {
    return { status: "failed", detail: (err as Error).message };
  }

  try {
    const lines = exportCorpusRows(db);
    const rowStatePath = path.join(repoRoot, "data", ROWS_STATE_FILE);
    let rowState: Record<string, Record<string, string>> = {};
    try {
      rowState = JSON.parse(
        readFileSync(rowStatePath, "utf8"),
      ) as typeof rowState;
    } catch {
      // no state yet (first push or a deleted file) — send every row
    }
    const changedLines: string[] = [];
    const changedTables: string[] = [];
    const freshRowState: Record<string, Record<string, string>> = {};
    for (const line of lines) {
      const parsedLine = JSON.parse(line) as {
        table: string;
        row: Record<string, unknown>;
      };
      const key = String(parsedLine.row["id"]);
      const sha = sha256Hex(JSON.stringify(parsedLine.row));
      const bucket = (freshRowState[parsedLine.table] ??= {});
      bucket[key] = sha;
      if (opts.force !== true && rowState[parsedLine.table]?.[key] === sha) {
        continue;
      }
      if (!changedTables.includes(parsedLine.table)) {
        changedTables.push(parsedLine.table);
      }
      changedLines.push(line);
    }
    if (changedLines.length === 0) {
      return {
        status: "unchanged",
        detail: "no row differs from the last push",
      };
    }
    // Each import request spends a Worker invocation's subrequest budget
    // (one AI call + one Vectorize upsert per embed batch, plus D1), so
    // a full snapshot goes out in sequential chunks, one receipt at a
    // time. A failed chunk keeps the previous row state: the next push
    // retries everything still unsent.
    const totals: Record<string, number> = {};
    const chunkRows = 120;
    const chunks: string[][] = [];
    for (let i = 0; i < changedLines.length; i += chunkRows) {
      chunks.push(changedLines.slice(i, i + chunkRows));
    }
    for (const [index, chunk] of chunks.entries()) {
      const chunkTables = [
        ...new Set(
          chunk.map((line) => {
            const parsedLine = JSON.parse(line) as { table: string };
            return parsedLine.table;
          }),
        ),
      ];
      try {
        const res = await fetchImpl(new URL("corpus/import", endpoint), {
          method: "PUT",
          headers: {
            ...auth,
            "Content-Type": "application/x-ndjson",
            "X-Corpus-Tables": chunkTables.join(","),
            // A forced push re-embeds the rows it carries, so vectors
            // upserted before a metadata index landed get indexed too.
            "X-Corpus-Embed-All": opts.force === true ? "1" : "0",
          },
          body: `${chunk.join("\n")}\n`,
          redirect: "error",
          signal: AbortSignal.timeout(CORPUS_TIMEOUT_MS),
        });
        if (!res.ok) {
          return {
            status: "failed",
            detail: `PUT corpus/import (chunk ${index + 1}/${chunks.length}): HTTP ${res.status} ${(await res.text()).slice(0, 160)}`,
          };
        }
        const payload = (await res.json()) as {
          counts?: Record<string, number>;
        };
        for (const [table, n] of Object.entries(payload.counts ?? {})) {
          totals[table] = (totals[table] ?? 0) + n;
        }
      } catch (err) {
        return {
          status: "failed",
          detail: `PUT corpus/import (chunk ${index + 1}/${chunks.length}): ${(err as Error).message}`,
        };
      }
    }
    const counts = totals;

    // State only after a 2xx: a failed push keeps the previous hashes so
    // the next push retries the very same rows.
    try {
      mkdirSync(path.dirname(rowStatePath), { recursive: true });
      writeFileSync(
        rowStatePath,
        `${JSON.stringify(freshRowState, null, 2)}\n`,
      );
    } catch (err) {
      return {
        status: "synced",
        detail: `imported, but the state file could not be written: ${(err as Error).message}`,
      };
    }
    const summary = Object.entries(counts)
      .map(([table, n]) => `${table}: ${n}`)
      .join(", ");
    return {
      status: "synced",
      detail: summary === "" ? "imported" : `imported — ${summary}`,
    };
  } finally {
    db.close();
  }
}

/** `video corpus push`: the result, one summary line on stdout. */
export async function runCorpusPush(opts: {
  dbPath?: string | undefined;
  cwd?: string | undefined;
  force?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<number> {
  try {
    const result = await pushCorpus(opts);
    console.log(`corpus push: ${result.status} — ${result.detail}`);
    return result.status === "failed" ? 1 : 0;
  } catch (err) {
    console.error(`corpus push: ${(err as Error).message}`);
    return 1;
  }
}

/** Query the corpus index (`POST corpus/search`). Throws when the
 *  credentials or the query itself are unusable, or the API refuses. */
export async function searchCorpus(opts: {
  query: string;
  k?: number | undefined;
  table?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<{ matches: CorpusSearchMatch[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const token = (process.env["DATA_API_TOKEN"] ?? "").trim();
  if (token === "") {
    throw new Error(
      "DATA_API_TOKEN not set — a corpus search needs credentials",
    );
  }
  const endpoint = new URL(process.env["DATA_API_URL"] ?? DEFAULT_ENDPOINT);
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const k = opts.k ?? 8;
  if (!Number.isInteger(k) || k < 1 || k > 25) {
    throw new Error(`--k must be an integer between 1 and 25, got ${opts.k}`);
  }
  const body: Record<string, unknown> = { query: opts.query, k };
  if (opts.table !== undefined) body["table"] = opts.table;

  let res: Response;
  try {
    res = await fetchImpl(new URL("corpus/search", endpoint), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`POST corpus/search: ${(err as Error).message}`);
  }
  if (!res.ok) {
    throw new Error(
      `POST corpus/search: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`,
    );
  }
  return (await res.json()) as { matches: CorpusSearchMatch[] };
}

/** One golden-search case: a query, an optional table restriction, and
 *  the rows that must surface within the top `topN` results. */
export interface CorpusGoldenCase {
  query: string;
  table?: string | undefined;
  topN?: number | undefined;
  expect: { table: string; title?: string | undefined }[];
}

/** The golden set file's shape (`config/corpus-golden.json`). */
export interface CorpusGoldenFile {
  schema: string;
  minHitRate: number;
  cases: CorpusGoldenCase[];
}

/** Whether one search result satisfies one expectation row. */
function expectHit(
  match: CorpusSearchMatch,
  expect: CorpusGoldenCase["expect"][number],
): boolean {
  if (match.table !== expect.table) return false;
  if (expect.title === undefined) return true;
  return match.title.includes(expect.title);
}

/** Score one golden case: does any expectation row appear in the top
 *  `topN` results (default 1)? */
function caseHit(
  payload: { matches: CorpusSearchMatch[] },
  kase: CorpusGoldenCase,
): boolean {
  const topN = kase.topN ?? 1;
  const hits = payload.matches.slice(0, topN);
  return kase.expect.some((expect) =>
    hits.some((match) => expectHit(match, expect)),
  );
}

/** Parse and validate the golden set file's JSON. Throws with the file
 *  path in the message so a broken contract names itself. */
function parseGoldenFile(raw: string, goldenPath: string): CorpusGoldenFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `${goldenPath}: not valid JSON (${(err as Error).message})`,
    );
  }
  const file = parsed as CorpusGoldenFile;
  if (file.schema !== "corpus-golden/1") {
    throw new Error(`${goldenPath}: unknown schema ${String(file.schema)}`);
  }
  if (
    typeof file.minHitRate !== "number" ||
    file.minHitRate <= 0 ||
    file.minHitRate > 1
  ) {
    throw new Error(`${goldenPath}: minHitRate must be a number in (0, 1]`);
  }
  if (!Array.isArray(file.cases) || file.cases.length === 0) {
    throw new Error(`${goldenPath}: cases must be a non-empty array`);
  }
  for (const kase of file.cases) {
    if (typeof kase.query !== "string" || kase.query.trim() === "") {
      throw new Error(`${goldenPath}: every case needs a query`);
    }
    if (!Array.isArray(kase.expect) || kase.expect.length === 0) {
      throw new Error(`${goldenPath}: case "${kase.query}" needs expect rows`);
    }
    for (const expect of kase.expect) {
      if (typeof expect.table !== "string") {
        throw new Error(
          `${goldenPath}: case "${kase.query}" has an expect row without table`,
        );
      }
    }
  }
  return file;
}

/** Run the golden set against the live corpus search and score it.
 *  This is the contract that keeps semantic ranking quality visible:
 *  any change to embedding text or the search path must hold the hit
 *  rate at or above `minHitRate` (or the file's own bar). */
export async function evalCorpus(opts: {
  goldenPath?: string | undefined;
  min?: number | undefined;
  cwd?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<{
  status: "pass" | "fail";
  detail: string;
  hits: { query: string; table?: string | undefined; hit: boolean }[];
}> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  const goldenPath =
    opts.goldenPath ?? path.join(repoRoot, "config", "corpus-golden.json");
  const file = parseGoldenFile(readFileSync(goldenPath, "utf8"), goldenPath);
  const min = opts.min ?? file.minHitRate;
  const hits: { query: string; table?: string | undefined; hit: boolean }[] =
    [];
  for (const kase of file.cases) {
    const payload = await searchCorpus({
      query: kase.query,
      table: kase.table,
      k: Math.max(kase.topN ?? 1, 5),
      fetchImpl,
    });
    const hit = caseHit(payload, kase);
    hits.push({ query: kase.query, table: kase.table, hit });
  }
  const hitCount = hits.filter((entry) => entry.hit).length;
  const rate = hitCount / hits.length;
  return {
    status: rate >= min ? "pass" : "fail",
    detail: `${hitCount}/${hits.length} golden queries hit (${rate.toFixed(2)} vs min ${min})`,
    hits,
  };
}

/** `video corpus eval`: the per-query verdicts, then the gate. Exit 1
 *  when the hit rate falls below the bar. */
export async function runCorpusEval(opts: {
  goldenPath?: string | undefined;
  min?: number | undefined;
  cwd?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<number> {
  try {
    const result = await evalCorpus(opts);
    for (const entry of result.hits) {
      console.log(
        `${entry.hit ? "hit " : "MISS"}  ${entry.table !== undefined ? `[${entry.table}] ` : ""}${entry.query}`,
      );
    }
    console.log(`corpus eval: ${result.status} — ${result.detail}`);
    return result.status === "pass" ? 0 : 1;
  } catch (err) {
    console.error(`corpus eval: ${(err as Error).message}`);
    return 1;
  }
}

/** `video corpus search "<query>"`: the matches, human-readable or
 *  `--json`. */
export async function runCorpusSearch(opts: {
  query: string;
  k?: number | undefined;
  table?: string | undefined;
  json?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<number> {
  try {
    const payload = await searchCorpus(opts);
    if (opts.json === true) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (payload.matches.length === 0) {
      console.log("no matches");
    } else {
      for (const match of payload.matches) {
        console.log(
          `${match.score}  [${match.table}] ${match.title} — ${match.snippet}`,
        );
      }
    }
    return 0;
  } catch (err) {
    console.error(`corpus search: ${(err as Error).message}`);
    return 1;
  }
}

export function registerCorpus(program: Command): void {
  const corpus = program
    .command("corpus")
    .description(
      "push the wst corpus snapshot, search it semantically, and gate its quality (push, search, eval)",
    );

  corpus
    .command("push")
    .description(
      "push the corpus snapshot's rows to the data API's corpus import",
    )
    .option(
      "--db <path>",
      "corpus snapshot database (default: the wst scribe snapshot)",
    )
    .option("--force", "send every row, not just the changed ones")
    .option(
      "--cwd <dir>",
      "repo root for the state file (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { db?: string; force?: boolean; cwd?: string }) => {
      process.exitCode = await runCorpusPush({ ...opts, dbPath: opts.db });
    });

  corpus
    .command("eval")
    .description(
      "score the golden query set against live search; exit 1 below the bar",
    )
    .option(
      "--golden <path>",
      "golden set file (default: config/corpus-golden.json)",
    )
    .option(
      "--min <rate>",
      "minimum hit rate to pass (default: the file's)",
      Number,
    )
    .option(
      "--cwd <dir>",
      "repo root for the golden file (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { golden?: string; min?: number; cwd?: string }) => {
      process.exitCode = await runCorpusEval({
        ...opts,
        goldenPath: opts.golden,
      });
    });

  corpus
    .command("search")
    .description("semantic search over the pushed corpus (Vectorize-backed)")
    .argument("<query>", "what to look for")
    .option("--k <n>", "how many matches (1-25, default 8)", Number)
    .option("--table <name>", "restrict to one registered corpus table")
    .option("--json", "print the raw JSON response")
    .action(
      async (
        query: string,
        opts: { k?: number; table?: string; json?: boolean },
      ) => {
        process.exitCode = await runCorpusSearch({ ...opts, query });
      },
    );
}
