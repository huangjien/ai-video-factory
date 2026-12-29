import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { runYouTube } from "./youtube-command.js";
import { runShorts } from "./shorts-command.js";
import { publishWechat } from "./wechat-command.js";
import { runBilibili } from "./bilibili-command.js";
import { publishLink, publishModel, wechatReceipt } from "./backlog-auto.js";
import {
  loadBacklogStore,
  recordLinks,
  recordProgress,
  recordPublish,
  type BacklogEntry,
} from "./backlog-store.js";
import { findRepoRoot } from "./repo-root.js";
import { resolveProjectDir, slugForProjectRoot } from "./project-path.js";
import { MARK_FAIL, MARK_OK, MARK_RUN, MARK_SKIP } from "./ui.js";

/** The release lanes `video publish` fans out, in the order they run.
 *  Each id doubles as the backlog progress stage the lane records —
 *  `publish-yt-*` / `shorts-*` are stamped by the lane runners
 *  themselves (youtube-command / shorts-command), the wechat and
 *  bilibili stages here. */
export const PUBLISH_LANES = [
  "publish-yt-zh",
  "publish-yt-en",
  "shorts-zh",
  "shorts-en",
  "publish-wechat-zh",
  "publish-bili-zh",
] as const;

export type PublishLaneId = (typeof PUBLISH_LANES)[number];

/** How many lanes upload at once. Four covers the two YouTube lanes and
 *  their thumbnails without tripping YouTube's per-client quota bursts;
 *  the remaining lanes are I/O-bound on different platforms. */
const POOL_LIMIT = 4;

/** What one lane runner receives: the film's master root (resolved),
 *  its backlog slug, and the repo root the store/receipts live under. */
export interface LaneContext {
  slug: string;
  masterRoot: string;
  repoRoot: string;
}

export type LaneRunner = (ctx: LaneContext) => Promise<number>;

/** One lane's static facts: the backlog `links` key its upload receipt
 *  lands under, and the directory that must exist for the lane to be
 *  plannable at all. */
interface LaneSpec {
  id: PublishLaneId;
  linkKey: string;
  target(masterRoot: string): string;
  missing: string;
}

const LANES: LaneSpec[] = [
  {
    id: "publish-yt-zh",
    linkKey: "yt-zh",
    target: (masterRoot) => masterRoot,
    missing: "no project directory",
  },
  {
    id: "publish-yt-en",
    linkKey: "yt-en",
    target: (masterRoot) => path.join(masterRoot, "l10n", "en-US"),
    missing: "no l10n/en-US edition",
  },
  {
    id: "shorts-zh",
    linkKey: "shorts-zh",
    target: (masterRoot) => path.join(masterRoot, "vertical"),
    missing: "no vertical/ master",
  },
  {
    id: "shorts-en",
    linkKey: "shorts-en",
    target: (masterRoot) => path.join(masterRoot, "l10n", "en-US", "vertical"),
    missing: "no l10n/en-US/vertical",
  },
  {
    id: "publish-wechat-zh",
    linkKey: "wechat-zh",
    target: (masterRoot) => masterRoot,
    missing: "no project directory",
  },
  {
    id: "publish-bili-zh",
    linkKey: "bili-zh",
    target: (masterRoot) => masterRoot,
    missing: "no project directory",
  },
];

function laneSpec(lane: PublishLaneId): LaneSpec {
  const spec = LANES.find((candidate) => candidate.id === lane);
  if (spec === undefined) throw new Error(`unknown lane: ${lane}`);
  return spec;
}

/** The Shorts upload receipt — runShorts writes it at the FILM root (the
 *  vertical workdir's parent); `backlog status` probes the vertical dir
 *  itself, so accept both shapes. */
function shortsReceiptLink(filmRoot: string): string | null {
  for (const rel of [
    path.join("youtube", "short", "upload.json"),
    path.join("vertical", "youtube", "short", "upload.json"),
  ]) {
    const receiptPath = path.join(filmRoot, rel);
    if (!existsSync(receiptPath)) continue;
    try {
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        watchUrl?: string;
      };
      if (receipt.watchUrl !== undefined && receipt.watchUrl !== "") {
        return receipt.watchUrl;
      }
    } catch (error) {
      console.warn(
        `publish: malformed receipt ${receiptPath} (${error instanceof Error ? error.message : String(error)}); treating lane as unpublished`,
      );
    }
  }
  return null;
}

