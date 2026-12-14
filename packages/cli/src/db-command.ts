import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { Command } from "commander";
import type { DatabaseSync } from "node:sqlite";
import { loadLessonStore } from "@video/learn";
import type { RunRecord } from "@video/workflow";
import { findRepoRoot } from "./repo-root.js";
import {
  DEFAULT_ENDPOINT as DEFAULT_DATA_API_URL,
  syncDatabaseExportToCloudflare,
} from "./backlog-cloud.js";
import type { BacklogStore } from "./backlog-store.js";
import type { BacklogEntry } from "./backlog-store.js";
import { loadBacklogStore, readBacklogFile } from "./backlog-store.js";
import type { AnalyticsSnapshot } from "./channel-analytics-analysis.js";
import {
  backlogDbPath,
  backupDatabase,
  exportManifestRows,
  exportRows,
  importAnalyticsSnapshot,
  importJudgeRun,
  importLessons,
  importRunRecords,
  openBacklogDb,
  pruneTables,
  readIdeas,
  restoreRows,
  publishReceiptsOf,
  tableCounts,
  tableKey,
  upsertIdeas,
  verifyStore,
  verifyTables,
} from "./backlog-db.js";
import {
  projectCosts,
  providerPerformance,
  publishReach,
  unattributedSpend,
  unresolvedLanes,
} from "./db-payoff.js";

/**
 * `video db` — the SQLite home for the backlog store and the analysis
 * data (design: `docs/plans/2026-12-11-backlog-analytics-db-design.md`).
 *
 * Three verbs:
 *
 *  - `import`  — build/refresh `data/factory.db` from what is on disk.
 *    Idempotent: running it twice leaves the same rows.
 *  - `verify`  — compare the DB with `backlog.yaml` and report the drift.
 *    The DB wins; the drift is shown, never silently repaired.
 *  - `stats`   — the queries the YAML could not answer.
 *
 * The store still reads and writes `backlog.yaml` today: this is the
 * database side, and phase 2 is what flips the truth over.
 */

interface JudgeCacheFile {
  schema: string;
  fingerprint: string;
  provider: string;
  created: string;
  ranking?: {
    id: string;
    rank: number;
    reason: string;
    eligible?: boolean;
    score?: number;
    panel?: unknown;
  }[];
}

/** Every analytics snapshot on disk, oldest first — each one is a
 *  separate observation day in the time series. */
function analyticsSnapshots(
  repoRoot: string,
): { observedAt: string; snapshot: AnalyticsSnapshot }[] {
  const dir = path.join(repoRoot, "docs", "analytics");
  if (!existsSync(dir)) return [];
  const found: { observedAt: string; snapshot: AnalyticsSnapshot }[] = [];
  for (const name of readdirSync(dir).sort()) {
    const match = /^(\d{4}-\d{2}-\d{2})-data\.json$/.exec(name);
    const observedAt = match?.[1];
    if (observedAt === undefined) continue;
    const parsed = JSON.parse(
      readFileSync(path.join(dir, name), "utf8"),
    ) as AnalyticsSnapshot;
    found.push({ observedAt, snapshot: parsed });
  }
  return found;
}

/** The run records on disk. A file under `runs/` that does not carry a
 *  `run_id` is not a record (the launchd tick logs are raw text, the
 *  judge caches have their own schema) — those are skipped, not failed. */
function runRecords(
  repoRoot: string,
): { project: string; records: RunRecord[] }[] {
  const read = (dir: string): RunRecord[] => {
    if (!existsSync(dir)) return [];
    const records: RunRecord[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".yaml")) continue;
      let parsed: unknown;
      try {
        parsed = parseYaml(readFileSync(path.join(dir, name), "utf8"));
      } catch {
        continue;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof (parsed as { run_id?: unknown }).run_id !== "string"
      ) {
        continue;
      }
      records.push(parsed as RunRecord);
    }
    return records;
  };

  const groups: { project: string; records: RunRecord[] }[] = [];
  const top = read(path.join(repoRoot, "runs"));
  if (top.length > 0) groups.push({ project: "", records: top });
  const projectsDir = path.join(repoRoot, "projects");
  if (existsSync(projectsDir)) {
    for (const slug of readdirSync(projectsDir).sort()) {
      const records = read(path.join(projectsDir, slug, "runs"));
      if (records.length > 0) groups.push({ project: slug, records });
    }
  }
  return groups;
}

