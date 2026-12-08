#!/usr/bin/env node
// Project retirement guard: sync → verify → delete.
//
// `pnpm data:sync project <id>` keeps TEXT SOURCES ONLY (the policy skips
// runs/, media and sidecars). Deleting a project tree before that copy is
// verified is a data loss nobody can undo — on 2026-12-08 eight project
// trees were deleted without a sync and their sources are gone.
//
// This module is the guarded flow:
//   1. stamp the `closed` marker + the backlog receipt
//   2. sync the project to the data API (the same code path as pnpm data:sync)
//   3. VERIFY: every text file the policy keeps must exist remotely with a
//      matching SHA-256 — any missing/mismatched file refuses the deletion
//   4. only with yes: delete the local tree
//
// The sync and the HTTP call are injectable so the guard can be tested
// without a network or a subprocess.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isMediaSidecar,
  projectMediaType,
  validSegment,
} from "../../website/services/data-api/policy.mjs";

/**
 * @param {string} options.slug The project slug under projects/.
 * @param {string} options.repoRoot The factory root (the directory holding
 *   projects/ and pnpm-workspace.yaml).
 * @param {boolean} [options.yes] Delete the tree once the remote copy is verified.
 * @param {(slug: string, repoRoot: string) => void} [options.sync] Push the
 *   text sources to the data API. Throws → the flow stops.
 * @param {typeof fetch} [options.fetchImpl] The HTTP call used to read the remote index.
 * @param {boolean} [options.markClosed] Write the `closed` marker + stamp the
 *   receipt. Off for tests.
 */

export const CLOSED_MARKER = "closed";

/** The same walk and the same keep/skip rules as the data API's sync, so
 *  "verified" means exactly "the policy-kept files are on the server". */
export function* walk(dir, parts = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!validSegment(entry.name) || entry.isSymbolicLink()) continue;
    const next = [...parts, entry.name];
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(absolute, next);
    else if (entry.isFile()) yield { absolute, rel: next.join("/") };
  }
}

/** The text files the policy keeps — the ones the API copy contains. */
export function keptFiles(projectDir) {
  const kept = new Map();
  for (const { absolute, rel } of walk(projectDir)) {
    if (rel.split("/").includes("runs")) continue; // local pipeline state
    if (isMediaSidecar(rel)) continue; // cache sidecars — meaningless remotely
    if (projectMediaType(rel) === undefined) continue; // not a text extension
    kept.set(rel, {
      absolute,
      sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"),
    });
  }
  return kept;
}

