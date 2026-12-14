import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  DatabaseSync,
  SQLInputValue,
  SQLOutputValue,
  StatementSync,
} from "node:sqlite";
import { backup } from "node:sqlite";
import { openSqlite } from "./sqlite.js";
import type { RunRecord } from "@video/workflow";
import type { Lesson } from "@video/learn";
import type { BacklogEntry, BacklogStore } from "./backlog-store.js";
import type { MergeDocument } from "./backlog-patch.js";
import type { AnalyticsSnapshot } from "./channel-analytics-analysis.js";
import { isShortTitle, laneOf, langOf } from "./channel-analytics-analysis.js";
import { publishRefOf } from "./publish-ref.js";

/**
 * `data/factory.db` — the SQLite home for the backlog store and the
 * analysis data (design: `docs/plans/2026-12-11-backlog-analytics-db-design.md`).
 *
 * This module is the DATABASE SIDE of the backlog, not a replacement for
 * `backlog-store.ts` yet: phase 1 lands the store, the import and the
 * verification first, so the existing YAML read/write path keeps working
 * unchanged while the data becomes queryable. Phase 2 flips the truth.
 *
 * Three rules the rest of the codebase depends on:
 *
 *  - **An entry's JSON payload is authoritative.** `ideas.payload` holds
 *    the whole entry, so a round trip through the DB is lossless even
 *    when a field is added to `BacklogEntry` tomorrow. The typed columns
 *    beside it exist for SQL, not for reading back.
 *  - **The nested maps are fact tables.** `progress`, `publish` and
 *    `links` are per-lane/per-stage facts, so "which idea was published
 *    where" is a query, not a JSON scan.
 *  - **A missing DB is an error, never an empty store.** YAML's
 *    "missing file reads as empty" is safe when the file is the source of
 *    truth. Here it would silently drop 148 ideas — so `openBacklogDb`
 *    throws unless the caller asks to create it.
 *
 * Engine: `node:sqlite` (built into Node; unflagged from 23.4, behind
 * `--experimental-sqlite` on 22.5–23.3). No new dependency.
 */

export const BACKLOG_DB_DIR = "data";
export const BACKLOG_DB_FILE = "factory.db";

/** Bump when the DDL changes; `migrateBacklogDb` walks the steps up. */
export const BACKLOG_DB_SCHEMA_VERSION = 3;

/** The store schema the exported YAML keeps — the export must stay
 *  readable by every tool that reads `backlog.yaml` today. */
export const MIRROR_DIGEST_KEY = "backlog_yaml_sha256";

export const EXPORTED_STORE_SCHEMA = "backlog/1";

export class BacklogDbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BacklogDbError";
  }
}

export function backlogDbPath(repoRoot: string): string {
  return path.join(repoRoot, BACKLOG_DB_DIR, BACKLOG_DB_FILE);
}

/** Open the database, creating it when asked. A missing file without
 *  `create` is an error, never an empty store (see the module header).
 *  `rebuild` replaces a database that cannot be opened — the database is
 *  a mirror in this phase, and `video db import` can rebuild it from the
 *  tracked sources. */
export function openBacklogDb(
  repoRoot: string,
  opts: { create?: boolean; rebuild?: boolean } = {},
): DatabaseSync {
  const file = backlogDbPath(repoRoot);
  if (!existsSync(file) && opts.create !== true) {
    throw new BacklogDbError(
      `no database at ${file} — run \`video db restore <export>\` to rebuild it`,
    );
  }
  if (opts.create === true) {
    mkdirSync(path.dirname(file), { recursive: true });
  }
  try {
    return openAndMigrate(file);
  } catch (err) {
    if (opts.rebuild !== true) throw err;
    rmSync(file, { force: true });
    return openAndMigrate(file);
  }
}