/** The judge caches — the panel's ranking and the legacy judge's. */
function judgeCaches(
  repoRoot: string,
): { runId: string; record: JudgeCacheFile }[] {
  const found: { runId: string; record: JudgeCacheFile }[] = [];
  for (const name of ["backlog-judge-panel.yaml", "backlog-judge.yaml"]) {
    const file = path.join(repoRoot, "runs", name);
    if (!existsSync(file)) continue;
    const parsed = parseYaml(readFileSync(file, "utf8")) as JudgeCacheFile;
    if (typeof parsed?.fingerprint !== "string") continue;
    found.push({ runId: name.replace(/\.yaml$/, ""), record: parsed });
  }
  return found;
}

/** The rows the sources on disk name, per table — the shape the
 *  database must be in. Both the import (which writes them) and the
 *  verify (which compares them) read this, so the two never disagree
 *  about what is on disk.
 *
 *  The keys are the database's own keys: the sources and the database
 *  must name the same facts the same way. */
function sourceRows(
  repoRoot: string,
  ideas: BacklogEntry[],
): Map<string, Set<string>> {
  const rows = new Map<string, Set<string>>();
  const keys = (table: string): Set<string> => {
    const found = rows.get(table);
    if (found !== undefined) return found;
    const created = new Set<string>();
    rows.set(table, created);
    return created;
  };
  // The entries' nested maps: the events, the receipts and the links
  // belong to the entries that carry them.
  for (const idea of ideas) {
    for (const [stage, at] of Object.entries(idea.progress ?? {})) {
      keys("idea_events").add(
        tableKey("idea_events", {
          idea_id: idea.id,
          stage,
          at,
        }),
      );
    }
    for (const lane of Object.keys(idea.publish ?? {})) {
      keys("publish_receipts").add(
        tableKey("publish_receipts", { idea_id: idea.id, lane }),
      );
    }
    for (const lane of Object.keys(idea.links ?? {})) {
      keys("links").add(tableKey("links", { idea_id: idea.id, lane }));
    }
  }
  // The analytics snapshots: every file is an observation day, and the
  // rows are the videos the listing showed that day.
  for (const { observedAt, snapshot } of analyticsSnapshots(repoRoot)) {
    for (const row of snapshot.rows) {
      keys("videos").add(
        tableKey("videos", { platform: row.platform, video_id: row.id }),
      );
      keys("video_metrics").add(
        tableKey("video_metrics", {
          platform: row.platform,
          video_id: row.id,
          observed_at: observedAt,
        }),
      );
    }
  }
  for (const lesson of loadLessonStore(repoRoot).lessons) {
    keys("lessons").add(tableKey("lessons", { id: lesson.id }));
  }
  for (const group of runRecords(repoRoot)) {
    for (const record of group.records) {
      keys("run_steps").add(tableKey("run_steps", { run_id: record.run_id }));
    }
  }
  for (const cache of judgeCaches(repoRoot)) {
    keys("judge_runs").add(tableKey("judge_runs", { run_id: cache.runId }));
    for (const rank of cache.record.ranking ?? []) {
      keys("judge_rankings").add(
        tableKey("judge_rankings", { run_id: cache.runId, idea_id: rank.id }),
      );
    }
  }
  // The panel's own run directories: their rankings are rows too.
  for (const run of judgePanelRuns(repoRoot)) {
    keys("judge_runs").add(tableKey("judge_runs", { run_id: run.runId }));
    for (const rank of run.record.ranking) {
      keys("judge_rankings").add(
        tableKey("judge_rankings", { run_id: run.runId, idea_id: rank.id }),
      );
    }
  }
  return rows;
}

/** The judge panel's own run directories. Each holds the full ranking
 *  the panel made — including the retells it found, which the cache
 *  files do not carry. The retells are the evidence that a topic was
 *  already filmed, and without them the database cannot answer "which
 *  ideas re-tell which films". */
