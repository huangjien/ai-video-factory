import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { sha256Hex } from "@video/shared";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_ENDPOINT,
  syncBacklogArchiveToCloudflare,
  syncBacklogToCloudflare,
  type CloudSyncResult,
} from "./backlog-cloud.js";
import { exportManifestRows, openBacklogDb } from "./backlog-db.js";
import { findRepoRoot } from "./repo-root.js";

/**
 * The D1 mirror push (website design:
 * `~/workspace/website/docs/plans/2026-12-14-factory-db-admin-tabs-design.md`,
 * factory side: `docs/plans/2026-12-16-factory-db-cloudflare-mirror-sync-design.md`).
 *
 * The manifest (`GET factory/schema`) says which tables the data-api
 * worker implements; the database supplies exactly those rows as NDJSON
 * (`PUT factory/import`); the import converges each declared table on
 * the payload — a snapshot swap, so a push never needs a diff protocol.
 * What needs designing is *when* the push runs: the quiet hook after
 * every store mutation, with a local content hash so an unchanged
 * database costs one file read instead of a write-amplifying import.
 */

export interface MirrorManifest {
  schema: string;
  schemaVersion: number;
  tables: Record<
    string,
    { source: string; table: string; columns: string[]; key: string[] }
  >;
}

export const MIRROR_SCHEMA = "factory/1";
const MIRROR_TIMEOUT_MS = 30_000;

/** The source schema version the local database was written by. */
export function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT version FROM schema_version").get();
  const version = row === undefined ? Number.NaN : Number(row["version"]);
  return Number.isInteger(version) ? version : Number.NaN;
}

/** Push the database's rows to the data API's factory mirror. Never
 *  throws — every outcome is a result, so the quiet hook can record
 *  first and sync second. The manifest gates the shape both ways; the
 *  content hash skips the write-amplifying import when the last push
 *  already carried these exact rows (`force` overrides that, so the
 *  manual command can repair a mirror whose D1 was rebuilt). */
