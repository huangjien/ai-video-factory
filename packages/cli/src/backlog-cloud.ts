import { readFileSync } from "node:fs";
import { sha256Hex } from "@video/shared";
import type { Command } from "commander";
import { stringify as yamlStringify } from "yaml";
import { exportStore, openBacklogDb } from "./backlog-db.js";
import { splitBacklogStore } from "./backlog-store.js";
import { findRepoRoot } from "./repo-root.js";

/**
 * `backlog.yaml` (open) and `backlog-archive.yaml` (archive) → the
 * Cloudflare data API (the same service `pnpm data:sync` fills with
 * projects/ and assets/). The store is the source of truth for `backlog
 * status` and the judge, so every pipeline operation that mutates it
 * pushes both exports up right after — the remote copies are the
 * disaster-recovery record, not a derived view.
 *
 * Endpoint/token: `DATA_API_URL` (default
 * https://data.huangjien.com/api/v1/) and `DATA_API_TOKEN` (write scope —
 * the same credential `pnpm data:sync` uses). No token → the sync is
 * skipped, never a failure: an offline run must still be able to record.
 */

export interface CloudSyncResult {
  status: "synced" | "unchanged" | "skipped" | "failed";
  detail: string;
}

/** The data API's base URL, shared by every push path. */
export const DEFAULT_ENDPOINT = "https://data.huangjien.com/api/v1/";
const REMOTE_PATH = "backlog";
const REMOTE_ARCHIVE_PATH = "assets/backlog-archive.yaml";
const TIMEOUT_MS = 30_000;

/** Push a file to the data API, when its content differs from the
 *  remote copy. Never throws — every outcome is a result, so callers
 *  can record first and sync second without a network failure eating
 *  the record. */
export async function syncFileToCloudflare(
  file: string,
  remotePath: string,
  contentType: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSyncResult> {
  return syncBytesToCloudflare(
    new Uint8Array(readFileSync(file)),
    remotePath,
    contentType,
    fetchImpl,
  );
}

/** Push bytes to the data API, when they differ from the remote copy.
 *  Never throws — every outcome is a result, so callers can record
 *  first and sync second without a network failure eating the record. */
export async function syncBytesToCloudflare(
  content: Uint8Array,
  remotePath: string,
  contentType: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSyncResult> {
  const token = (process.env["DATA_API_TOKEN"] ?? "").trim();
  if (token === "") {
    return { status: "skipped", detail: "DATA_API_TOKEN not set" };
  }
  const endpoint = new URL(process.env["DATA_API_URL"] ?? DEFAULT_ENDPOINT);
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const bytes = content;
  const digest = sha256Hex(bytes);
  const headers = { Authorization: `Bearer ${token}` };

  let remoteSha: string | null = null;
  try {
    const res = await fetchImpl(new URL(remotePath, endpoint), {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) {
      remoteSha = null;
    } else if (res.ok) {
      remoteSha = res.headers.get("X-Content-SHA256");
      // Drain the body — the comparison is header-only.
      await res.arrayBuffer();
      if (remoteSha === digest) {
        return {
          status: "unchanged",
          detail: `sha256 ${digest.slice(0, 12)}…`,
        };
      }
    } else {
      return {
        status: "failed",
        detail: `GET ${remotePath}: HTTP ${res.status}`,
      };
    }
  } catch (err) {
    return {
      status: "failed",
      detail: `GET ${remotePath}: ${(err as Error).message}`,
    };
  }

  try {
    const res = await fetchImpl(new URL(remotePath, endpoint), {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": contentType,
        "X-Content-SHA256": digest,
      },
      body: bytes,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        status: "failed",
        detail: `PUT ${remotePath}: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`,
      };
    }
    void remoteSha;
    return {
      status: "synced",
      detail: remoteSha === null ? "created" : `sha256 ${digest.slice(0, 12)}…`,
    };
  } catch (err) {
    return {
      status: "failed",
      detail: `PUT ${remotePath}: ${(err as Error).message}`,
    };
  }
}

async function syncBacklogExport(
  repoRoot: string,
  scope: "open" | "archive",
  remotePath: string,
  fetchImpl: typeof fetch,
): Promise<CloudSyncResult> {
  let bytes: Uint8Array;
  try {
    const db = openBacklogDb(repoRoot);
    try {
      const split = splitBacklogStore(exportStore(db));
      const store = scope === "open" ? split.open : split.archive;
      bytes = new TextEncoder().encode(yamlStringify(store) + "\n");
    } finally {
      db.close();
    }
  } catch (err) {
    // No store to push: an offline run must still be able to record.
    return {
      status: "skipped",
      detail: `no backlog database: ${(err as Error).message}`,
    };
  }
  return syncBytesToCloudflare(
    bytes,
    remotePath,
    "application/yaml",
    fetchImpl,
  );
}

/** Push the open backlog export (`backlog.yaml`) to the data API's
 *  `backlog` namespace. */
export async function syncBacklogToCloudflare(
  repoRoot: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSyncResult> {
  return syncBacklogExport(repoRoot, "open", REMOTE_PATH, fetchImpl);
}

/** Push the archive export (`backlog-archive.yaml`) to the data API's
 *  assets namespace — the existing file endpoint, no extra worker route. */
export async function syncBacklogArchiveToCloudflare(
  repoRoot: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSyncResult> {
  return syncBacklogExport(repoRoot, "archive", REMOTE_ARCHIVE_PATH, fetchImpl);
}

/** The database's export to the data API's assets namespace. The
 *  `backlog` namespace holds one YAML document; the assets namespace
 *  holds any file, so the export goes there — the remote copy is the
 *  record the disaster recovery starts from. */
export async function syncDatabaseExportToCloudflare(
  file: string,
  remotePath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSyncResult> {
  const contentType = remotePath.endsWith(".jsonl")
    ? "application/x-ndjson"
    : "application/vnd.sqlite3";
  return syncFileToCloudflare(file, remotePath, contentType, fetchImpl);
}

/** File names the sync pushes, exported for tests. */
export const CLOUD_BACKLOG_PATH = REMOTE_PATH;
export const CLOUD_BACKLOG_ARCHIVE_PATH = REMOTE_ARCHIVE_PATH;

export function registerBacklogSync(backlog: Command): void {
  backlog
    .command("sync")
    .description(
      "push the open backlog.yaml and archive backlog-archive.yaml to the Cloudflare data API (the store is the source of truth — status and the judge read it, not the projects/ tree)",
    )
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { cwd?: string }) => {
      const root = findRepoRoot(opts.cwd ?? process.cwd());
      const results: [string, CloudSyncResult][] = [
        ["backlog", await syncBacklogToCloudflare(root)],
        ["backlog-archive", await syncBacklogArchiveToCloudflare(root)],
      ];
      for (const [label, result] of results) {
        console.log(
          `${result.status === "synced" ? "✓" : result.status === "failed" ? "✗" : "·"} ${label} → cloudflare: ${result.status}${result.detail === "" ? "" : ` — ${result.detail}`}`,
        );
      }
      process.exitCode = results.some(
        ([, result]) => result.status === "failed",
      )
        ? 1
        : 0;
    });
}