function judgePanelRuns(repoRoot: string): {
  runId: string;
  record: {
    schema: string;
    fingerprint: string;
    provider: string;
    created: string;
    ranking: {
      id: string;
      rank: number;
      reason: string;
      eligible?: boolean;
      score?: number;
      panel?: unknown;
    }[];
  };
}[] {
  const dir = path.join(repoRoot, "runs", "backlog-judge");
  if (!existsSync(dir)) return [];
  const found: ReturnType<typeof judgePanelRuns> = [];
  for (const name of readdirSync(dir).sort()) {
    const file = path.join(dir, name, "ranking.json");
    if (!existsSync(file)) continue;
    let parsed: {
      schema?: string;
      created?: string;
      fingerprint?: string;
      editors?: Record<string, unknown>;
      ranking?: {
        id: string;
        rank: number;
        reason: string;
        eligible?: boolean;
        score?: number;
        panel?: unknown;
      }[];
    };
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (typeof parsed.fingerprint !== "string") continue;
    found.push({
      runId: name,
      record: {
        schema: parsed.schema ?? "backlog-judge/2",
        fingerprint: parsed.fingerprint,
        provider: Object.keys(parsed.editors ?? {}).join("+"),
        created: parsed.created ?? "",
        ranking: parsed.ranking ?? [],
      },
    });
  }
  return found;
}

/** Build or refresh the database from what is on disk. Idempotent: a
 *  second run writes nothing that already matches. */
export async function runDbImport(
  opts: { cwd?: string | undefined } = {},
): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  // `rebuild`: the database is a mirror in this phase, so a file that
  // cannot be opened is replaced rather than left to block every command.
  let handle: DatabaseSync;
  try {
    handle = openBacklogDb(repoRoot, { create: true, rebuild: true });
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  try {
    // The file, raw: the import's job is "the file → the database".
    // Reading through the mirror would copy the mirror's order back.
    // The ideas are NOT imported: the database is their source, and
    // backlog.yaml is its export. Rebuilding them is `video db restore`.
    const store = readBacklogFile(repoRoot);
    const ideas = readIdeas(handle);
    console.log(`✓ ideas: ${ideas.length} (the database is their source)`);

    let metrics = 0;
    let videos = 0;
    for (const { observedAt, snapshot } of analyticsSnapshots(repoRoot)) {
      const result = importAnalyticsSnapshot(handle, snapshot, observedAt);
      videos += result.videos;
      metrics += result.metrics;
    }
    console.log(
      `✓ analytics: ${videos} video row(s), ${metrics} observation(s)`,
    );

    const lessons = importLessons(handle, loadLessonStore(repoRoot).lessons);
    console.log(`✓ lessons: ${lessons}`);

    let runs = 0;
    for (const group of runRecords(repoRoot)) {
      runs += importRunRecords(handle, group.records, group.project);
    }
    console.log(`✓ run records: ${runs}`);

    let rankings = 0;
    for (const cache of judgeCaches(repoRoot)) {
      rankings += importJudgeRun(handle, cache.runId, cache.record);
    }
    for (const run of judgePanelRuns(repoRoot)) {
      rankings += importJudgeRun(handle, run.runId, run.record);
    }
    console.log(`✓ judge rankings: ${rankings}`);

    // The database is a mirror of what is on disk: a source that is
    // gone takes its rows with it. Without this the database keeps
    // the observations of a snapshot that was deleted, and the mirror
    // and the files disagree forever.
    const sources = sourceRows(repoRoot, ideas);
    for (const { table, dropped } of pruneTables(handle, sources)) {
      console.log(`✓ ${table}: ${dropped} stale row(s) dropped`);
    }

    console.log(`→ ${backlogDbPath(repoRoot)}`);
    return 0;
  } finally {
    handle.close();
  }
}

/** Export the database. `--jsonl` writes one JSON object per row — a
 *  diff reads it and a grep finds things in it; `--sqlite` writes a
 *  byte copy that stands on its own. */