/** The public link this lane has ALREADY left behind, read from the
 *  upload receipts on disk (the same readers `backlog status` uses via
 *  publishLink). Null when the lane never published. */
function diskReceiptLink(lane: PublishLaneId, ctx: LaneContext): string | null {
  const editionRoot = path.join(ctx.masterRoot, "l10n", "en-US");
  switch (lane) {
    case "publish-yt-zh":
      return publishLink(ctx.repoRoot, ctx.slug, "yt-zh");
    case "publish-yt-en":
      return publishLink(ctx.repoRoot, ctx.slug, "yt-en", editionRoot);
    case "shorts-zh":
      return shortsReceiptLink(ctx.masterRoot);
    case "shorts-en":
      return shortsReceiptLink(editionRoot);
    case "publish-wechat-zh":
      return publishLink(ctx.repoRoot, ctx.slug, "wechat-zh");
    case "publish-bili-zh":
      return publishLink(ctx.repoRoot, ctx.slug, "bili-zh");
  }
}

/** REVIEW — claims about YouTube's platform, unverified today: "testing-mode OAuth apps lock uploads private anyway, and going public stays a human call in Studio" (YouTube uploads stay PRIVATE for this reason). */
function defaultRunners(): Record<PublishLaneId, LaneRunner> {
  return {
    "publish-yt-zh": (ctx) =>
      runYouTube({
        project: ctx.masterRoot,
        cwd: ctx.repoRoot,
        upload: true,
        privacy: "private",
        thumbnailProvider: "minimax",
        model: publishModel(),
      }),
    "publish-yt-en": (ctx) =>
      runYouTube({
        project: path.join(ctx.masterRoot, "l10n", "en-US"),
        cwd: ctx.repoRoot,
        upload: true,
        privacy: "private",
        thumbnailProvider: "minimax",
        model: publishModel(),
      }),
    "shorts-zh": (ctx) =>
      runShorts({
        project: path.join(ctx.masterRoot, "vertical"),
        cwd: ctx.repoRoot,
        upload: true,
      }),
    "shorts-en": (ctx) =>
      runShorts({
        project: path.join(ctx.masterRoot, "l10n", "en-US", "vertical"),
        cwd: ctx.repoRoot,
        upload: true,
      }),
    "publish-wechat-zh": async (ctx) => {
      try {
        await publishWechat(ctx.masterRoot, { cwd: ctx.repoRoot });
        return 0;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
      }
    },
    "publish-bili-zh": async (ctx) => {
      const pkg = await runBilibili({
        project: ctx.masterRoot,
        cwd: ctx.repoRoot,
        model: publishModel(),
      });
      if (pkg !== 0) return pkg;
      const script = path.join(ctx.repoRoot, "scripts", "bilibili-upload.py");
      const code = await new Promise<number>((resolve) => {
        const child = execFile(
          "python3",
          [script, ctx.slug],
          { cwd: ctx.repoRoot, maxBuffer: 64 * 1024 * 1024 },
          (error) => {
            if (error === null) {
              resolve(0);
            } else if (typeof error.code === "number") {
              resolve(error.code);
            } else {
              console.error(String(error.message ?? error));
              resolve(1);
            }
          },
        );
        child.stdout?.on("data", (chunk: Buffer) => {
          process.stdout.write(chunk);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          process.stderr.write(chunk);
        });
      });
      return code;
    },
  };
}

export interface PublishLaneOutcome {
  lane: PublishLaneId;
  status: "ok" | "failed" | "skipped";
  /** The published link on success; the skip reason or the error/exit
   *  detail otherwise. */
  detail: string;
  elapsedSec: number;
  exitCode?: number;
  /** Directory the lane publishes from — set on planned outcomes. */
  target?: string;
}

export interface RunPublishOptions {
  project: string;
  cwd?: string | undefined;
  /** Lane ids to run; the rest are not planned at all. */
  only?: readonly string[] | undefined;
  force?: boolean | undefined;
  dryRun?: boolean | undefined;
  /** Lane bodies, injectable for tests — defaults run the real lanes. */
  runners?: Partial<Record<PublishLaneId, LaneRunner>> | undefined;
}