function openAndMigrate(file: string): DatabaseSync {
  const db = openSqlite(file);
  // WAL keeps a reader from blocking the writer; the busy timeout turns
  // "database is locked" into a short wait instead of an error.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  try {
    migrateBacklogDb(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** The DDL. Every statement is `IF NOT EXISTS`, so migrating an existing
 *  database is a no-op and the version table says which shape it has. */
export function migrateBacklogDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ideas (
      id TEXT PRIMARY KEY,
      ordinal INTEGER,
      topic TEXT NOT NULL,
      status TEXT NOT NULL,
      project TEXT,
      source TEXT,
      created TEXT,
      judge_score INTEGER,
      judge_rank INTEGER,
      judge_eligible INTEGER,
      judged_at TEXT,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ideas_status ON ideas(status);
    CREATE INDEX IF NOT EXISTS ideas_project ON ideas(project);
    CREATE INDEX IF NOT EXISTS ideas_judge_score ON ideas(judge_score);

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idea_events (
      idea_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (idea_id, stage, at)
    );
    CREATE INDEX IF NOT EXISTS idea_events_stage ON idea_events(stage);

    CREATE TABLE IF NOT EXISTS publish_receipts (
      idea_id TEXT NOT NULL,
      lane TEXT NOT NULL,
      title TEXT,
      description TEXT,
      topics TEXT,
      duration_sec REAL,
      width INTEGER,
      height INTEGER,
      collection TEXT,
      visible INTEGER,
      source TEXT,
      published_at TEXT,
      payload TEXT,
      PRIMARY KEY (idea_id, lane)
    );

    CREATE TABLE IF NOT EXISTS links (
      idea_id TEXT NOT NULL,
      lane TEXT NOT NULL,
      url TEXT NOT NULL,
      -- The platform's own video id: the key that joins an idea to a
      -- row in videos. NULL when the link carries no id (a wechat
      -- short link); the gap is countable, never silent.
      platform TEXT,
      video_id TEXT,
      PRIMARY KEY (idea_id, lane)
    );

    CREATE TABLE IF NOT EXISTS videos (
      platform TEXT NOT NULL,
      video_id TEXT NOT NULL,
      title TEXT,
      duration_sec REAL,
      published_at TEXT,
      lane TEXT,
      lang TEXT,
      is_short INTEGER,
      PRIMARY KEY (platform, video_id)
    );

    CREATE TABLE IF NOT EXISTS video_metrics (
      platform TEXT NOT NULL,
      video_id TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      views INTEGER,
      likes INTEGER,
      comments INTEGER,
      coins INTEGER,
      favorites INTEGER,
      shares INTEGER,
      danmaku INTEGER,
      retention_pct REAL,
      subscribers_gained INTEGER,
      PRIMARY KEY (platform, video_id, observed_at)
    );
    CREATE INDEX IF NOT EXISTS video_metrics_observed ON video_metrics(observed_at);

    CREATE TABLE IF NOT EXISTS judge_runs (
      run_id TEXT PRIMARY KEY,
      schema TEXT,
      fingerprint TEXT,
      provider TEXT,
      created TEXT
    );

    CREATE TABLE IF NOT EXISTS judge_rankings (
      run_id TEXT NOT NULL,
      idea_id TEXT NOT NULL,
      rank INTEGER,
      eligible INTEGER,
      score INTEGER,
      reason TEXT,
      panel TEXT,
      payload TEXT,
      PRIMARY KEY (run_id, idea_id)
    );

    CREATE TABLE IF NOT EXISTS lessons (
      id TEXT PRIMARY KEY,
      scope TEXT,
      statement TEXT,
      seen_count INTEGER,
      first_seen_at TEXT,
      last_seen_at TEXT,
      high_confidence INTEGER,
      payload TEXT
    );

    CREATE TABLE IF NOT EXISTS run_steps (
      run_id TEXT PRIMARY KEY,
      project TEXT,
      stage TEXT,
      status TEXT,
      actor TEXT,
      tool TEXT,
      created_at TEXT,
      duration_ms INTEGER,
      provider TEXT,
      model TEXT,
      tokens_input INTEGER,
      tokens_output INTEGER,
      estimated_cost_usd REAL,
      payload TEXT
    );
    CREATE INDEX IF NOT EXISTS run_steps_project ON run_steps(project);
    CREATE INDEX IF NOT EXISTS run_steps_stage ON run_steps(stage);
  `);

  // v1 → v2: the entries keep their file order, so the mirror serves the
  // same order the YAML does. A database created before this column
  // gets it here, once.
  const columns = db
    .prepare("PRAGMA table_info(ideas)")
    .all()
    .map((row) => String(row["name"]));
  if (!columns.includes("ordinal")) {
    db.exec("ALTER TABLE ideas ADD COLUMN ordinal INTEGER");
  }

  // v2 → v3: `links` learns the platform's own video id, so an idea
  // joins to its published video. A database created before these
  // columns gets them here, once, and the existing rows are backfilled
  // from the URLs they already carry.
  const linkColumns = db
    .prepare("PRAGMA table_info(links)")
    .all()
    .map((row) => String(row["name"]));
  if (!linkColumns.includes("platform")) {
    db.exec("ALTER TABLE links ADD COLUMN platform TEXT");
  }
  if (!linkColumns.includes("video_id")) {
    db.exec("ALTER TABLE links ADD COLUMN video_id TEXT");
  }
  // Rows written before these columns existed carry no id. Fill them
  // from what the row already carries — the URL, and the publish
  // receipt for the same lane. Filling only the gaps keeps this
  // idempotent and cheap: a row that already knows its id is left
  // alone.
  backfillLinkIds(db);

  const row = db.prepare("SELECT version FROM schema_version").get();
  if (row === undefined) {
    db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(
      BACKLOG_DB_SCHEMA_VERSION,
    );
  } else if (Number(row["version"]) < BACKLOG_DB_SCHEMA_VERSION) {
    db.prepare("UPDATE schema_version SET version = ?").run(
      BACKLOG_DB_SCHEMA_VERSION,
    );
  }
}

/**
 * Give every link the platform's own video id, derived from what the
 * row already carries: the URL, and the publish receipt for the same
 * lane.
 *
 * The URL resolves youtube, bilibili and douyin ids. A wechat link is
 * a short share code and carries none — the platform's own id lives
 * in the publish receipt, which recorded it at publish time.
 *
 * Only the gaps are filled, so re-running this changes nothing: a row
 * that already knows its id keeps it, and a row whose id cannot be
 * derived keeps NULL — the gap stays countable rather than guessed.
 */
function backfillLinkIds(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT l.idea_id AS idea_id, l.lane AS lane, l.url AS url,
              l.platform AS platform, l.video_id AS video_id,
              json_extract(r.payload, '$.videoId') AS receipt_video_id
       FROM links l
       LEFT JOIN publish_receipts r
         ON r.idea_id = l.idea_id AND r.lane = l.lane
       WHERE l.platform IS NULL OR l.video_id IS NULL`,
    )
    .all();
  const update = db.prepare(
    "UPDATE links SET platform = ?, video_id = ? WHERE idea_id = ? AND lane = ?",
  );
  for (const row of rows) {
    const url = typeof row["url"] === "string" ? row["url"] : "";
    const ref = publishRefOf(url);
    const receiptId = row["receipt_video_id"];
    update.run(
      ref?.platform ??
        (typeof row["platform"] === "string" ? row["platform"] : null),
      ref?.videoId ??
        (typeof receiptId === "string" && receiptId !== "" ? receiptId : null),
      String(row["idea_id"]),
      String(row["lane"]),
    );
  }
}

/** A value the database keeps about itself — which file digest it
 *  mirrors, for instance. */
export function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  if (row === undefined) return undefined;
  return typeof row["value"] === "string" ? row["value"] : undefined;
}