export async function runDbExport(opts: {
  cwd?: string | undefined;
  jsonl?: boolean | undefined;
  sqlite?: boolean | undefined;
  out?: string | undefined;
  push?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  let handle: DatabaseSync;
  try {
    handle = openBacklogDb(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  try {
    const day = new Date().toISOString().slice(0, 10);
    if (opts.sqlite === true) {
      const file = opts.out ?? path.join(repoRoot, "data", `factory-${day}.db`);
      mkdirSync(path.dirname(file), { recursive: true });
      await backupDatabase(handle, file);
      const { size } = statSync(file);
      console.log(`✓ ${file} (${size} bytes)`);
      if (opts.push === true) {
        const pushed = await syncDatabaseExportToCloudflare(
          file,
          `assets/db/factory-${day}.db`,
          opts.fetchImpl,
        );
        console.log(`✓ ${pushed.status} — assets/db/factory-${day}.db`);
      }
      return 0;
    }
    const lines = exportRows(handle);
    const text = `${lines.join("\n")}\n`;
    if (opts.out !== undefined) {
      mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      writeFileSync(opts.out, text, "utf8");
      console.log(`✓ ${opts.out} (${lines.length} row(s))`);
    } else {
      process.stdout.write(text);
    }
    if (opts.push === true) {
      // The push needs a file to send: the export goes to disk first,
      // then to the backup channel.
      const file =
        opts.out ?? path.join(repoRoot, "data", `factory-${day}.jsonl`);
      if (opts.out === undefined) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text, "utf8");
      }
      const pushed = await syncDatabaseExportToCloudflare(
        file,
        `assets/db/factory-${day}.jsonl`,
        opts.fetchImpl,
      );
      console.log(`✓ ${pushed.status} — assets/db/factory-${day}.jsonl`);
    }
    return 0;
  } finally {
    handle.close();
  }
}

/** Rebuild the database from an export: a JSONL file (one row per
 *  line) or a SQLite backup. The file it replaces is kept beside the
 *  new one — a restore that turns out to be the wrong export must not
 *  cost the old one. */
export async function runDbRestore(opts: {
  cwd?: string | undefined;
  file: string;
}): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  const source = path.resolve(opts.file);
  if (!existsSync(source)) {
    console.error(`✗ no such export: ${source}`);
    return 1;
  }
  const target = backlogDbPath(repoRoot);
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    if (existsSync(target)) copyFileSync(target, `${target}.bak`);
    const head = readFileSync(source).subarray(0, 16).toString("utf8");
    if (head.startsWith("SQLite format 3")) {
      // A byte copy stands on its own: the write-ahead log of the
      // database it replaces would not belong to the copy.
      rmSync(`${target}-wal`, { force: true });
      rmSync(`${target}-shm`, { force: true });
      copyFileSync(source, target);
      console.log(`✓ restored ${source} → ${target}`);
      return 0;
    }
    const lines = readFileSync(source, "utf8").split("\n").filter(Boolean);
    const handle = openBacklogDb(repoRoot, { create: true, rebuild: true });
    try {
      const written = restoreRows(handle, lines);
      console.log(`✓ restored ${written} row(s) → ${target}`);
    } finally {
      handle.close();
    }
    return 0;
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
}

/** Compare the database with `backlog.yaml`. The database wins; the
 *  drift is printed, never silently repaired. Exit 1 when they differ. */