/** The remote index (paginated) — path → sha256. */
export async function remoteIndex(endpoint, slug, headers, fetchImpl) {
  const remote = new Map();
  let after = null;
  for (;;) {
    const pageUrl =
      new URL(`projects/${encodeURIComponent(slug)}/files`, endpoint) +
      (after === null ? "" : `?after=${encodeURIComponent(after)}`);
    const res = await fetchImpl(pageUrl, {
      headers,
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`remote index: HTTP ${res.status}`);
    const page = await res.json();
    for (const item of page.items ?? []) remote.set(item.path, item.sha256);
    after = page.next;
    if (after === null) break;
  }
  return remote;
}

/**
 * Retire a project. Returns 0 when the tree was deleted (or verified and
 * left alone without `yes`), 1 when the flow refused.
 */
export async function retireProject(options) {
  const { slug, repoRoot } = options;
  const yes = options.yes === true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const projectDir = path.join(repoRoot, "projects", slug);

  if (!existsSync(path.join(repoRoot, "pnpm-workspace.yaml"))) {
    console.error(`✗ no factory at ${repoRoot} (expected pnpm-workspace.yaml)`);
    return 1;
  }
  if (!existsSync(projectDir)) {
    console.error(`✗ projects/${slug} does not exist — nothing to retire`);
    return 1;
  }

  // The marker + the receipt are written only for a real retirement: a
  // dry run asks "can this go?", and must not close the project by
  // asking.
  if (options.markClosed !== false && yes) {
    console.log("1 · closed marker + backlog receipt");
    if (!existsSync(path.join(projectDir, CLOSED_MARKER))) {
      writeFileSync(
        path.join(projectDir, CLOSED_MARKER),
        `closed: ${new Date().toISOString()}\n`,
        "utf8",
      );
    }
    try {
      execFileSync(
        "node",
        [
          path.join(repoRoot, "packages", "cli", "dist", "index.js"),
          "backlog",
          "record",
          slug,
          CLOSED_MARKER,
          "--cwd",
          repoRoot,
        ],
        { stdio: "pipe" },
      );
      console.log("   receipt stamped on the backlog entry");
    } catch {
      // Best effort: the entry may not exist (a film produced outside the
      // backlog). The marker file + the synced copy carry the closure.
      console.log(
        "   ! no backlog entry to stamp — the marker file carries it",
      );
    }
  }

  console.log(
    yes
      ? "2 · syncing the text sources to the data API"
      : "1 · syncing the text sources to the data API (dry run)",
  );
  try {
    if (options.sync) {
      options.sync(slug, repoRoot);
    } else {
      // Bounded: a sync that lingers (a keep-alive socket that outlives
      // its work) must not hang the guard.
      execFileSync(
        "node",
        [
          fileURLToPath(new URL("./assets-wiki.mjs", import.meta.url)),
          "project",
          slug,
        ],
        { stdio: "inherit", cwd: repoRoot, timeout: 300_000 },
      );
    }
  } catch (err) {
    console.error(`✗ the sync failed: ${err.message ?? err}`);
    console.error("  the tree is kept — fix the sync and re-run");
    return 1;
  }

  console.log("3 · verifying the remote copy");
  const kept = keptFiles(projectDir);
  if (kept.size === 0) {
    console.error(
      "✗ the policy keeps no text files in this project — there is nothing to verify and nothing to back up. Refusing to delete.",
    );
    return 1;
  }
  const token = (process.env["DATA_API_TOKEN"] ?? "").trim();
  if (token === "") {
    console.error(
      "✗ DATA_API_TOKEN is not set — the remote copy cannot be verified. Refusing to delete.",
    );
    return 1;
  }
  const endpoint = new URL(
    process.env["DATA_API_URL"] ?? "https://data.huangjien.com/api/v1/",
  );
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const headers = { Authorization: `Bearer ${token}` };
  let remote;
  try {
    remote = await remoteIndex(endpoint, slug, headers, fetchImpl);
  } catch (err) {
    console.error(`✗ ${err.message ?? err} — refusing to delete`);
    return 1;
  }
  if (remote.size === 0) {
    console.error(
      "✗ the remote copy is EMPTY — the sync did not land. Refusing to delete.",
    );
    return 1;
  }
  const missing = [...kept].filter(
    ([rel, meta]) => remote.get(rel) !== meta.sha256,
  );
  if (missing.length > 0) {
    console.error(
      `✗ ${missing.length} file(s) are missing or changed on the remote — refusing to delete:`,
    );
    for (const [rel] of missing.slice(0, 20)) console.error(`    ${rel}`);
    return 1;
  }
  console.log(
    `   ✓ all ${kept.size} text files verified on the remote (${remote.size} files there)`,
  );

  if (!yes) {
    console.log("");
    console.log("DRY RUN — the project is verified and safe to delete.");
    console.log(`Re-run with --yes to delete projects/${slug}/`);
    return 0;
  }

  console.log("4 · deleting the local tree");
  rmSync(projectDir, { recursive: true, force: true });
  if (existsSync(projectDir)) {
    console.error("✗ the tree still exists after the deletion — investigate");
    return 1;
  }
  console.log(
    `✓ projects/${slug}/ deleted — restore with: pnpm data:restore project ${slug}`,
  );
  return 0;
}

// ── CLI entry ────────────────────────────────────────────────────────────
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  const yes = args.includes("--yes");
  const cwdIdx = args.indexOf("--cwd");
  const repoRoot = path.resolve(
    cwdIdx === -1 ? process.cwd() : path.resolve(args[cwdIdx + 1] ?? "."),
  );
  const slug = args.find((arg, index) => {
    if (arg.startsWith("--")) return false;
    if (index > 0 && args[index - 1] === "--cwd") return false;
    return true;
  });
  if (slug === undefined || slug.startsWith("--")) {
    console.error(
      "usage: node scripts/retire-project.mjs <slug> [--cwd <factory-root>] [--yes]",
    );
    process.exit(1);
  }
  const code = await retireProject({ slug, repoRoot, yes });
  // The fetch keep-alive sockets outlive the work; exit explicitly so the
  // guard never hangs after it has done its job.
  process.exit(code);
}