/** Evidence this lane is already on the platform: a backlog link for the
 *  lane, or an upload receipt on disk (a manual `video youtube --upload`
 *  leaves the receipt but no store link — both count). A lone progress
 *  stage stamp does NOT skip: the stamp is bookkeeping, the link is an
 *  upload, and re-uploading over a live link makes a duplicate video. */
function alreadyPublishedLink(
  entry: BacklogEntry | undefined,
  lane: PublishLaneId,
  ctx: LaneContext,
): string | null {
  const storeLink = entry?.links?.[laneSpec(lane).linkKey];
  if (storeLink !== undefined && storeLink !== "") return storeLink;
  return diskReceiptLink(lane, ctx);
}

/** Stamp the lane's outcome on the backlog entry after a successful
 *  upload: the write-once link, the write-once wechat receipt, and the
 *  progress stages the lane runners don't stamp themselves. Best-effort
 *  like every receipt in this repo — a film published outside the
 *  backlog has no entry to stamp, and that must not fail the upload. */
function recordLaneReceipts(
  lane: PublishLaneId,
  ctx: LaneContext,
): { link: string | null; touched: boolean } {
  try {
    const link = diskReceiptLink(lane, ctx);
    let touched = false;
    if (link !== null) {
      touched =
        recordLinks(ctx.repoRoot, ctx.slug, {
          [laneSpec(lane).linkKey]: link,
        }) || touched;
    }
    if (lane === "publish-wechat-zh") {
      touched =
        recordProgress(ctx.repoRoot, ctx.slug, ["publish-wechat-zh"]) ||
        touched;
      const receipt = wechatReceipt(ctx.repoRoot, ctx.slug);
      if (receipt !== null) {
        touched =
          recordPublish(ctx.repoRoot, ctx.slug, "wechat-zh", receipt) ||
          touched;
      }
    }
    if (lane === "publish-bili-zh") {
      touched =
        recordProgress(ctx.repoRoot, ctx.slug, [
          "publish-bili-zh",
          "publish-zh",
        ]) || touched;
    }
    return { link, touched };
  } catch (error) {
    console.error(
      `  ! backlog receipt failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { link: null, touched: false };
  }
}

function fmtElapsed(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}

function outcomeLine(outcome: PublishLaneOutcome): string {
  if (outcome.status === "skipped") {
    return `${MARK_SKIP} ${outcome.lane} — skipped: ${outcome.detail}`;
  }
  const tail =
    outcome.status === "ok"
      ? `${outcome.detail !== "" ? ` — ${outcome.detail}` : ""} (${fmtElapsed(outcome.elapsedSec * 1000)})`
      : ` — ${outcome.detail} (${fmtElapsed(outcome.elapsedSec * 1000)})`;
  return `${outcome.status === "ok" ? MARK_OK : MARK_FAIL} ${outcome.lane}${tail}`;
}

/** Fan the release lanes out concurrently (pool of POOL_LIMIT) and stamp
 *  each success on the backlog. Returns the CLI exit code: non-zero when
 *  any lane failed. */
export async function runPublishLanes(
  opts: RunPublishOptions,
): Promise<number> {
  const cwd = path.resolve(opts.cwd ?? ".");
  const repoRoot = findRepoRoot(cwd);
  const runners: Record<PublishLaneId, LaneRunner> = {
    ...defaultRunners(),
    ...opts.runners,
  };

  const only = opts.only;
  let lanes: PublishLaneId[] = [...PUBLISH_LANES];
  if (only !== undefined) {
    const wanted = [...new Set(only)];
    const unknown = wanted.filter(
      (lane) => !(PUBLISH_LANES as readonly string[]).includes(lane),
    );
    if (unknown.length > 0) {
      console.error(
        `unknown lane(s): ${unknown.join(", ")} — valid: ${PUBLISH_LANES.join(", ")}`,
      );
      return 1;
    }
    lanes = lanes.filter((lane) => wanted.includes(lane));
  }

  const resolved = resolveProjectDir(opts.project, opts.cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const masterRoot = resolved.root;
  const slug = slugForProjectRoot(masterRoot);
  const ctx: LaneContext = { slug, masterRoot, repoRoot };

  let entry: BacklogEntry | undefined;
  try {
    entry = loadBacklogStore(repoRoot).ideas.find(
      (candidate) => candidate.project === slug || candidate.id === slug,
    );
  } catch {
    entry = undefined;
  }

  const planned: PublishLaneOutcome[] = lanes.map((lane) => {
    const spec = laneSpec(lane);
    const target = spec.target(masterRoot);
    if (!existsSync(target)) {
      return { lane, status: "skipped", detail: spec.missing, elapsedSec: 0 };
    }
    if (opts.force !== true) {
      const link = alreadyPublishedLink(entry, lane, ctx);
      if (link !== null) {
        return {
          lane,
          status: "skipped",
          detail: `already published: ${link}`,
          elapsedSec: 0,
        };
      }
    }
    return { lane, status: "skipped", detail: "", elapsedSec: 0, target };
  });

  console.log(
    `${MARK_RUN} publish ${slug}  ·  ${opts.dryRun === true ? "dry-run — nothing will run" : `${planned.length} lane(s), concurrency ${POOL_LIMIT}`}`,
  );

  if (opts.dryRun === true) {
    for (const outcome of planned) {
      const detail =
        outcome.status === "skipped" && outcome.detail !== ""
          ? `skipped: ${outcome.detail}`
          : `would publish ${path.relative(repoRoot, outcome.target ?? masterRoot) || "."}`;
      console.log(
        `${outcome.status === "skipped" && outcome.detail !== "" ? MARK_SKIP : MARK_RUN} ${outcome.lane} — ${detail}`,
      );
    }
    const runnable = planned.filter(
      (outcome) => !(outcome.status === "skipped" && outcome.detail !== ""),
    ).length;
    console.log(
      `publish (dry-run): ${runnable} lane(s) would run — nothing executed`,
    );
    return 0;
  }

  const runnable = planned.filter((outcome) => outcome.target !== undefined);
  for (const outcome of planned) {
    if (outcome.target === undefined) console.log(outcomeLine(outcome));
  }

  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex++;
      if (index >= runnable.length) return;
      const outcome = runnable[index]!;
      const lane = outcome.lane;
      const t0 = Date.now();
      try {
        const code = await runners[lane](ctx);
        const elapsedSec = (Date.now() - t0) / 1000;
        if (code === 0) {
          const { link } = recordLaneReceipts(lane, ctx);
          outcome.status = "ok";
          outcome.detail = link ?? "published";
        } else {
          outcome.status = "failed";
          outcome.detail = `exit ${code}`;
          outcome.exitCode = code;
        }
      } catch (error) {
        outcome.status = "failed";
        outcome.detail = error instanceof Error ? error.message : String(error);
        outcome.exitCode = 1;
      }
      outcome.elapsedSec = (Date.now() - t0) / 1000;
      console.log(outcomeLine(outcome));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(POOL_LIMIT, runnable.length) }, () =>
      worker(),
    ),
  );
  const failed = planned.filter((outcome) => outcome.status === "failed");
  const ok = planned.filter((outcome) => outcome.status === "ok");
  const skipped = planned.filter(
    (outcome) => outcome.status === "skipped" && outcome.detail !== "",
  );
  console.log(
    `publish: ${ok.length} ok · ${failed.length} failed · ${skipped.length} skipped`,
  );
  return failed.length > 0 ? 1 : 0;
}

export function registerPublish(program: Command): void {
  program
    .command("publish")
    .argument(
      "<project>",
      "project to release: topic, folder name, path, or unique prefix",
    )
    .description(
      "release every finished lane concurrently: YouTube zh/en (private), Shorts zh/en, WeChat, bilibili",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--only <lanes>",
      `comma-separated subset of: ${PUBLISH_LANES.join(",")}`,
    )
    .option(
      "--dry-run",
      "list the planned lanes and their resolved targets — run nothing",
    )
    .option(
      "--force",
      "re-run lanes whose backlog link or upload receipt already exists",
    )
    .action(
      async (
        project: string,
        opts: {
          cwd?: string;
          only?: string;
          dryRun?: boolean;
          force?: boolean;
        },
      ) => {
        process.exitCode = await runPublishLanes({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.only !== undefined
            ? {
                only: opts.only
                  .split(",")
                  .map((lane) => lane.trim())
                  .filter((lane) => lane !== ""),
              }
            : {}),
          ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
          ...(opts.force !== undefined ? { force: opts.force } : {}),
        });
      },
    );
}
