import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

/**
 * `node:sqlite`, loaded on demand.
 *
 * The module is unflagged from Node 23.4; on Node 22 it needs
 * `--experimental-sqlite`, and CI runs Node 22. A static import would
 * throw while the CLI is still starting, so the module is required the
 * first time a database is actually opened — and its absence is
 * reported as a clear error instead of a crash at import time.
 */

const requireModule = createRequire(import.meta.url);

export class SqliteUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqliteUnavailableError";
  }
}

/** Whether this Node can open a database at all. */
export function sqliteAvailable(): boolean {
  try {
    requireModule("node:sqlite");
    return true;
  } catch {
    return false;
  }
}

/** Open a database file. Throws `SqliteUnavailableError` when the
 *  runtime has no `node:sqlite`. */
export function openSqlite(
  file: string,
  options?: { readOnly?: boolean | undefined },
): DatabaseSync {
  let sqlite: {
    DatabaseSync: new (
      path: string,
      options?: { readOnly?: boolean | undefined },
    ) => DatabaseSync;
  };
  try {
    sqlite = requireModule("node:sqlite");
  } catch (err) {
    throw new SqliteUnavailableError(
      `node:sqlite is unavailable (${(err as Error).message}) — ` +
        "the backlog database needs Node 23.4+ (or 22.5+ with --experimental-sqlite)",
    );
  }
  return options === undefined
    ? new sqlite.DatabaseSync(file)
    : new sqlite.DatabaseSync(file, options);
}