export function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/** A row comes back as `Record<string, SQLOutputValue>` — narrow the
 *  column at the boundary instead of casting the row. */
function rowText(
  row: Record<string, SQLOutputValue>,
  key: string,
): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

/** The entry as JSON — the authoritative copy in `ideas.payload`. */
function entryPayload(entry: BacklogEntry): string {
  return JSON.stringify(entry);
}

/** The statement that writes one entry's row: the columns the queries
 *  read beside the payload. */
function ideaRowWriter(db: DatabaseSync): StatementSync {
  return db.prepare(`
    INSERT INTO ideas
      (id, ordinal, topic, status, project, source, created,
       judge_score, judge_rank, judge_eligible, judged_at, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      ordinal = excluded.ordinal,
      topic = excluded.topic,
      status = excluded.status,
      project = excluded.project,
      source = excluded.source,
      created = excluded.created,
      judge_score = excluded.judge_score,
      judge_rank = excluded.judge_rank,
      judge_eligible = excluded.judge_eligible,
      judged_at = excluded.judged_at,
      payload = excluded.payload
  `);
}

/** The statements that write the nested maps of one entry: the stage
 *  receipts, the publish receipts and the links. */
interface ChildWriters {
  clearEvents: StatementSync;
  writeEvent: StatementSync;
  clearReceipts: StatementSync;
  writeReceipt: StatementSync;
  clearLinks: StatementSync;
  writeLink: StatementSync;
}