export async function pushMirror(opts: {
  repoRoot?: string | undefined;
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

  let repoRoot: string;
  let handle: DatabaseSync;
  try {
    repoRoot = opts.repoRoot ?? findRepoRoot(opts.cwd ?? process.cwd());
    handle = openBacklogDb(repoRoot);
  } catch (err) {
    return { status: "failed", detail: (err as Error).message };
  }
  try {
    const sourceVersion = readSchemaVersion(handle);
    if (Number.isNaN(sourceVersion)) {
      return {
        status: "failed",
        detail: "the database carries no schema version",
      };
    }

    let manifest: MirrorManifest;
    try {
      const res = await fetchImpl(new URL("factory/schema", endpoint), {
        headers: auth,
        redirect: "error",
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          status: "failed",
          detail: `GET factory/schema: HTTP ${res.status}`,
        };
      }
      manifest = (await res.json()) as MirrorManifest;
    } catch (err) {
      return {
        status: "failed",
        detail: `GET factory/schema: ${(err as Error).message}`,
      };
    }
    if (manifest.schema !== MIRROR_SCHEMA) {
      return {
        status: "failed",
        detail: `the mirror implements ${manifest.schema}, not ${MIRROR_SCHEMA}`,
      };
    }
    if (sourceVersion > manifest.schemaVersion) {
      return {
        status: "failed",
        detail: `the database is schema ${sourceVersion}, the mirror implements ${manifest.schemaVersion} — deploy the updated worker first`,
      };
    }

    const lines = exportManifestRows(handle, manifest.tables);
    const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    const digest = sha256Hex(body);
    // data/.mirror-push.sha256, one hex line, written only after a 2xx
    // import — a failed push keeps the previous hash, so the next hook
    // retries the very same rows.
    const state = path.join(repoRoot, "data", ".mirror-push.sha256");
    if (opts.force !== true) {
      try {
        if (readFileSync(state, "utf8").trim() === digest) {
          return {
            status: "unchanged",
            detail: `mirror already holds these rows (sha256 ${digest.slice(0, 12)}…)`,
          };
        }
      } catch {
        // no state yet (first push or a deleted file) — push
      }
    }

    // The merge diff: per-row content hashes of the last successful push
    // (data/.mirror-push.rows.json, table → row key → sha). A mutation
    // then costs a handful of D1 row writes instead of rewriting every
    // mirrored row — the old snapshot swap on each quiet-hook fire was
    // what blew through D1's daily rows-written quota. Local SQLite
    // reads are free; only the changed lines cross the wire. A missing
    // state file (first push, an older push that predates it) self-heals
    // by carrying every row once as upserts.
    const rowStatePath = path.join(repoRoot, "data", ".mirror-push.rows.json");
    let rowState: Record<string, Record<string, string>> = {};
    try {
      rowState = JSON.parse(
        readFileSync(rowStatePath, "utf8"),
      ) as typeof rowState;
    } catch {
      // no per-row state yet — the merge carries every row once
    }
    const changedLines: string[] = [];
    const changedTables: string[] = [];
    const freshRowState: Record<string, Record<string, string>> = {};
    for (const line of lines) {
      const parsedLine = JSON.parse(line) as {
        table: string;
        row: Record<string, unknown>;
      };
      const spec = manifest.tables[parsedLine.table];
      if (spec === undefined) continue;
      const key = JSON.stringify(
        spec.key.map((column) => parsedLine.row[column] ?? null),
      );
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
    let pushLines = changedLines;
    let mode: "full" | "merge" = "merge";
    if (opts.force === true) {
      // An explicit repair swaps every declared table, so a mirror whose
      // D1 was rebuilt converges even on rows the diff sees as unchanged.
      mode = "full";
      pushLines = lines;
    } else if (changedLines.length === 0) {
      if (lines.length === 0) {
        // A source with no rows converges through a full swap, whose
        // delete is what empties a stale mirror. Merge never deletes,
        // so this is the one path that may.
        mode = "full";
      } else {
        return {
          status: "unchanged",
          detail: "no row differs from the last push",
        };
      }
    }
    const pushBody = pushLines.length > 0 ? `${pushLines.join("\n")}\n` : "";

    let result: { counts?: Record<string, number>; importedAt?: string };
    try {
      const res = await fetchImpl(new URL("factory/import", endpoint), {
        method: "PUT",
        headers: {
          ...auth,
          "Content-Type": "application/x-ndjson",
          "X-Factory-Tables":
            mode === "full"
              ? Object.keys(manifest.tables).join(",")
              : changedTables.join(","),
          "X-Factory-Schema-Version": String(sourceVersion),
          "X-Factory-Mode": mode,
        },
        body: pushBody,
        redirect: "error",
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          status: "failed",
          detail: `PUT factory/import: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`,
        };
      }
      result = (await res.json()) as typeof result;
    } catch (err) {
      return {
        status: "failed",
        detail: `PUT factory/import: ${(err as Error).message}`,
      };
    }

    try {
      mkdirSync(path.dirname(state), { recursive: true });
      writeFileSync(state, `${digest}\n`, "utf8");
      writeFileSync(rowStatePath, `${JSON.stringify(freshRowState)}\n`, "utf8");
    } catch {
      // the import happened; an unpersisted hash only costs a re-push
    }
    const counts = Object.entries(result.counts ?? {}).map(
      ([table, n]) => `${table}: ${n} row(s)`,
    );
    const summary = [
      counts.join(", "),
      `mirror imported at ${result.importedAt ?? "?"}`,
    ]
      .filter(Boolean)
      .join("; ");
    return { status: "synced", detail: summary };
  } finally {
    handle.close();
  }
}

/** Fire-and-forget remote sync after a store write: saveBacklogStore —
 *  the one write exit, so CLI verbs, harvest, drafts and store-API
 *  scripts all land here — calls it, and `video db import` calls it
 *  too because it writes the database directly. The open YAML, the
 *  archive YAML and the D1 mirror ride the same hook, in that order, and
 *  a failed push is one error line, never a failed operation — the
 *  record is already local. Under vitest the pushes are skipped
 *  entirely: tests seed throwaway stores, and a live token in the
 *  environment must never write one to the production data API. */
export function syncStoreToCloudflareQuietly(
  repoRoot: string,
  opts?: { fetchImpl?: typeof fetch | undefined },
): void {
  if (process.env["VITEST"] === "true") return;
  const fetchImpl = opts?.fetchImpl;
  void syncBacklogToCloudflare(repoRoot, fetchImpl)
    .then((yamlResult) => {
      if (yamlResult.status === "failed") {
        console.error(`  ! backlog → cloudflare failed: ${yamlResult.detail}`);
      }
      return syncBacklogArchiveToCloudflare(repoRoot, fetchImpl);
    })
    .then((archiveResult) => {
      if (archiveResult.status === "failed") {
        console.error(
          `  ! backlog-archive → cloudflare failed: ${archiveResult.detail}`,
        );
      }
      return pushMirror({ repoRoot, fetchImpl });
    })
    .then((mirrorResult) => {
      if (mirrorResult.status === "failed") {
        console.error(
          `  ! db → cloudflare mirror failed: ${mirrorResult.detail}`,
        );
      }
    })
    .catch(() => {});
}
