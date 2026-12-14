import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { stringify as yamlStringify } from "yaml";
import { exportStore, openBacklogDb } from "./backlog-db.js";
import { findRepoRoot } from "./repo-root.js";

/**
 * `backlog.yaml` → the Cloudflare data API (the same service
 * `pnpm data:sync` fills with projects/ and assets/). The store is the
 * source of truth for `backlog status` and the judge, so every pipeline
 * operation that mutates it pushes the file up right after — the remote
 * copy is the disaster-recovery record, not a derived view.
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
const TIMEOUT_MS = 30_000;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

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
  const digest = createHash("sha256").update(bytes).digest("hex");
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

/** Push the store to the data API: the database's export of it, which
 *  is what `backlog.yaml` holds — a hand edit to that file is not the
 *  store, and the remote copy is the disaster-recovery record. */
export async function syncBacklogToCloudflare(
  repoRoot: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudSyncResult> {
  let bytes: Uint8Array;
  try {
    const db = openBacklogDb(repoRoot);
    try {
      bytes = new TextEncoder().encode(yamlStringify(exportStore(db)) + "\n");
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
    REMOTE_PATH,
    "application/yaml",
    fetchImpl,
  );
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

/** Fire-and-forget sync for pipeline call sites: a failed push is one
 *  error line, never a failed operation — the record is already local.
 *  Under vitest the push is skipped entirely: tests seed throwaway
 *  stores, and a live token in the environment must never write one to
 *  the production data API. */
export function syncBacklogQuietly(repoRoot: string): void {
  if (process.env["VITEST"] === "true") return;
  void syncBacklogToCloudflare(repoRoot)
    .then((result) => {
      if (result.status === "failed") {
        console.error(`  ! backlog → cloudflare failed: ${result.detail}`);
      }
    })
    .catch(() => {});
}

/** File name the sync pushes, exported for tests. */
export const CLOUD_BACKLOG_PATH = REMOTE_PATH;

export function registerBacklogSync(backlog: Command): void {
  backlog
    .command("sync")
    .description(
      "push backlog.yaml to the Cloudflare data API (the store is the source of truth — status and the judge read it, not the projects/ tree)",
    )
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (opts: { cwd?: string }) => {
      const root = findRepoRoot(opts.cwd ?? process.cwd());
      const result = await syncBacklogToCloudflare(root);
      console.log(
        `${result.status === "synced" ? "✓" : result.status === "failed" ? "✗" : "·"} backlog → cloudflare: ${result.status}${result.detail === "" ? "" : ` — ${result.detail}`}`,
      );
      process.exitCode = result.status === "failed" ? 1 : 0;
    });
}