function childWriters(db: DatabaseSync): ChildWriters {
  return {
    clearEvents: db.prepare("DELETE FROM idea_events WHERE idea_id = ?"),
    writeEvent: db.prepare(
      "INSERT OR IGNORE INTO idea_events (idea_id, stage, at) VALUES (?, ?, ?)",
    ),
    clearReceipts: db.prepare("DELETE FROM publish_receipts WHERE idea_id = ?"),
    writeReceipt: db.prepare(`
      INSERT INTO publish_receipts
        (idea_id, lane, title, description, topics, duration_sec, width, height,
         collection, visible, source, published_at, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    clearLinks: db.prepare("DELETE FROM links WHERE idea_id = ?"),
    writeLink: db.prepare(
      "INSERT INTO links (idea_id, lane, url, platform, video_id) VALUES (?, ?, ?, ?, ?)",
    ),
  };
}

/** Write one entry's row: the columns beside the payload, and the
 *  payload itself — the authoritative copy of the entry. */
function writeIdeaRow(
  row: StatementSync,
  entry: BacklogEntry,
  ordinal: number,
  payload: string,
): void {
  row.run(
    entry.id,
    ordinal,
    entry.topic,
    entry.status,
    entry.project ?? null,
    entry.source ?? null,
    entry.created,
    entry.judge?.score ?? null,
    entry.judge?.rank ?? null,
    entry.judge?.eligible === true ? 1 : null,
    entry.judge?.judged_at ?? null,
    payload,
  );
}

/** The nested maps as the database keeps them. They are rewritten whole:
 *  they are small, and a receipt map with one key removed must not leave
 *  a stale row. */
function writeChildRows(writers: ChildWriters, entry: BacklogEntry): void {
  writers.clearEvents.run(entry.id);
  for (const [stage, at] of Object.entries(entry.progress ?? {})) {
    writers.writeEvent.run(entry.id, stage, at);
  }
  writers.clearReceipts.run(entry.id);
  for (const [lane, receipt] of Object.entries(entry.publish ?? {})) {
    writers.writeReceipt.run(
      entry.id,
      lane,
      receipt.title,
      receipt.description ?? null,
      receipt.topics === undefined ? null : JSON.stringify(receipt.topics),
      receipt.durationSec ?? null,
      receipt.width ?? null,
      receipt.height ?? null,
      receipt.collection ?? null,
      receipt.visible ?? null,
      receipt.source ?? null,
      receipt.publishedAt ?? null,
      JSON.stringify(receipt),
    );
  }
  writers.clearLinks.run(entry.id);
  for (const [lane, url] of Object.entries(entry.links ?? {})) {
    const ref = publishRefOf(url);
    // A wechat link is a short share code and carries no platform
    // id; the publish receipt for the same lane does. One fact,
    // one home: the receipt is where the publisher recorded it.
    const receipt = entry.publish?.[lane];
    writers.writeLink.run(
      entry.id,
      lane,
      url,
      ref?.platform ?? null,
      ref?.videoId ?? receipt?.videoId ?? null,
    );
  }
}

/** Write the entries, touching only the rows whose payload changed.
 *  Unchanged entries are left alone so a re-import is a no-op and the
 *  write does not churn the file. Entries that are gone from the list
 *  are pruned: the list IS the store, not a patch to it.
 *
 *  This is the AUTHORITATIVE write: the list is the whole store, so a
 *  row is replaced, not merged. The incremental write — one writer's
 *  changed fields — is `patchIdeas`. */
export function upsertIdeas(
  db: DatabaseSync,
  entries: BacklogEntry[],
  yamlDigest?: string,
): { written: number; unchanged: number } {
  const select = db.prepare("SELECT payload, ordinal FROM ideas WHERE id = ?");
  const write = ideaRowWriter(db);
  const children = childWriters(db);
  const prune = db.prepare("DELETE FROM ideas WHERE id = ?");

  let written = 0;
  let unchanged = 0;
  const keep = new Set(entries.map((entry) => entry.id));
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [ordinal, entry] of entries.entries()) {
      const payload = entryPayload(entry);
      const existing = select.get(entry.id);
      // The ordinal is part of the comparison: a database created before
      // the column existed has NULL there, and those rows must be
      // rewritten once or the mirror would serve the entries in id order
      // instead of the file's order.
      const sameOrdinal =
        existing !== undefined && Number(existing["ordinal"] ?? -1) === ordinal;
      if (
        existing !== undefined &&
        rowText(existing, "payload") === payload &&
        sameOrdinal
      ) {
        unchanged += 1;
        continue;
      }
      writeIdeaRow(write, entry, ordinal, payload);
      writeChildRows(children, entry);
      written += 1;
    }
    // The list is the store: entries that left it are gone, receipts and
    // all.
    let pruned = false;
    for (const row of db.prepare("SELECT id FROM ideas").all()) {
      const id = String(row["id"]);
      if (keep.has(id)) continue;
      prune.run(id);
      pruned = true;
      children.clearEvents.run(id);
      children.clearReceipts.run(id);
      children.clearLinks.run(id);
    }
    if (yamlDigest !== undefined) {
      if (readMeta(db, MIRROR_DIGEST_KEY) !== yamlDigest) {
        writeMeta(db, MIRROR_DIGEST_KEY, yamlDigest);
      }
    } else if (written > 0 || pruned) {
      db.prepare("DELETE FROM meta WHERE key = ?").run(MIRROR_DIGEST_KEY);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { written, unchanged };
}

/** A field-level change for one entry: the fields this writer touched,
 *  as an RFC 7396 merge document, and the entry's place in the store. */
export interface IdeaPatch {
  /** the entry */
  id: string;
  /** the fields this writer changed — an RFC 7396 merge document */
  fields: MergeDocument;
  /** the entry's place in the store — the end of the list when it is
   *  not given (the entry is new) */
  ordinal?: number | undefined;
}

/** Apply field-level changes to the rows.
 *
 *  Each document merges into the row's payload (SQLite's `json_patch`,
 *  which is RFC 7396), so two writers that changed different fields of
 *  the same entry both survive: the second write carries only its own
 *  field, and the merge leaves the first writer's field alone. A field
 *  set to `null` in a document is removed.
 *
 *  The rows this writer did not touch are left alone: the mirror is a
 *  copy of the store, and a writer that changed one entry has no news
 *  about the others. */
export function patchIdeas(
  db: DatabaseSync,
  patches: IdeaPatch[],
): { written: number; unchanged: number } {
  if (patches.length === 0) return { written: 0, unchanged: 0 };
  const select = db.prepare("SELECT payload, ordinal FROM ideas WHERE id = ?");
  const merge = db.prepare(
    "SELECT json_patch(payload, ?) AS merged FROM ideas WHERE id = ?",
  );
  const mergeIntoNothing = db.prepare("SELECT json_patch('{}', ?) AS merged");
  const write = ideaRowWriter(db);
  const children = childWriters(db);

  let written = 0;
  let unchanged = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const patch of patches) {
      const document = JSON.stringify(patch.fields);
      const existing = select.get(patch.id);
      const mergedRow =
        existing === undefined
          ? mergeIntoNothing.get(document)
          : merge.get(document, patch.id);
      const merged = rowText(mergedRow ?? {}, "merged") ?? "{}";
      const entry = JSON.parse(merged) as BacklogEntry;
      // An entry without a place of its own goes to the end of the
      // list: the database keeps the order it has.
      const ordinal =
        patch.ordinal ??
        Number(
          db
            .prepare("SELECT coalesce(max(ordinal), -1) + 1 AS next FROM ideas")
            .get()?.["next"] ?? 0,
        );
      // The ordinal is part of the comparison: a row without one must be
      // rewritten once or the mirror would serve the entries in id order
      // instead of the file's order.
      const sameOrdinal =
        existing !== undefined && Number(existing["ordinal"] ?? -1) === ordinal;
      if (
        existing !== undefined &&
        rowText(existing, "payload") === merged &&
        sameOrdinal
      ) {
        unchanged += 1;
        continue;
      }
      writeIdeaRow(write, entry, ordinal, merged);
      writeChildRows(children, entry);
      written += 1;
    }
    if (written > 0) {
      // The file is still the source in this phase: the mirror must
      // catch up on the next read rather than claim it is in sync.
      db.prepare("DELETE FROM meta WHERE key = ?").run(MIRROR_DIGEST_KEY);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { written, unchanged };
}

/** Drop the entries that left the store, receipts and all. */
export function removeIdeas(db: DatabaseSync, ids: string[]): number {
  if (ids.length === 0) return 0;
  const drop = db.prepare("DELETE FROM ideas WHERE id = ?");
  const children = childWriters(db);
  let removed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of ids) {
      drop.run(id);
      children.clearEvents.run(id);
      children.clearReceipts.run(id);
      children.clearLinks.run(id);
      removed += 1;
    }
    db.prepare("DELETE FROM meta WHERE key = ?").run(MIRROR_DIGEST_KEY);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return removed;
}

/** Drop the rows the store no longer lists. The list is the store: an
 *  entry that left it is gone, receipts and all. */
export function pruneIdeas(db: DatabaseSync, keep: Set<string>): number {
  const drop = db.prepare("DELETE FROM ideas WHERE id = ?");
  const children = childWriters(db);
  let pruned = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of db.prepare("SELECT id FROM ideas").all()) {
      const id = String(row["id"]);
      if (keep.has(id)) continue;
      drop.run(id);
      children.clearEvents.run(id);
      children.clearReceipts.run(id);
      children.clearLinks.run(id);
      pruned += 1;
    }
    if (pruned > 0) {
      db.prepare("DELETE FROM meta WHERE key = ?").run(MIRROR_DIGEST_KEY);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return pruned;
}

/** Every entry, in the order the file keeps them. */
export function readIdeas(db: DatabaseSync): BacklogEntry[] {
  const rows = db
    .prepare(
      "SELECT payload FROM ideas ORDER BY COALESCE(ordinal, 2147483647), id",
    )
    .all();
  return rows.map((row) => {
    const payload = rowText(row, "payload") ?? "{}";
    // The payload is JSON this module wrote; it round-trips the entry.
    const entry = JSON.parse(payload) as BacklogEntry;
    return entry;
  });
}

/** Whether every row carries its place in the file. A database created
 *  before the ordinal column existed answers no — and its rows must not
 *  be served in id order while the file lists them differently. */
export function ideasCarryOrder(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT count(*) AS n FROM ideas WHERE ordinal IS NULL")
    .get();
  const missing = Number(row?.["n"] ?? 0);
  return missing === 0;
}

/** The store as the YAML export would look — the shape every reader of
 *  `backlog.yaml` expects. */
export function exportStore(db: DatabaseSync): BacklogStore {
  return { schema: EXPORTED_STORE_SCHEMA, ideas: readIdeas(db) };
}

/** How a row of each table is named. The key is what makes two rows
 *  the same row: the sources on disk and the database must name the
 *  same facts the same way, or the two drift apart quietly. */
export interface TableShape {
  /** the columns that make a row what it is */
  columns: string[];
  /** the row's key */
  key: (row: Record<string, unknown>) => string;
}

/** The tables the sources on disk own, and how their rows are named.
 *  The `ideas` table is not here: it is compared by its payload, not
 *  by its key. */
export const SOURCE_TABLES: Record<string, TableShape> = {
  idea_events: {
    columns: ["idea_id", "stage", "at"],
    key: (row) => `${row["idea_id"]}|${row["stage"]}|${row["at"]}`,
  },
  publish_receipts: {
    columns: ["idea_id", "lane"],
    key: (row) => `${row["idea_id"]}|${row["lane"]}`,
  },
  links: {
    columns: ["idea_id", "lane"],
    key: (row) => `${row["idea_id"]}|${row["lane"]}`,
  },
  videos: {
    columns: ["platform", "video_id"],
    key: (row) => `${row["platform"]}|${row["video_id"]}`,
  },
  video_metrics: {
    columns: ["platform", "video_id", "observed_at"],
    key: (row) => `${row["platform"]}|${row["video_id"]}|${row["observed_at"]}`,
  },
  judge_runs: {
    columns: ["run_id"],
    key: (row) => String(row["run_id"]),
  },
  judge_rankings: {
    columns: ["run_id", "idea_id"],
    key: (row) => `${row["run_id"]}|${row["idea_id"]}`,
  },
  lessons: {
    columns: ["id"],
    key: (row) => String(row["id"]),
  },
  run_steps: {
    columns: ["run_id"],
    key: (row) => String(row["run_id"]),
  },
};

/** Every row of a table, keyed by what makes it the same row. */
export function tableRows(
  db: DatabaseSync,
  table: string,
): Map<string, Record<string, unknown>> {
  const shape = SOURCE_TABLES[table];
  if (shape === undefined) {
    throw new BacklogDbError(`no row shape for table ${table}`);
  }
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of db
    .prepare(`SELECT ${shape.columns.join(", ")} FROM ${table}`)
    .all()) {
    rows.set(shape.key(row), row);
  }
  return rows;
}

/** Drop the rows the sources no longer name. The database is a mirror
 *  of what is on disk: a source that is gone takes its rows with it.
 *  Returns how many rows went. */
export function pruneTable(
  db: DatabaseSync,
  table: string,
  expected: Set<string>,
): number {
  const shape = SOURCE_TABLES[table];
  if (shape === undefined) {
    throw new BacklogDbError(`no row shape for table ${table}`);
  }
  const present = tableRows(db, table);
  const stale = [...present.keys()].filter((key) => !expected.has(key));
  if (stale.length === 0) return 0;
  const where = shape.columns.map((column) => `${column} = ?`).join(" AND ");
  const drop = db.prepare(`DELETE FROM ${table} WHERE ${where}`);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const key of stale) {
      const row = present.get(key)!;
      drop.run(
        ...shape.columns.map(
          (column) => (row[column] ?? null) as SQLInputValue,
        ),
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return stale.length;
}

/** The drift between a table and what the sources name: the rows the
 *  sources have and the table does not, and the rows the table has
 *  and the sources do not. */
export function verifyTable(
  db: DatabaseSync,
  table: string,
  expected: Set<string>,
): string[] {
  const present = tableRows(db, table);
  const drift: string[] = [];
  let missing = 0;
  let extra = 0;
  for (const key of expected) {
    if (present.has(key)) continue;
    missing += 1;
    if (drift.length < 5) drift.push(`${table}: missing in db: ${key}`);
  }
  for (const key of present.keys()) {
    if (expected.has(key)) continue;
    extra += 1;
    if (drift.length < 5) drift.push(`${table}: only in db: ${key}`);
  }
  const rest = missing + extra - drift.length;
  if (rest > 0) {
    drift.push(
      `${table}: ${missing} row(s) missing in db, ${extra} row(s) only in db`,
    );
  }
  return drift;
}

/** The drift in every table the sources own. A table the sources say
 *  nothing about is empty in the database — that is what "the sources
 *  are the truth" means for a table whose source file is gone. */
export function verifyTables(
  db: DatabaseSync,
  expected: Map<string, Set<string>>,
): string[] {
  const drift: string[] = [];
  for (const table of Object.keys(SOURCE_TABLES)) {
    drift.push(
      ...verifyTable(db, table, expected.get(table) ?? new Set<string>()),
    );
  }
  return drift;
}

/** Drop the rows the sources no longer name, table by table. The
 *  database is a mirror of what is on disk: a source that is gone
 *  takes its rows with it. */
export function pruneTables(
  db: DatabaseSync,
  expected: Map<string, Set<string>>,
): { table: string; dropped: number }[] {
  const dropped: { table: string; dropped: number }[] = [];
  for (const table of Object.keys(SOURCE_TABLES)) {
    const count = pruneTable(
      db,
      table,
      expected.get(table) ?? new Set<string>(),
    );
    if (count > 0) dropped.push({ table, dropped: count });
  }
  return dropped;
}

/** The key a row of a table is known by — the same key the database
 *  names it by, so the sources and the database cannot disagree about
 *  what makes a row the same row. */
export function tableKey(table: string, row: Record<string, unknown>): string {
  const shape = SOURCE_TABLES[table];
  if (shape === undefined) {
    throw new BacklogDbError(`no row shape for table ${table}`);
  }
  return shape.key(row);
}

/** The drift between what the DB holds and what the store on disk says.
 *  An empty array means the two agree. Differences are reported, never
 *  repaired — the DB wins, and the operator decides. */
export function verifyStore(db: DatabaseSync, store: BacklogStore): string[] {
  const drift: string[] = [];
  const inDb = new Map(readIdeas(db).map((entry) => [entry.id, entry]));
  const inStore = new Map(store.ideas.map((entry) => [entry.id, entry]));
  for (const [id, entry] of inStore) {
    const mirrored = inDb.get(id);
    if (mirrored === undefined) {
      drift.push(`missing in db: ${id}`);
      continue;
    }
    if (entryPayload(mirrored) !== entryPayload(entry)) {
      drift.push(`differs: ${id}`);
    }
  }
  for (const id of inDb.keys()) {
    if (!inStore.has(id)) {
      drift.push(`only in db: ${id}`);
    }
  }
  return drift;
}

/** One analytics snapshot into the time series: the video dimensions go
 *  to `videos`, every counter becomes one observation row stamped with
 *  the snapshot's date. Re-importing the same snapshot replaces that
 *  day's rows instead of doubling them. A snapshot may list the same
 *  video twice (the platform listing repeats it) — the day's last row
 *  wins, because the counters are cumulative. */
export function importAnalyticsSnapshot(
  db: DatabaseSync,
  snapshot: AnalyticsSnapshot,
  observedAt: string,
): { videos: number; metrics: number } {
  const writeVideo = db.prepare(`
    INSERT INTO videos
      (platform, video_id, title, duration_sec, published_at, lane, lang, is_short)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, video_id) DO UPDATE SET
      title = excluded.title,
      duration_sec = excluded.duration_sec,
      published_at = excluded.published_at,
      lane = excluded.lane,
      lang = excluded.lang,
      is_short = excluded.is_short
  `);
  const clearMetrics = db.prepare(
    "DELETE FROM video_metrics WHERE platform = ? AND video_id = ? AND observed_at = ?",
  );
  const writeMetric = db.prepare(`
    INSERT INTO video_metrics
      (platform, video_id, observed_at, views, likes, comments, coins,
       favorites, shares, danmaku, retention_pct, subscribers_gained)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let videos = 0;
  let metrics = 0;
  db.exec("BEGIN");
  try {
    for (const row of snapshot.rows) {
      writeVideo.run(
        row.platform,
        row.id,
        row.title,
        row.durationSec,
        row.publishedAt,
        laneOf(row.title),
        langOf(row.title),
        isShortTitle(row.title) ? 1 : 0,
      );
      clearMetrics.run(row.platform, row.id, observedAt);
      writeMetric.run(
        row.platform,
        row.id,
        observedAt,
        row.views,
        row.likes,
        row.comments,
        row.coins ?? null,
        row.favorites ?? null,
        row.shares ?? null,
        row.danmaku ?? null,
        row.retentionPct ?? null,
        row.subscribersGained ?? null,
      );
      videos += 1;
      metrics += 1;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { videos, metrics };
}

/** The lessons store into the DB. */
export function importLessons(db: DatabaseSync, lessons: Lesson[]): number {
  const write = db.prepare(`
    INSERT INTO lessons
      (id, scope, statement, seen_count, first_seen_at, last_seen_at,
       high_confidence, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      scope = excluded.scope,
      statement = excluded.statement,
      seen_count = excluded.seen_count,
      first_seen_at = excluded.first_seen_at,
      last_seen_at = excluded.last_seen_at,
      high_confidence = excluded.high_confidence,
      payload = excluded.payload
  `);
  db.exec("BEGIN");
  try {
    for (const lesson of lessons) {
      write.run(
        lesson.id,
        lesson.scope,
        lesson.statement,
        lesson.seenCount,
        lesson.firstSeenAt,
        lesson.lastSeenAt,
        lesson.highConfidence === true ? 1 : null,
        JSON.stringify(lesson),
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return lessons.length;
}

/** The run logs into `run_steps`. `run_id` is the primary key, so the
 *  same log imported twice lands on the same row. */
export function importRunRecords(
  db: DatabaseSync,
  records: RunRecord[],
  project: string,
): number {
  const write = db.prepare(`
    INSERT INTO run_steps
      (run_id, project, stage, status, actor, tool, created_at, duration_ms,
       provider, model, tokens_input, tokens_output, estimated_cost_usd, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      project = excluded.project,
      stage = excluded.stage,
      status = excluded.status,
      actor = excluded.actor,
      tool = excluded.tool,
      created_at = excluded.created_at,
      duration_ms = excluded.duration_ms,
      provider = excluded.provider,
      model = excluded.model,
      tokens_input = excluded.tokens_input,
      tokens_output = excluded.tokens_output,
      estimated_cost_usd = excluded.estimated_cost_usd,
      payload = excluded.payload
    WHERE run_steps.project IS NOT excluded.project
       OR run_steps.payload IS NOT excluded.payload
  `);
  db.exec("BEGIN");
  try {
    for (const record of records) {
      write.run(
        record.run_id,
        project,
        record.stage,
        record.status,
        record.actor,
        record.tool,
        record.created_at,
        record.duration_ms ?? null,
        record.provider ?? null,
        record.model ?? null,
        record.tokens?.input ?? null,
        record.tokens?.output ?? null,
        record.estimated_cost_usd ?? null,
        JSON.stringify(record),
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return records.length;
}

/** One judge run and its ranking. The caller names the run: the panel
 *  cache and the legacy cache can share a timestamp, and the name keeps
 *  them apart. */
export function importJudgeRun(
  db: DatabaseSync,
  runId: string,
  record: {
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
  },
): number {
  const writeRun = db.prepare(`
    INSERT INTO judge_runs (run_id, schema, fingerprint, provider, created)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      schema = excluded.schema,
      fingerprint = excluded.fingerprint,
      provider = excluded.provider,
      created = excluded.created
  `);
  const writeRanking = db.prepare(`
    INSERT INTO judge_rankings
      (run_id, idea_id, rank, eligible, score, reason, panel, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, idea_id) DO UPDATE SET
      rank = excluded.rank,
      eligible = excluded.eligible,
      score = excluded.score,
      reason = excluded.reason,
      panel = excluded.panel,
      payload = excluded.payload
  `);
  db.exec("BEGIN");
  try {
    writeRun.run(
      runId,
      record.schema,
      record.fingerprint,
      record.provider,
      record.created,
    );
    for (const rank of record.ranking ?? []) {
      writeRanking.run(
        runId,
        rank.id,
        rank.rank,
        rank.eligible === true ? 1 : null,
        rank.score ?? null,
        rank.reason,
        rank.panel === undefined ? null : JSON.stringify(rank.panel),
        JSON.stringify(rank),
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return (record.ranking ?? []).length;
}

/** Row counts per table — what `video db stats` prints. Every table the
 *  export carries is counted, so the counts add up to the export's
 *  lines. */
export function tableCounts(db: DatabaseSync): Record<string, number> {
  const tables = [
    "ideas",
    "idea_events",
    "publish_receipts",
    "links",
    "videos",
    "video_metrics",
    "judge_runs",
    "judge_rankings",
    "lessons",
    "run_steps",
    "meta",
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get();
    const count = row?.["n"];
    counts[table] = typeof count === "number" ? count : 0;
  }
  return counts;
}

/** The tables the export carries, in the order it writes them. The
 *  `ideas` come first and in the store's order: the export is read by
 *  people as often as by machines. */
const EXPORT_TABLES = [
  "ideas",
  "idea_events",
  "publish_receipts",
  "links",
  "videos",
  "video_metrics",
  "judge_runs",
  "judge_rankings",
  "lessons",
  "run_steps",
  "meta",
];

/** Every row of the database, one JSON object per line: the table
 *  named, the row's columns as they are. A diff reads it, a grep
 *  finds things in it, and a restore puts it back. */
export function exportRows(db: DatabaseSync): string[] {
  const lines: string[] = [];
  for (const table of EXPORT_TABLES) {
    const order = table === "ideas" ? " ORDER BY ordinal, id" : "";
    for (const row of db.prepare(`SELECT * FROM ${table}${order}`).all()) {
      lines.push(JSON.stringify({ table, row }));
    }
  }
  return lines;
}

/** Export exactly the mirror manifest's tables, with exactly its
 *  columns — the mirror accepts no others, so the manifest, not
 *  `SELECT *`, decides the shape. One JSON object per line, the
 *  manifest's table key named, ordered by the key columns so the same
 *  database always yields the same body. */
export function exportManifestRows(
  db: DatabaseSync,
  tables: Record<string, { source: string; columns: string[]; key: string[] }>,
): string[] {
  const lines: string[] = [];
  for (const [key, spec] of Object.entries(tables)) {
    const order = spec.key.length > 0 ? ` ORDER BY ${spec.key.join(", ")}` : "";
    const rows = db
      .prepare(
        `SELECT ${spec.columns.map((c) => `"${c}"`).join(", ")} FROM "${spec.source}"${order}`,
      )
      .all();
    for (const row of rows) {
      lines.push(JSON.stringify({ table: key, row }));
    }
  }
  return lines;
}

/** Rebuild a database from an export: one JSON object per line, the
 *  table named, the row's columns as they are. Returns how many rows
 *  went in. */
export function restoreRows(db: DatabaseSync, lines: string[]): number {
  let written = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const line of lines) {
      const parsed = JSON.parse(line) as {
        table?: unknown;
        row?: Record<string, unknown>;
      };
      const table = parsed.table;
      const row = parsed.row;
      if (
        typeof table !== "string" ||
        typeof row !== "object" ||
        row === null
      ) {
        throw new BacklogDbError(`not an export line: ${line.slice(0, 80)}`);
      }
      const columns = Object.keys(row);
      const placeholders = columns.map(() => "?").join(", ");
      db.prepare(
        `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`,
      ).run(...columns.map((column) => (row[column] ?? null) as SQLInputValue));
      written += 1;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return written;
}

/** A copy of the database that stands on its own: the snapshot is
 *  taken while other processes may be writing. */
export async function backupDatabase(
  db: DatabaseSync,
  file: string,
): Promise<void> {
  await backup(db, file);
}

/** The publish receipts of one idea — the query the YAML could not do. */
export function publishReceiptsOf(
  db: DatabaseSync,
  ideaId: string,
): {
  lane: string;
  title: string | undefined;
  publishedAt: string | undefined;
}[] {
  return db
    .prepare(
      "SELECT lane, title, published_at FROM publish_receipts WHERE idea_id = ? ORDER BY lane",
    )
    .all(ideaId)
    .map((row) => ({
      lane: rowText(row, "lane") ?? "",
      title: rowText(row, "title"),
      publishedAt: rowText(row, "published_at"),
    }));
}

/** One row of the channel's record: a platform and a lane, how many
 *  films it has and what those films did. */
export interface EvidenceRow {
  /** the platform the films went to */
  platform: string;
  /** the lane the channel files them under */
  lane: string;
  /** how many films it has */
  films: number;
  /** the average views of the latest observation day */
  avgViews: number;
  /** the average likes of the latest observation day */
  avgLikes: number;
  /** how many of them are short-form */
  shorts: number;
}

/** What the channel has already done, as rows: platform × lane, with
 *  the counts and the averages of the latest observation day.
 *
 *  This is the judge's evidence. The row count is set by the models,
 *  not by a report's character budget — a report cut to 6,000
 *  characters loses the tail of the story; a row set cannot. */
export function evidenceRows(db: DatabaseSync): EvidenceRow[] {
  const rows = db
    .prepare(
      `SELECT v.platform AS platform,
              coalesce(v.lane, '未分类') AS lane,
              count(*) AS films,
              coalesce(avg(m.views), 0) AS avg_views,
              coalesce(avg(m.likes), 0) AS avg_likes,
              sum(CASE WHEN v.is_short = 1 THEN 1 ELSE 0 END) AS shorts
       FROM videos v
       JOIN video_metrics m
         ON m.platform = v.platform AND m.video_id = v.video_id
       WHERE m.observed_at = (SELECT max(observed_at) FROM video_metrics)
       GROUP BY v.platform, coalesce(v.lane, '未分类')
       ORDER BY films DESC, v.platform, lane`,
    )
    .all();
  return rows.map((row) => ({
    platform: String(row["platform"]),
    lane: String(row["lane"]),
    films: Number(row["films"]),
    avgViews: Math.round(Number(row["avg_views"]) * 10) / 10,
    avgLikes: Math.round(Number(row["avg_likes"]) * 10) / 10,
    shorts: Number(row["shorts"]),
  }));
}

/** The channel's record, as the judge reads it: one line per platform
 *  × lane, with the latest day's counts.
 *
 *  This replaces the analytics report the judge used to read. The row
 *  count is set by the models, not by a character budget — a report cut
 *  to 6,000 characters loses the tail of the story, and the row set
 *  cannot. */
export function evidenceText(
  repoRoot: string,
): { date: string; text: string } | null {
  let db: DatabaseSync;
  try {
    db = openBacklogDb(repoRoot);
  } catch {
    // No database, no evidence: the judge ranks without it rather than
    // failing.
    return null;
  }
  try {
    const rows = evidenceRows(db);
    if (rows.length === 0) return null;
    const day = db
      .prepare("SELECT max(observed_at) AS day FROM video_metrics")
      .get();
    const lines = rows.map(
      (row) =>
        `${row.platform} / ${row.lane}: ${row.films} films, avg views ${row.avgViews}, avg likes ${row.avgLikes}, shorts ${row.shorts}`,
    );
    return { date: String(day?.["day"] ?? ""), text: lines.join("\n") };
  } finally {
    db.close();
  }
}