export function runDbVerify(opts: { cwd?: string | undefined } = {}): number {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  let handle: DatabaseSync;
  try {
    handle = openBacklogDb(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  try {
    // The file is read raw — the mirror reconciles on a normal load, and
    // verify must see the difference, not the reconciled state.
    const store = readBacklogFile(repoRoot);
    // Every table the sources own, not just the ideas: an empty
    // observation table used to look like agreement. The entries come
    // from the database — it is their source — and the export is
    // compared against them.
    const drift = [
      ...verifyStore(handle, store),
      ...verifyTables(handle, sourceRows(repoRoot, readIdeas(handle))),
    ];
    for (const line of drift) console.log(`  ! ${line}`);
    console.log(
      drift.length === 0
        ? "✓ no drift — the database and backlog.yaml agree"
        : `✗ ${drift.length} difference(s) — the database wins`,
    );
    for (const [table, n] of Object.entries(tableCounts(handle))) {
      console.log(`  ${table}: ${n}`);
    }
    return drift.length === 0 ? 0 : 1;
  } finally {
    handle.close();
  }
}

/** The queries the YAML could not answer: the status mix, platform ×
 *  lane reach, the top-scored ideas, and the ideas published on several
 *  lanes at once. */
export function runDbStats(opts: { cwd?: string | undefined } = {}): number {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  let handle: DatabaseSync;
  try {
    handle = openBacklogDb(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  try {
    console.log("ideas by status:");
    for (const row of handle
      .prepare(
        "SELECT status, count(*) AS n FROM ideas GROUP BY status ORDER BY n DESC",
      )
      .all()) {
      console.log(`  ${String(row["status"])}: ${String(row["n"])}`);
    }

    console.log("\nvideos by platform and lane (latest observation):");
    for (const row of handle
      .prepare(
        "SELECT v.platform AS platform, v.lane AS lane, count(*) AS n, sum(m.views) AS views FROM video_metrics m JOIN videos v ON v.platform = m.platform AND v.video_id = m.video_id WHERE m.observed_at = (SELECT max(observed_at) FROM video_metrics) GROUP BY v.platform, v.lane ORDER BY n DESC",
      )
      .all()) {
      console.log(
        `  ${String(row["platform"])} / ${String(row["lane"] ?? "未分类")}: ${String(row["n"])} 部, 累计播放 ${String(row["views"] ?? 0)}`,
      );
    }

    const judged = handle
      .prepare(
        "SELECT id, judge_score FROM ideas WHERE judge_score IS NOT NULL ORDER BY judge_score DESC LIMIT 5",
      )
      .all();
    if (judged.length > 0) {
      console.log("\ntop scored ideas:");
      for (const row of judged) {
        console.log(`  ${String(row["judge_score"])}  ${String(row["id"])}`);
      }
    }

    const reach = publishReach(handle);
    console.log("\npublish reach (published videos, first three days):");
    console.log(
      `  ${String(reach.rows)} observation row(s) over ${String(reach.videos)} video(s)`,
    );

    console.log("\nproject cost and reach:");
    for (const row of projectCosts(handle)) {
      console.log(
        `  ${row.project}: ${String(row.cost)} USD, ${String(row.films)} 部, ${String(row.views)} 播放`,
      );
    }

    console.log(
      "\nprovider performance (reach is the projects' reach, not the provider's own):",
    );
    for (const row of providerPerformance(handle)) {
      console.log(
        `  ${row.provider}: ${String(row.cost)} USD, ${String(row.steps)} 步, ${String(row.projects)} 个项目, ${String(row.films)} 部, ${String(row.views)} 播放`,
      );
    }

    const unattributed = unattributedSpend(handle);
    if (unattributed.projects.length > 0 || unattributed.providers.length > 0) {
      console.log("\nspend with no published video to attribute it to:");
      for (const row of unattributed.projects) {
        console.log(`  ${row.project}: ${String(row.cost)} USD`);
      }
      for (const row of unattributed.providers) {
        // A provider's steps that ran on no project carry no cost at
        // all — say that, do not print a zero.
        const cost =
          row.cost === null ? "成本未记录" : `${String(row.cost)} USD`;
        console.log(`  ${row.provider}: ${cost}，${String(row.steps)} 步`);
      }
    }

    const gaps = unresolvedLanes(handle);
    const gapTotal = gaps.reduce((sum, row) => sum + row.count, 0);
    console.log("\nlinks without a platform video id:");
    if (gaps.length === 0) {
      console.log("  every link resolves to a platform video id");
    } else {
      console.log(`  ${String(gapTotal)} link(s) unresolved:`);
      for (const row of gaps) {
        console.log(
          `  ${row.platform ?? "unknown"} / ${row.lane}: ${String(row.count)}`,
        );
      }
    }

    const published = handle
      .prepare(
        "SELECT idea_id, count(*) AS n FROM publish_receipts GROUP BY idea_id HAVING n > 1 ORDER BY n DESC LIMIT 5",
      )
      .all();
    if (published.length > 0) {
      console.log("\nideas published on more than one lane:");
      for (const row of published) {
        const receipts = publishReceiptsOf(handle, String(row["idea_id"]));
        console.log(
          `  ${String(row["idea_id"])}: ${receipts.map((r) => r.lane).join(", ")}`,
        );
      }
    }
    return 0;
  } finally {
    handle.close();
  }
}

/** The mirror's manifest: what the data-api worker implements and what
 *  its import accepts, per table. */
interface MirrorManifest {
  schema: string;
  schemaVersion: number;
  tables: Record<
    string,
    { source: string; table: string; columns: string[]; key: string[] }
  >;
}

const MIRROR_SCHEMA = "factory/1";
const MIRROR_TIMEOUT_MS = 30_000;

/** The source schema version the local database was written by. */
function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT version FROM schema_version").get();
  const version = row === undefined ? Number.NaN : Number(row["version"]);
  return Number.isInteger(version) ? version : Number.NaN;
}

/** Push the database to the data API's factory mirror: the manifest says
 *  which tables the mirror implements, the database supplies exactly
 *  those rows, and the import replaces each declared table. The database
 *  stays the authority; the mirror is what the website reads. A failed
 *  push changes nothing locally — exit 1 says the mirror is behind, the
 *  record is not. */
export async function runDbPush(opts: {
  cwd?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<number> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const token = (process.env["DATA_API_TOKEN"] ?? "").trim();
  if (token === "") {
    console.error("✗ DATA_API_TOKEN not set — the mirror was not updated");
    return 1;
  }
  const endpoint = new URL(process.env["DATA_API_URL"] ?? DEFAULT_DATA_API_URL);
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const auth = { Authorization: `Bearer ${token}` };

  let handle: DatabaseSync;
  try {
    handle = openBacklogDb(findRepoRoot(opts.cwd ?? process.cwd()));
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  try {
    const sourceVersion = readSchemaVersion(handle);
    if (Number.isNaN(sourceVersion)) {
      console.error("✗ the database carries no schema version");
      return 1;
    }

    let manifest: MirrorManifest;
    try {
      const res = await fetchImpl(new URL("factory/schema", endpoint), {
        headers: auth,
        redirect: "error",
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      });
      if (!res.ok) {
        console.error(`✗ GET factory/schema: HTTP ${res.status}`);
        return 1;
      }
      manifest = (await res.json()) as MirrorManifest;
    } catch (err) {
      console.error(`✗ GET factory/schema: ${(err as Error).message}`);
      return 1;
    }
    if (manifest.schema !== MIRROR_SCHEMA) {
      console.error(
        `✗ the mirror implements ${manifest.schema}, not ${MIRROR_SCHEMA}`,
      );
      return 1;
    }
    if (sourceVersion > manifest.schemaVersion) {
      console.error(
        `✗ the database is schema ${sourceVersion}, the mirror implements ${manifest.schemaVersion} — deploy the updated worker first`,
      );
      return 1;
    }

    const lines = exportManifestRows(handle, manifest.tables);
    const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    let result: { counts?: Record<string, number>; importedAt?: string };
    try {
      const res = await fetchImpl(new URL("factory/import", endpoint), {
        method: "PUT",
        headers: {
          ...auth,
          "Content-Type": "application/x-ndjson",
          "X-Factory-Tables": Object.keys(manifest.tables).join(","),
          "X-Factory-Schema-Version": String(sourceVersion),
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      });
      if (!res.ok) {
        console.error(
          `✗ PUT factory/import: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`,
        );
        return 1;
      }
      result = (await res.json()) as {
        counts?: Record<string, number>;
        importedAt?: string;
      };
    } catch (err) {
      console.error(`✗ PUT factory/import: ${(err as Error).message}`);
      return 1;
    }

    const counts = result.counts ?? {};
    for (const [table, count] of Object.entries(counts)) {
      console.log(`✓ ${table}: ${count} row(s)`);
    }
    console.log(`✓ mirror imported at ${result.importedAt ?? "?"}`);
    return 0;
  } finally {
    handle.close();
  }
}

export function registerDb(program: Command): void {
  const db = program
    .command("db")
    .description(
      "the SQLite home for the backlog store and the analysis data (import, verify, stats)",
    );

  db.command("import")
    .description("build or refresh data/factory.db from what is on disk")
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { cwd?: string }) => {
      process.exitCode = await runDbImport({ cwd: opts.cwd });
    });

  db.command("verify")
    .description("compare the database with backlog.yaml and report the drift")
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action((opts: { cwd?: string }) => {
      process.exitCode = runDbVerify({ cwd: opts.cwd });
    });

  db.command("stats")
    .description("the queries the YAML could not answer")
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action((opts: { cwd?: string }) => {
      process.exitCode = runDbStats({ cwd: opts.cwd });
    });

  db.command("export")
    .description(
      "export the database: --jsonl for diffing, --sqlite for a copy",
    )
    .option("--jsonl", "one JSON object per row (default)")
    .option("--sqlite", "a byte copy that stands on its own")
    .option("--out <file>", "write here instead of stdout (--sqlite only)")
    .option("--push", "push the export to the data API's assets namespace")
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(
      async (opts: {
        cwd?: string;
        jsonl?: boolean;
        sqlite?: boolean;
        out?: string;
        push?: boolean;
      }) => {
        process.exitCode = await runDbExport(opts);
      },
    );

  db.command("push")
    .description(
      "push the database's rows to the data API's factory mirror (what the website reads)",
    )
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { cwd?: string }) => {
      process.exitCode = await runDbPush(opts);
    });

  db.command("restore")
    .description("rebuild the database from an export (JSONL or a SQLite copy)")
    .argument("<file>", "the export to restore")
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { cwd?: string }, file: string) => {
      process.exitCode = await runDbRestore({ cwd: opts.cwd, file });
    });
}
