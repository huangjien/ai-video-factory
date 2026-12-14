import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { Command } from "commander";
import type { DatabaseSync } from "node:sqlite";
import { loadLessonStore } from "@video/learn";
import type { RunRecord } from "@video/workflow";
import { findRepoRoot } from "./repo-root.js";
import { loadBacklogStore, readBacklogFile } from "./backlog-store.js";
import type { AnalyticsSnapshot } from "./channel-analytics-analysis.js";
import {
  backlogDbPath,
  importAnalyticsSnapshot,
  importJudgeRun,
  importLessons,
  importRunRecords,
  openBacklogDb,
  publishReceiptsOf,
  tableCounts,
  upsertIdeas,
  verifyStore,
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
    const store = readBacklogFile(repoRoot);
    const ideas = upsertIdeas(handle, store.ideas);
    console.log(
      `✓ ideas: ${ideas.written} written, ${ideas.unchanged} unchanged`,
    );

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
    console.log(`✓ judge rankings: ${rankings}`);

    console.log(`→ ${backlogDbPath(repoRoot)}`);
    return 0;
  } finally {
    handle.close();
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
    const drift = verifyStore(handle, readBacklogFile(repoRoot));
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

    console.log("\nprovider performance (reach is the projects' reach, not the provider's own):");
    for (const row of providerPerformance(handle)) {
      console.log(
        `  ${row.provider}: ${String(row.cost)} USD, ${String(row.steps)} 步, ${String(row.projects)} 个项目, ${String(row.films)} 部, ${String(row.views)} 播放`,
      );
    }

    const unattributed = unattributedSpend(handle);
    if (
      unattributed.projects.length > 0 ||
      unattributed.providers.length > 0
    ) {
      console.log("\nspend with no published video to attribute it to:");
      for (const row of unattributed.projects) {
        console.log(`  ${row.project}: ${String(row.cost)} USD`);
      }
      for (const row of unattributed.providers) {
        // A provider's steps that ran on no project carry no cost at
        // all — say that, do not print a zero.
        const cost =
          row.cost === null
            ? "成本未记录"
            : `${String(row.cost)} USD`;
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
}
