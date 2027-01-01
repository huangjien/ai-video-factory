import { spawn } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  mkdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { Command } from "commander";
import { fetchMiniMaxQuota, type MiniMaxQuota } from "@video/llm";
import {
  safeGitHead,
  formatRunId,
  writeRun,
  approveCheckpoint,
} from "@video/workflow";
import type { Storyboard } from "@video/vdsl";
import { inspectFootage } from "@video/video-renderer";
import { forecastCompletion } from "@video/shared";
import { findRepoRoot } from "./repo-root.js";
import { regenerateBacklogPage } from "./backlog-html.js";
import { slugifyProjectName } from "./project-path.js";
import { l10nRootOrThrow } from "./translate-command.js";
import { runBilibili } from "./bilibili-command.js";
import { runDouyin } from "./douyin-command.js";
import { publishWechat } from "./wechat-command.js";
import { runYouTube, resolveYouTubeCredentials } from "./youtube-command.js";
import { runShorts } from "./shorts-command.js";
import { shortsDescription } from "./shorts-description.js";
import { runVertical } from "./vertical-command.js";
import {
  refreshAccessToken,
  uploadVideo,
  type YouTubeCredentials,
} from "@video/youtube";
import {
  assertTransition,
  loadBacklogForJudging,
  loadBacklogStore,
  novelGatesPending,
  recordLinks,
  deferredOpenEntries,
  isDeferred,
  recordProgress,
  recordPublish,
  saveBacklogStore,
  topEligibleScored,
  hasScoredEntries,
  type BacklogEntry,
  type BacklogStore,
  type PublishReceipt,
} from "./backlog-store.js";
import { runDraftFromBacklog } from "./backlog-draft.js";
import { runMakeCli } from "./make-command.js";
import { runTranslate } from "./translate-command.js";
import {
  forecastLine,
  projectDurationSec,
} from "./completion-forecast-line.js";
import {
  noJudgeAnswered,
  panelInputs,
  runBacklogJudgePanel,
} from "./backlog-judge-panel.js";
import { runBacklogSchedule } from "./backlog-schedule.js";
import {
  expectedJudgeIds,
  PANEL_JUDGE_CACHE,
  readJudgeCache,
  removeLegacyJudgeCaches,
  validCachedRanking,
  type JudgeRank,
} from "./backlog-judge-cache.js";

/**
 * `video backlog auto` — the spare-capacity video factory.
 *
 * Fires ONLY when MiniMax has been idle for an hour AND the Token Plan
 * has ≥80% left in BOTH windows, then turns the judge's top-ranked open
 * idea into TWO finished MP4s (zh draft+make, en translate+make) without
 * a human gate. Refuses to run while another auto holds the lock or any
 * idea is stuck mid-pipeline — a failed render must never silently burn
 * the next idea. Fired by launchd at 01:00 and 11:00 daily
 * (`--install-scheduler`, VIDEO_ASK=off); bare invocations run one check.
 */

export const AUTO_LABEL = "com.aivideofactory.backlog-auto";
const IDLE_THRESHOLD_MIN = 60;
const LOCK_STALE_MS = 3 * 60 * 60 * 1000;

/** Owner cap on concurrently drafting entries (2026-12-28): drafts are
 *  quota-free and may accumulate, but not without bound. */
const MAX_DRAFTING = 3;

/** Owner mandate (2026-12-28): an auto-started panel spends only the
 *  subscription providers — the config default seats (gemini+openai)
 *  are pay-per-use and never run from the auto lane. */
const AUTO_PANEL_SEATS = ["minimax", "glm"] as const;

/** `, reset 1.0h` — the credit's reset time when the Token Plan reply
 *  carried one (the 5h window's end_time / the weekly end). */
function resetNote(hours: number | undefined): string {
  return hours === undefined ? "" : ` (reset ${hours.toFixed(1)}h)`;
}

/** The Token Plan quota reader lives in @video/llm (credits.ts) so the
 *  `video credits` command and this gate read the same numbers. Re-exported
 *  here for callers that import it from the auto module. */
export { fetchMiniMaxQuota };
export type { MiniMaxQuota };

export interface BacklogAutoOptions {
  dryRun?: boolean;
  /** Minimum remaining percent in BOTH Token Plan windows (default 80). */
  minRemaining?: number;
  /** Skip the vertical-shorts derivative + Shorts upload (default: on). */
  noShorts?: boolean;
  /** Shorts generation provider: mock (default — ffmpeg inset preserving the
   *  full landscape frame, free) | minimax (AI vertical clip from thumbnail + shorts-hook
   *  — spends video-generation quota). */
  shortsProvider?: "mock" | "minimax";
  installScheduler?: boolean;
  removeScheduler?: boolean;
  schedulerStatus?: boolean;
  cwd?: string;
  /** TEST SEAMS: quota fetch, launchd plist dir / binary / launchctl. */
  fetchImpl?: typeof fetch;
  plistDir?: string;
  videoPath?: string;
  runLaunchctl?: (args: string[]) => Promise<number>;
  /** TEST SEAM: replaces the publish steps (bilibili/YouTube uploads).
   *  Default uploads for real. Returns the stage exit code. */
  runPublish?: (step: PublishStep) => Promise<number>;
  /** TEST SEAM: replaces the YouTube-Shorts upload of youtube/shorts.mp4.
   *  Default uploads for real (private). Returns the stage exit code. */
  uploadShorts?: (input: {
    repoRoot: string;
    slug: string;
    topic: string;
    anchors?: string[];
    creds?: YouTubeCredentials;
    /** The vertical cut to upload (absolute path). */
    shortsPath?: string;
    /** The native vertical master it was cut from. */
    verticalMaster?: string;
  }) => Promise<number>;
  /** TEST SEAM: pre-resolved YouTube credentials for the shorts upload. */
  shortsCredentials?: YouTubeCredentials;
}

// --- trigger inputs -----------------------------------------------------

function* filesUnder(dir: string, yamlOnly: boolean): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    let isFile = false;
    try {
      isFile = statSync(full).isFile();
    } catch {
      // vanished mid-scan — irrelevant for an idle estimate
      continue;
    }
    if (isFile && (!yamlOnly || name.endsWith(".yaml"))) yield full;
  }
}

function isMinimaxEvidence(
  file: string,
  stat: { mtimeMs: number },
  now: number,
): boolean {
  // TTS and scene images leave no run record; their artifacts ARE the record.
  if (
    file.includes(`${path.sep}assets${path.sep}audio`) ||
    file.includes(`${path.sep}assets${path.sep}images`)
  ) {
    return true;
  }
  if (now - stat.mtimeMs > 24 * 60 * 60 * 1000) return false;
  try {
    const text = readFileSync(file, "utf8");
    // The auto verb's own bookkeeping records carry provider "minimax+glm"
    // but spend nothing themselves — counting them here meant every 10-min
    // tick re-blocked on the previous tick's skip record, forever.
    if (/^\s*stage:\s*backlog-auto/m.test(text)) return false;
    return /^\s*provider:\s*minimax/m.test(text);
  } catch {
    return false;
  }
}

/** Minutes since the last MiniMax touch (run records with a minimax
 *  provider, TTS audio, generated scene images). Infinity = no evidence
 *  in the looked-back window at all. */
export function minimaxIdleMinutes(
  repoRoot: string,
  now: number = Date.now(),
): number {
  const projectsDir = path.join(repoRoot, "projects");
  const candidates: string[] = [
    path.join(repoRoot, "runs"),
    path.join(projectsDir, "*", "runs"),
    path.join(projectsDir, "*", "assets", "audio"),
    path.join(projectsDir, "*", "assets", "images"),
  ].flatMap((pattern) => {
    if (!pattern.includes("*")) return [pattern];
    const base = pattern.slice(0, pattern.indexOf("*"));
    if (!existsSync(base)) return [];
    return readdirSync(base).map((name) => pattern.replace("*", name));
  });
  let newest = -1;
  for (const dir of candidates) {
    // Asset dirs scan EVERY file (scene-1.wav is TTS evidence); run-record
    // dirs only need their yaml records.
    const yamlOnly = !dir.includes(`${path.sep}assets${path.sep}`);
    for (const file of filesUnder(dir, yamlOnly)) {
      let mtime: number;
      try {
        mtime = statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (now - mtime > 24 * 60 * 60 * 1000) continue;
      if (!isMinimaxEvidence(file, { mtimeMs: mtime }, now)) continue;
      newest = Math.max(newest, mtime);
    }
  }
  if (newest < 0) return Number.POSITIVE_INFINITY;
  return (now - newest) / 60000;
}

// --- lock ---------------------------------------------------------------

const LOCK_FILE = "backlog-auto.lock";

function lockPath(repoRoot: string): string {
  return path.join(repoRoot, "runs", LOCK_FILE);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireAutoLock(
  repoRoot: string,
  now: number = Date.now(),
): { acquired: true } | { acquired: false; reason: string } {
  const target = lockPath(repoRoot);
  if (existsSync(target)) {
    try {
      const raw = parseYaml(readFileSync(target, "utf8")) as {
        pid?: number;
      } | null;
      const pid = raw?.pid;
      if (typeof pid === "number" && pidAlive(pid)) {
        return {
          acquired: false,
          reason: `another backlog auto is running (pid ${pid})`,
        };
      }
      const age = now - statSync(target).mtimeMs;
      if (age < LOCK_STALE_MS) {
        return {
          acquired: false,
          reason: `stale lock from a dead pid (written ${Math.round(age / 60000)} min ago) — delete ${path.relative(repoRoot, target)} to override`,
        };
      }
      console.log(
        `  ! taking over a stale auto lock (>3h old, owner pid dead)`,
      );
    } catch {
      return {
        acquired: false,
        reason: `unreadable lock at ${path.relative(repoRoot, target)}`,
      };
    }
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(
    target,
    `pid: ${process.pid}\ntaken: ${new Date(now).toISOString()}\n`,
    "utf8",
  );
  return { acquired: true };
}

export function releaseAutoLock(repoRoot: string): void {
  unlinkSync(lockPath(repoRoot));
}

// --- pick ---------------------------------------------------------------

function readPanelRanking(
  repoRoot: string,
  store: BacklogStore,
): JudgeRank[] | null {
  const ranking = validCachedRanking(
    readJudgeCache(repoRoot, PANEL_JUDGE_CACHE),
    panelInputs(repoRoot, store).fingerprint,
    expectedJudgeIds(store),
  );
  return ranking?.every((row) => typeof row.eligible === "boolean")
    ? ranking
    : null;
}

function topEligible(ranking: JudgeRank[] | null) {
  return ranking?.find((row) => row.eligible === true);
}

/** The idea an UNRANKED backlog yields: the oldest open one, in the
 *  judge's own candidate order (ids are `<yyyy-mm-dd>-<slug>`, so id
 *  order is arrival order). Deferred entries are held even here — the
 *  outage fallback must not smuggle past a scheduling hold. */
export function oldestOpenId(store: BacklogStore): string | undefined {
  return store.ideas
    .filter(
      (entry) =>
        (entry.status === "idea" || entry.status === "proposed") &&
        !isDeferred(entry),
    )
    .sort((a, b) => a.id.localeCompare(b.id))[0]?.id;
}

/** The records-first pick: the highest-scored ELIGIBLE open entry. A
 *  retell/duplicate verdict parks an entry but must not block a
 *  lower-scoring real idea — the score is a within-run rank, not an
 *  absolute judgement, so a duplicate can out-rank every real idea.
 *  Returns null when nothing open carries a score. */
function pickScored(
  store: BacklogStore,
): { id?: string; message: string } | null {
  const top = topEligibleScored(store);
  if (top !== undefined && top.judge !== undefined) {
    return {
      id: top.id,
      message: `judge score ${top.judge.score}/100 (rank ${top.judge.rank}, judged ${top.judge.judged_at.slice(0, 10)})`,
    };
  }
  if (hasScoredEntries(store)) {
    return {
      message:
        "every scored idea was judged a retell or duplicate — the backlog needs new ideas (harvest or add)",
    };
  }
  const deferred = deferredOpenEntries(store);
  if (deferred.length > 0) {
    const until = deferred
      .map((entry) => entry.deferred_until ?? "")
      .sort()
      .at(-1);
    return {
      message: `every open idea is deferred until ${until} (${deferred
        .map((entry) => entry.id)
        .join(", ")}) — the pick waits for the defer dates`,
    };
  }
  return null;
}

/** What a pick round concludes: the chosen idea (`id` absent = refused)
 *  and the human-readable why; `unranked` marks the no-judge-answered
 *  fallback, which skips the staleness re-check (there is no ranking to
 *  go stale). */
export interface TopPick {
  id?: string;
  message: string;
  unranked?: boolean;
}

/** Reuse a complete panel ranking only while its inputs match. Since the
 *  2026-12-06 records-first mandate, an idea the judge already scored is
 *  never re-computed: the pick is the highest stored score among open
 *  entries, and the panel only runs when unjudged ideas remain (it ranks
 *  those, stamps their scores into the store, and the same top-score
 *  read then covers the whole backlog). */
export async function pickTopOpenId(
  repoRoot: string,
  opts?: { seats?: readonly string[] },
): Promise<TopPick> {
  removeLegacyJudgeCaches(repoRoot);
  let store = loadBacklogForJudging(repoRoot);
  if (expectedJudgeIds(store).length === 0) {
    const picked = pickScored(store);
    if (picked === null) {
      return {
        message:
          "no open entries — the backlog needs new ideas (harvest or add)",
      };
    }
    return picked;
  }
  let ranking = readPanelRanking(repoRoot, store);
  if (ranking === null) {
    console.log(
      "  no valid panel ranking for current inputs — running the judge first",
    );
    const code = await runBacklogJudgePanel({
      cwd: repoRoot,
      background: true,
      ...(opts?.seats !== undefined ? { seats: [...opts.seats] } : {}),
    });
    if (code !== 0) {
      // An OUTAGE — not one judge answered (2026-11-28: OpenAI's credits
      // ran out and three nightly checks did not fire while MiniMax sat
      // idle at 100%). The judge RANKS the backlog; it must not gate it:
      // take the oldest open idea instead, and say so wherever the pick
      // is recorded. Every other failure keeps refusing — the judges may
      // well have answered and lost the ranking to a backlog that changed
      // under them, which the next check simply judges again.
      const reason = noJudgeAnswered(repoRoot, store)?.slice(0, 200);
      if (reason === undefined) {
        return {
          message: `panel judge failed (exit ${code}) — no ranking to pick from`,
        };
      }
      const id = oldestOpenId(loadBacklogForJudging(repoRoot));
      if (id === undefined) {
        return {
          message: `no judge answered (${reason}) and no open idea to fall back to`,
        };
      }
      console.log(
        `  ! no judge answered (${reason}) — taking the oldest open idea, unranked: ${id}`,
      );
      return {
        id,
        unranked: true,
        message: `unranked — no judge answered (${reason}), took the oldest open idea`,
      };
    }
    store = loadBacklogForJudging(repoRoot);
    if (expectedJudgeIds(store).length === 0) {
      // The judge scored the last unjudged ideas: the same top-score read
      // as the early exit above now covers the whole backlog. The snapshot
      // it just wrote is keyed to the PRE-scoring inputs, so validating it
      // here would always fail (the mixed-backlog "cannot pick").
      ranking = null;
    } else {
      ranking = readPanelRanking(repoRoot, store);
      if (ranking === null) {
        return {
          message:
            "panel judge wrote no valid ranking for current inputs — cannot pick",
        };
      }
    }
  }
  // The judge stamped scores for the entries it ranked; the pick reads
  // the store so already-scored entries compete on the same 1–100 scale.
  const scoredPick = pickScored(store);
  if (scoredPick !== null) return scoredPick;
  // A judge that wrote only the ranking cache — an older snapshot, or a
  // run that does not stamp the store — still decides: its top eligible
  // row.
  const ranked = topEligible(ranking);
  return ranked === undefined
    ? { message: "panel judge found no eligible ideas" }
    : {
        id: ranked.id,
        message: `panel judge rank ${ranked.rank}${ranked.reason === "" ? "" : `, ${ranked.reason}`}`,
      };
}

// --- publishing ---------------------------------------------------------

/** The public link a finished publish leaves behind, per lane — read
 *  from the upload receipts the lanes write: bilibili's `bvid.txt`,
 *  YouTube's `upload.json` (watchUrl), douyin's `share_url.txt` falling
 *  back to `item_id.txt`. Null when the lane left no readable receipt. */
export function publishLink(
  repoRoot: string,
  slug: string,
  kind: PublishStepKind | "bili-en",
  editionRoot?: string,
): string | null {
  const root =
    editionRoot ??
    (kind.endsWith("-en")
      ? path.join(repoRoot, "projects", slug, "l10n", "en-US")
      : path.join(repoRoot, "projects", slug));
  try {
    if (kind === "wechat-zh") {
      const receipt = JSON.parse(
        readFileSync(path.join(root, "wechat", "upload.json"), "utf8"),
      ) as { watchUrl?: string };
      return receipt.watchUrl || null;
    }
    if (kind.startsWith("bili")) {
      const bvid = readFileSync(
        path.join(root, "bilibili", "bvid.txt"),
        "utf8",
      ).trim();
      return bvid === "" ? null : `https://www.bilibili.com/video/${bvid}`;
    }
    if (kind.startsWith("yt")) {
      const receipt = JSON.parse(
        readFileSync(path.join(root, "youtube", "upload.json"), "utf8"),
      ) as { watchUrl?: string; videoId?: string };
      if (receipt.watchUrl !== undefined && receipt.watchUrl !== "") {
        return receipt.watchUrl;
      }
      return receipt.videoId !== undefined
        ? `https://youtu.be/${receipt.videoId}`
        : null;
    }
    // douyin: the share URL when the lane recorded one, else the item id.
    const sharePath = path.join(root, "douyin", "share_url.txt");
    if (existsSync(sharePath)) {
      const url = readFileSync(sharePath, "utf8").trim();
      if (url !== "") return url;
    }
    const itemId = readFileSync(
      path.join(root, "douyin", "item_id.txt"),
      "utf8",
    ).trim();
    return itemId === "" ? null : `https://www.douyin.com/video/${itemId}`;
  } catch {
    return null;
  }
}

export type PublishStepKind =
  "bili-zh" | "yt-zh" | "yt-en" | "douyin-zh" | "douyin-en" | "wechat-zh";

export interface PublishStep {
  kind: PublishStepKind;
  slug: string;
  repoRoot: string;
  anchors: string[];
}

const BILI_UPLOAD_PY = path.join(
  homedir(),
  ".venvs",
  "biliup",
  "bin",
  "python",
);

function spawnUpload(
  args: string[],
  cwd: string,
): Promise<{ code: number; output: string }> {
  // Promise.withResolvers would be cleaner but the package's TS lib target
  // predates es2024.
  return new Promise((resolve) => {
    const child = spawn(
      BILI_UPLOAD_PY,
      [path.join(cwd, "scripts", "bilibili-upload.py"), ...args],
      {
        cwd,
        env: process.env,
      },
    );
    let output = "";
    child.stdout.on("data", (d: Buffer) => {
      output += d.toString();
      process.stdout.write(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      output += d.toString();
      process.stderr.write(d);
    });
    child.on("error", (err) => {
      output += String(err);
      resolve({ code: 1, output });
    });
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

/** The publishing lanes package their metadata with MiniMax, not the
 *  review-role default (GLM): the GLM lane rejects mythology-adjacent
 *  copy with a contentFilter 400, and its bilibili tags break the
 *  20-char-per-tag cap the uploader enforces (bilibili code 21005).
 *  Both hit the nightly lane on 2026-11-23. Override with
 *  BACKLOG_PUBLISH_MODEL=glm to go back. */
export function publishModel(): "minimax" | "glm" {
  return process.env["BACKLOG_PUBLISH_MODEL"] === "glm" ? "glm" : "minimax";
}

interface WechatUploadReceipt {
  title?: string;
  description?: string;
  topics?: string[];
  width?: number;
  height?: number;
  duration_sec?: number;
  collection?: string;
  visibleType?: number;
  publishedAt?: string;
  /** The platform's own id for this post — the key that joins the
   *  publication to a row in `videos`. The share link does not carry
   *  it, so the receipt is the only place it survives. */
  objectId?: string;
}

/** The WeChat upload receipt, as the backlog keeps it: what the post
 *  said and how it was framed — not only where it lives. */
export function wechatReceipt(
  repoRoot: string,
  slug: string,
): PublishReceipt | null {
  try {
    const raw = JSON.parse(
      readFileSync(
        path.join(repoRoot, "projects", slug, "wechat", "upload.json"),
        "utf8",
      ),
    ) as WechatUploadReceipt;
    if (typeof raw.title !== "string" || raw.title === "") return null;
    const receipt: PublishReceipt = { title: raw.title, source: slug };
    if (raw.description !== undefined) receipt.description = raw.description;
    if (raw.topics !== undefined) receipt.topics = raw.topics;
    if (raw.width !== undefined) receipt.width = raw.width;
    if (raw.height !== undefined) receipt.height = raw.height;
    if (raw.duration_sec !== undefined) receipt.durationSec = raw.duration_sec;
    if (raw.collection !== undefined) receipt.collection = raw.collection;
    if (raw.visibleType !== undefined) receipt.visible = raw.visibleType;
    if (raw.publishedAt !== undefined) receipt.publishedAt = raw.publishedAt;
    // The share link is a short code; the platform's own id is the key
    // that joins this publication to a `videos` row. Recorded here,
    // because the link will never carry it.
    if (raw.objectId !== undefined) receipt.videoId = raw.objectId;
    return receipt;
  } catch {
    return null;
  }
}

/** The real publish step. YouTube stays PRIVATE: testing-mode OAuth apps
 *  lock uploads private anyway, and going public stays a human call in
 *  Studio. bilibili is the channel's public surface, matching every
 *  manual publish so far. */
async function defaultPublish(step: PublishStep): Promise<number> {
  if (step.kind === "wechat-zh") {
    try {
      await publishWechat(step.slug, { cwd: step.repoRoot });
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (step.kind === "yt-zh" || step.kind === "yt-en") {
    const projectArg =
      step.kind === "yt-en"
        ? path.join("projects", step.slug, "l10n", "en-US")
        : step.slug;
    return runYouTube({
      project: projectArg,
      cwd: step.repoRoot,
      upload: true,
      privacy: "private",
      thumbnailProvider: "minimax",
      model: publishModel(),
    });
  }
  if (step.kind === "douyin-zh" || step.kind === "douyin-en") {
    // Douyin is vertical: the command cuts the 16:9 master into 1080x1920
    // (blurred backdrop, nothing cropped) before it uploads. Without an
    // access token it stops at the packaging + the manual checklist — the
    // same non-fatal shape as the other lanes.
    const projectArg =
      step.kind === "douyin-en"
        ? path.join("projects", step.slug, "l10n", "en-US")
        : step.slug;
    return runDouyin({
      project: projectArg,
      cwd: step.repoRoot,
      upload: true,
      cutMode: "inset",
      model: publishModel(),
    });
  }
  const pkg = await runBilibili({
    project: step.slug,
    cwd: step.repoRoot,
    model: publishModel(),
  });
  if (pkg !== 0) return pkg;
  const up = await spawnUpload([step.slug], step.repoRoot);
  return up.code;
}

// --- shorts derivative publishing ---------------------------------------

/** The description of a Shorts upload lives in its own module so the
 *  shorts command can use it without importing the auto-producer (which
 *  imports the shorts command). */
export { shortsDescription };

/** Upload youtube/shorts.mp4 as a YouTube Shorts (private — the human
 *  flips public). Title = topic + #Shorts (100-char cap); description =
 *  the LLM shorts-hook. Failures return non-zero; the mp4 stays on disk. */
async function uploadShortsToYouTube(input: {
  repoRoot: string;
  slug: string;
  topic: string;
  anchors?: string[];
  creds?: YouTubeCredentials;
  shortsPath?: string;
  verticalMaster?: string;
}): Promise<number> {
  let creds: YouTubeCredentials;
  try {
    creds = input.creds ?? (await resolveYouTubeCredentials());
  } catch (err) {
    console.error(`  ! shorts upload skipped: ${(err as Error).message}`);
    return 1;
  }
  const shortsPath =
    input.shortsPath ??
    path.join(input.repoRoot, "projects", input.slug, "youtube", "shorts.mp4");
  const description = shortsDescription(
    path.join(input.repoRoot, "projects", input.slug),
    input.topic,
  );
  const title = `${input.topic} #Shorts`.slice(0, 100);
  const videoBytes = new Uint8Array(readFileSync(shortsPath));
  try {
    const { videoId, watchUrl } = await uploadVideo({
      creds,
      videoBytes,
      title,
      description,
      privacyStatus: "private",
    });
    console.log(
      `  ✓ shorts uploaded: https://youtu.be/${videoId} (${watchUrl})`,
    );
    return 0;
  } catch (err) {
    console.error(`  ! shorts upload failed: ${(err as Error).message}`);
    return 1;
  }
}

// --- the verb -----------------------------------------------------------

interface StageResult {
  stage: string;
  code: number;
  /** Wall time from the previous stage's close to this one's. */
  ms: number;
}

/** "45s" under a minute, else "12m" / "1h12m" — where a slow night went
 *  reads at a glance in the run record. */
export function stageTook(ms: number): string {
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`;
}

/** Exit-code runner for `video backlog auto`. */
/** An en edition owed its render: translate landed, make-en never did —
 *  the 2026-12-26 quota death left exactly this state. The project dir
 *  must still exist; a retired project is an unfulfillable debt. Novels
 *  with pending human gates wait for those first. Oldest debt first. */
export function findEnDebt(
  store: BacklogStore,
  repoRoot: string,
  conditions: string[],
): BacklogEntry | undefined {
  const owed = store.ideas
    .filter(
      (e) =>
        e.progress?.["translate-en"] !== undefined &&
        e.progress?.["make-en"] === undefined,
    )
    .filter((e) => novelGatesPending(e).length === 0)
    .sort((a, b) =>
      String(a.progress?.["translate-en"]).localeCompare(
        String(b.progress?.["translate-en"]),
      ),
    );
  for (const entry of owed) {
    const enRoot = path.join(
      repoRoot,
      "projects",
      slugifyProjectName(entry.topic),
      "l10n",
      "en-US",
    );
    if (existsSync(enRoot)) return entry;
  }
  if (owed.length > 0)
    conditions.push(
      "en debt found but every edition dir is gone (project retired) — skipped",
    );
  return undefined;
}

/** The storyboard's scene count — the paid-image cost proxy until the
 *  footage 判定器 lands: one scene ≈ one generated frame. */
function storyboardSceneCount(root: string): number | undefined {
  try {
    const storyboard = parseYaml(
      readFileSync(path.join(root, "storyboard", "storyboard.yaml"), "utf8"),
    ) as Storyboard;
    return storyboard.scenes.length;
  } catch {
    return undefined;
  }
}

/** Ordering key of the 2026-12-28 recovery lexicography: completion
 *  target met first, then the stored judge score (higher first, absent
 *  last), then the scene count as the paid-image cost proxy (fewer
 *  first, unreadable last). */
function zhResumeKey(
  root: string,
  entry: BacklogEntry,
): { targetMet: boolean; judge: number; scenes: number } {
  const duration = projectDurationSec(root);
  const forecast = duration === null ? null : forecastCompletion(duration);
  return {
    targetMet:
      forecast !== null &&
      duration !== null &&
      duration <= forecast.targetBudgetSec,
    judge: entry.judge?.score ?? -1,
    scenes: storyboardSceneCount(root) ?? Number.POSITIVE_INFINITY,
  };
}

/** A zh film drafted but never made: draft stamped drafting→drafted, the
 *  project dir holds the storyboard, and a quota defer (or a past crash)
 *  stopped before make. Ordered by the recovery lexicography — when the
 *  quota returns, the most valuable affordable film goes first. */
export function findZhResume(
  store: BacklogStore,
  repoRoot: string,
  conditions?: string[],
): BacklogEntry | undefined {
  const ranked = store.ideas
    .filter(
      (e) => e.status === "drafted" && e.progress?.["make-zh"] === undefined,
    )
    .filter((e) => novelGatesPending(e).length === 0)
    .filter((e) =>
      existsSync(
        path.join(
          repoRoot,
          "projects",
          slugifyProjectName(e.topic),
          "storyboard",
          "storyboard.yaml",
        ),
      ),
    )
    .map((entry) => ({
      entry,
      key: zhResumeKey(
        path.join(repoRoot, "projects", slugifyProjectName(entry.topic)),
        entry,
      ),
    }))
    .sort(
      (a, b) =>
        Number(b.key.targetMet) - Number(a.key.targetMet) ||
        b.key.judge - a.key.judge ||
        a.key.scenes - b.key.scenes ||
        a.entry.id.localeCompare(b.entry.id),
    );
  const best = ranked[0];
  if (best !== undefined && conditions !== undefined) {
    const { targetMet, judge, scenes } = best.key;
    conditions.push(
      `zh-resume pick: ${best.entry.id} (completion target ${targetMet ? "met" : "missed"}, judge ${judge < 0 ? "unscored" : `${judge}/100`}, scenes ${Number.isFinite(scenes) ? scenes : "?"})`,
    );
  }
  return best?.entry;
}

export async function runBacklogAuto(
  opts: BacklogAutoOptions,
): Promise<number> {
  if (
    opts.installScheduler === true ||
    opts.removeScheduler === true ||
    opts.schedulerStatus === true
  ) {
    return runBacklogSchedule({
      ...(opts.installScheduler === true ? { install: true } : {}),
      ...(opts.removeScheduler === true ? { remove: true } : {}),
      ...(opts.schedulerStatus === true ? { status: true } : {}),
      kind: "auto",
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.plistDir !== undefined ? { plistDir: opts.plistDir } : {}),
      ...(opts.runLaunchctl !== undefined
        ? { runLaunchctl: opts.runLaunchctl }
        : {}),
    });
  }

  const startedAt = Date.now();
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  const minRemaining = opts.minRemaining ?? 80;
  const conditions: string[] = [];
  const refuse = async (reason: string, code = 0): Promise<number> => {
    conditions.push(reason);
    console.log(`✗ auto not firing: ${reason}`);
    await recordRun(repoRoot, "skipped", conditions, startedAt);
    return code;
  };

  let store: BacklogStore;
  try {
    store = loadBacklogForJudging(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }

  // Quota: both Token Plan windows must hold the bar — a drained weekly
  // window must not be eaten by an afternoon burst.
  let quota: MiniMaxQuota;
  try {
    quota = await fetchMiniMaxQuota(opts.fetchImpl);
  } catch (err) {
    return refuse(`quota unavailable: ${(err as Error).message}`);
  }
  conditions.push(
    `quota: 5h ${quota.intervalRemaining}%${resetNote(quota.intervalResetHours)}, week ${quota.weeklyRemaining}%${resetNote(quota.weeklyResetHours)} (bar ${minRemaining}%)`,
  );

  /** Quota-dead hours still produce. The quota-free half of the pipeline
   *  runs on GLM — draft the judge's top idea, stamp it drafted-unmade,
   *  forecast its completion — and the next healthy window's zh-resume
   *  phase renders it. Owner mandate (2026-12-28): an auto-started run
   *  spends only the subscription providers, and MiniMax is drained, so
   *  generator AND judge seat are glm here; no openai/gemini
   *  pay-per-use provider runs. */
  const runDraftOnlyPhase = async (q: MiniMaxQuota): Promise<number> => {
    conditions.push(
      `phase: draft-only — quota below the bar (5h ${q.intervalRemaining}%, week ${q.weeklyRemaining}%), drafting on GLM instead`,
    );
    const drafting = store.ideas.filter((e) => e.status === "drafting");
    if (drafting.length >= MAX_DRAFTING) {
      const names = drafting.map((e) => e.id).join(", ");
      return refuse(
        `${drafting.length} ideas already drafting (cap ${MAX_DRAFTING}): ${names} — resume or reset them first`,
      );
    }
    const pick = await pickTopOpenId(repoRoot, { seats: ["glm"] });
    if (pick.id === undefined) {
      return refuse(`no pick for the draft-only phase: ${pick.message}`);
    }
    conditions.push(`pick: ${pick.id} (${pick.message})`);
    if (opts.dryRun === true) {
      console.log(`! dry run — would draft-only ${pick.id}, make deferred`);
      await recordRun(repoRoot, "dry-run", conditions, startedAt);
      return 0;
    }
    console.log(`✓ draft-only conditions met — top idea: ${pick.id}`);
    const lock = acquireAutoLock(repoRoot);
    if (!lock.acquired) {
      return refuse(lock.reason);
    }
    const current = loadBacklogStore(repoRoot).ideas.find(
      (e) => e.id === pick.id,
    );
    if (current === undefined) {
      releaseAutoLock(repoRoot);
      return refuse(`selected idea ${pick.id} vanished from the store`);
    }
    // Same auto-approve the make path does: the pick flow stamps
    // drafting→drafted, proposed→idea happens here so a failed draft
    // still leaves an approved idea behind.
    if (current.status === "proposed") {
      const approved = loadBacklogStore(repoRoot);
      const target = approved.ideas.find((e) => e.id === pick.id)!;
      assertTransition(target, "idea");
      target.status = "idea";
      saveBacklogStore(repoRoot, approved);
      regenerateBacklogPage(repoRoot);
      conditions.push("auto-approved the proposed entry");
    }
    const draftCode = await runDraftFromBacklog({
      id: pick.id,
      draft: { cwd: repoRoot, noAsk: true, model: "glm", judgeModel: "glm" },
    });
    if (draftCode !== 0) {
      console.error(
        `✗ stage draft-zh failed (exit ${draftCode}) — entry left in drafting; resume or \`video backlog reset ${pick.id}\``,
      );
      await recordRun(
        repoRoot,
        "failed",
        [...conditions, `failed at draft-zh (exit ${draftCode})`],
        startedAt,
      );
      releaseAutoLock(repoRoot);
      return draftCode;
    }
    const slug = slugifyProjectName(current.topic);
    const forecast = forecastLine(
      projectDurationSec(path.join(repoRoot, "projects", slug)),
    );
    if (forecast !== null) {
      conditions.push(forecast);
      console.log(`  ${forecast}`);
    }
    conditions.push(
      `make deferred (5h ${q.intervalRemaining}%${resetNote(q.intervalResetHours)}, week ${q.weeklyRemaining}%${resetNote(q.weeklyResetHours)}) — the next healthy window's zh-resume phase picks ${pick.id} up`,
    );
    console.log(`✓ draft-only complete — ${pick.id} (projects/${slug})`);
    console.log(
      "⏸ make deferred — quota below the bar; zh-resume picks it up next window",
    );
    await recordRun(
      repoRoot,
      "succeeded",
      [...conditions, "stages: draft-zh"],
      startedAt,
      slug,
      [],
    );
    releaseAutoLock(repoRoot);
    return 0;
  };
  if (
    quota.intervalRemaining < minRemaining ||
    quota.weeklyRemaining < minRemaining
  ) {
    return runDraftOnlyPhase(quota);
  }

  // Idle: no minimax provider record, TTS audio or scene image in the window.
  const idleMinutes = minimaxIdleMinutes(repoRoot);
  const idleText = Number.isFinite(idleMinutes)
    ? `${Math.round(idleMinutes)} min`
    : ">24 h";
  conditions.push(`minimax idle: ${idleText}`);
  if (idleMinutes < IDLE_THRESHOLD_MIN) {
    return refuse(
      `MiniMax worked ${idleText} ago (< ${IDLE_THRESHOLD_MIN} min idle)`,
    );
  }

  // Drafting entries no longer block the run (2026-12-28): drafts are
  // quota-free and may sit in flight; only the make phases are
  // single-flight, and the lock owns that. `backlog status` keeps the
  // stale-drafting warning.

  // Phase selection — one language-render per Token-Plan window. The
  // zh+en double production drained the 5h bucket to 0% mid make-en
  // (2026-12-24/26/28 all died there), and a dead en edition re-draws
  // every frame on retry. So: finish an owed en edition first, then an
  // un-made zh film, then a fresh pick; a fresh film's en tail runs only
  // while the quota still holds the bar.
  const debt = findEnDebt(store, repoRoot, conditions);
  const resume =
    debt === undefined ? findZhResume(store, repoRoot, conditions) : undefined;
  const phase: "en" | "zh-resume" | "zh" =
    debt !== undefined ? "en" : resume !== undefined ? "zh-resume" : "zh";
  let entry: BacklogEntry | undefined = debt ?? resume;
  if (debt !== undefined) {
    conditions.push(`phase: en — ${debt.id} owes make-en (translate done)`);
  } else if (resume !== undefined) {
    conditions.push(`phase: zh-resume — ${resume.id} is drafted but unmade`);
  }
  let pick: TopPick | undefined;
  if (phase === "zh") {
    pick = await pickTopOpenId(repoRoot, { seats: [...AUTO_PANEL_SEATS] });
    if (pick.id === undefined) {
      return refuse(pick.message);
    }
    /** The pick must be what the CURRENT backlog still yields: a judged
     *  pick from a matching ranking, an unranked one from the store
     *  itself. Ranked picks check the store's top judge score when the
     *  run stamped one, and the ranking's top row otherwise. */
    const pickStillCurrent = (): boolean => {
      if (pick?.unranked === true) return oldestOpenId(store) === pick.id;
      const top = topEligibleScored(store);
      if (top !== undefined && top.judge !== undefined) {
        return top.id === pick?.id;
      }
      return topEligible(readPanelRanking(repoRoot, store))?.id === pick?.id;
    };
    try {
      store = loadBacklogForJudging(repoRoot);
    } catch (err) {
      return refuse(
        `backlog changed after ranking: ${(err as Error).message}`,
        1,
      );
    }
    if (!pickStillCurrent()) {
      return refuse(
        "backlog or judge inputs changed after ranking — refusing stale pick",
      );
    }
    conditions.push(`pick: ${pick.id} (${pick.message})`);
    console.log(`✓ conditions met — top idea: ${pick.id}`);
  }

  if (opts.dryRun === true) {
    console.log("! dry run — nothing executed, nothing written");
    await recordRun(repoRoot, "dry-run", conditions, startedAt);
    return 0;
  }

  const lock = acquireAutoLock(repoRoot);
  if (!lock.acquired) {
    return refuse(lock.reason);
  }
  if (phase === "zh" && pick !== undefined) {
    try {
      store = loadBacklogForJudging(repoRoot);
    } catch (err) {
      releaseAutoLock(repoRoot);
      return refuse(
        `backlog changed before drafting: ${(err as Error).message}`,
        1,
      );
    }
    const found = store.ideas.find((e) => e.id === pick.id);
    if (
      found === undefined ||
      (found.status !== "idea" && found.status !== "proposed")
    ) {
      releaseAutoLock(repoRoot);
      return refuse(`selected idea ${pick.id} is no longer open`);
    }
    entry = found;
    // Auto-approve is THIS verb's decision, not the draft's: the pick
    // flow stamps drafting→drafted, but proposed→idea happens here so a
    // mocked or short-circuited draft still leaves an approved idea
    // behind.
    if (entry.status === "proposed") {
      const approved = loadBacklogStore(repoRoot);
      const approvedId = entry.id;
      const target = approved.ideas.find((e) => e.id === approvedId)!;
      assertTransition(target, "idea");
      target.status = "idea";
      saveBacklogStore(repoRoot, approved);
      regenerateBacklogPage(repoRoot);
      conditions.push("auto-approved the proposed entry");
    }
  }
  if (entry === undefined) {
    releaseAutoLock(repoRoot);
    return refuse("phase selected without an entry");
  }
  const slug = slugifyProjectName(entry.topic);
  const stages: StageResult[] = [];
  let stageStartedAt = Date.now();
  /** Closes a stage with its wall time. The timer covers the stretch
   *  since the previous stage closed, so the run record's stage trace
   *  is also a timing breakdown of the night. */
  const record = (stage: string, code: number, elapsedMs?: number): void => {
    const now = Date.now();
    stages.push({ stage, code, ms: elapsedMs ?? now - stageStartedAt });
    stageStartedAt = now;
  };
  const stageTrace = (): string[] =>
    stages.map((s) => `${s.stage} ${stageTook(s.ms)}`);
  const publishFailures: string[] = [];
  const fail = async (
    stage: string,
    code: number,
    elapsedMs?: number,
  ): Promise<number> => {
    record(stage, code, elapsedMs);
    console.error(
      `✗ stage ${stage} failed (exit ${code}) — entry left in drafting; resume or \`video backlog reset ${entry.id}\``,
    );
    await recordRun(
      repoRoot,
      "failed",
      [...conditions, ...stageTrace(), `failed at ${stage} (exit ${code})`],
      startedAt,
      slug,
    );
    releaseAutoLock(repoRoot);
    return code;
  };

  /** Re-check both Token-Plan windows before an expensive stage. The
   *  entry gate ran at T0; a draft can burn most of a window before make
   *  starts (measured 2026-12-26: draft-zh 25m drained the bucket).
   *  Fail-closed: an unavailable quota read defers too. */
  const quotaGate = async (stage: string): Promise<boolean> => {
    let q: MiniMaxQuota;
    try {
      q = await fetchMiniMaxQuota(opts.fetchImpl);
    } catch (err) {
      conditions.push(
        `quota at ${stage}: unavailable — ${(err as Error).message}`,
      );
      return false;
    }
    conditions.push(
      `quota at ${stage}: 5h ${q.intervalRemaining}%, week ${q.weeklyRemaining}% (bar ${minRemaining}%)`,
    );
    return (
      q.intervalRemaining >= minRemaining && q.weeklyRemaining >= minRemaining
    );
  };

  /** A defer is a clean stop, not a failure: the work done so far is on
   *  disk, the store stamps say what is missing, and the next window's
   *  phase selection picks the debt up. */
  const deferRun = async (why: string): Promise<number> => {
    conditions.push(`deferred — ${why}; the next window picks it up`);
    console.log(`⏸ deferred — ${why}`);
    await recordRun(
      repoRoot,
      "skipped",
      [...conditions, ...stageTrace()],
      startedAt,
      slug,
    );
    releaseAutoLock(repoRoot);
    return 0;
  };

  const zhRoot = path.join(repoRoot, "projects", slug);
  const anchors = entry.anchors ?? [];
  let enRan = false;

  const reportRender = async (root: string, lang: string): Promise<void> => {
    let note: string;
    try {
      const storyboard = parseYaml(
        readFileSync(path.join(root, "storyboard", "storyboard.yaml"), "utf8"),
      ) as Storyboard;
      if (storyboard.scenes.length === 0) {
        note = "storyboard has no scenes";
      } else {
        const coverage = await inspectFootage(root, storyboard.scenes);
        note =
          coverage.errors.length === 0
            ? "footage exists but is unused — make-footage is operator-only"
            : "no footage — stills only";
      }
    } catch (error) {
      note = `footage check failed: ${(error as Error).message}`;
    }
    const decision = `render ${lang}: make (${note})`;
    conditions.push(decision);
    console.log(`▷ ${decision}`);
  };

  const publishOne = async (kind: PublishStepKind): Promise<void> => {
    const started = Date.now();
    const code = await (opts.runPublish ?? defaultPublish)({
      kind,
      slug,
      repoRoot,
      anchors,
    });
    record(`publish-${kind}`, code, Date.now() - started);
    if (code !== 0) {
      publishFailures.push(`publish-${kind}`);
      console.error(
        `  ! publish-${kind} failed (exit ${code}) — non-fatal: the MP4s are produced, retry the upload by hand`,
      );
    }
    if (code === 0 || kind === "wechat-zh") {
      // Record the outcome in the store — the save itself pushes to
      // Cloudflare — so a deleted projects/ dir cannot un-know it: the
      // public lane is what
      // `backlog status` counts as published, and every lane's link is
      // kept on the entry.
      const stages: string[] = [];
      const link = publishLink(repoRoot, slug, kind);
      if (kind === "bili-zh") {
        stages.push("publish-zh");
      } else if (kind === "wechat-zh" && code === 0 && link !== null) {
        stages.push("publish-wechat-zh");
      }
      if (stages.length > 0) recordProgress(repoRoot, slug, stages);
      if (link !== null) recordLinks(repoRoot, slug, { [kind]: link });
      if (kind === "wechat-zh" && code === 0) {
        // The receipt carries what the post said; the backlog keeps it
        // next to the link, so the idea knows what went out.
        const receipt = wechatReceipt(repoRoot, slug);
        if (receipt !== null) recordPublish(repoRoot, slug, kind, receipt);
      }
    }
  };

  // The en-debt phase: finish a translated-but-unmade edition. Its zh
  // lanes were published by the run that made the zh film; only the en
  // render and the en lanes are owed. The en make adopts the base
  // edition's frames — a debt retry must not re-draw them.
  if (phase === "en") {
    const enRoot = l10nRootOrThrow(zhRoot, "en-US");
    const approveEn = await approveCheckpoint(enRoot, { stage: "storyboard" });
    if (!approveEn.ok) return fail("approve-storyboard-en", 1);
    record("approve-storyboard-en", 0);
    await reportRender(enRoot, "en-US");
    if (!(await quotaGate("make-en"))) {
      return deferRun("quota below the bar at make-en");
    }
    const makeEnCode = await runMakeCli({
      project: slug,
      lang: "en-US",
      cwd: repoRoot,
      reuseImages: true,
    });
    if (makeEnCode !== 0) return fail("make-en", makeEnCode);
    record("make-en", 0);
    for (const kind of ["yt-en", "douyin-en"] as const) {
      await publishOne(kind);
    }
    if (!opts.noShorts) {
      const verticalRoot = path.join(enRoot, "vertical");
      const master = path.join(verticalRoot, "output", "final-mixed.mp4");
      const shortsPath = path.join(verticalRoot, "youtube", "shorts.mp4");
      const edition = path.relative(path.join(repoRoot, "projects"), enRoot);
      try {
        const verticalCode = await runVertical({
          project: enRoot,
          cwd: repoRoot,
        });
        record("vertical-en", verticalCode);
        if (verticalCode !== 0) throw new Error("vertical render failed");
        const shortsCode = await runShorts({
          project: verticalRoot,
          cwd: repoRoot,
        });
        record("shorts-en", shortsCode);
        if (shortsCode !== 0 || !existsSync(shortsPath))
          throw new Error("Shorts export missing");
        const upCode = await (opts.uploadShorts ?? uploadShortsToYouTube)({
          repoRoot,
          slug: edition,
          topic: entry.topic,
          shortsPath,
          verticalMaster: master,
          ...(entry.anchors !== undefined ? { anchors: entry.anchors } : {}),
          ...(opts.shortsCredentials !== undefined
            ? { creds: opts.shortsCredentials }
            : {}),
        });
        record("shorts-upload-en", upCode);
        if (upCode !== 0) publishFailures.push("shorts-upload-en");
        conditions.push(`Shorts en: ${path.relative(repoRoot, shortsPath)}`);
      } catch (error) {
        console.error(
          `✗ ${edition}: ${error} — retry video vertical "${enRoot}" and video shorts "${verticalRoot}"`,
        );
      }
    }
    await recordRun(
      repoRoot,
      "succeeded",
      [
        ...conditions,
        ...stageTrace(),
        ...publishFailures.map((f) => `publish failed (non-fatal): ${f}`),
      ],
      startedAt,
      slug,
    );
    releaseAutoLock(repoRoot);
    console.log(`✓ auto complete (en debt) — ${slug}`);
    console.log(`  en: projects/${slug}/l10n/en-US/output/final-mixed.mp4`);
    return 0;
  }

  console.log(
    `▷ auto-producing ${entry.id} (project: ${slug}) zh${
      phase === "zh-resume" ? " (resume)" : " + en-US"
    }`,
  );
  if (phase === "zh") {
    // Owner mandate (2026-12-28): auto spends only the subscription
    // providers. GLM writes (keeps the Token Plan for images/TTS);
    // MiniMax judges — the cross-model review loop keeps its second
    // model, and both are plan-backed.
    const draftCode = await runDraftFromBacklog({
      id: entry.id,
      draft: {
        cwd: repoRoot,
        noAsk: true,
        model: "glm",
        judgeModel: "minimax",
      },
    });
    if (draftCode !== 0) return fail("draft-zh", draftCode);
    record("draft-zh", 0);

    // Novel gates (2026-12-07 operator mandate): a fiction adaptation
    // stops here. The beat-by-beat original-text comparison and the
    // character designs need a human; the paid stages (character refs,
    // keyframes, footage, TTS, render) must not start before both are
    // approved. The session that gets each approval stamps the receipt
    // (`video backlog record <slug> script-review|characters`); `backlog
    // status` then names the remaining gate and the continue command.
    if (entry.kind === "novel") {
      conditions.push(
        "novel: stopped after draft — script-review + characters need human approval",
      );
      console.log("⏸ 小说改编 — 起草完成，停在两道人工审批门前：");
      console.log(
        `  1. 原文对照（逐节拍对照表交用户裁决）→ video backlog record ${slug} script-review`,
      );
      console.log(
        `  2. 人物定妆（HTML 交用户裁决）→ video backlog record ${slug} characters`,
      );
      await recordRun(
        repoRoot,
        "awaiting-approval",
        [...conditions, ...stageTrace()],
        startedAt,
        slug,
      );
      releaseAutoLock(repoRoot);
      return 0;
    }
  }

  // make's render step gates on an approved storyboard (measured
  // 2026-11-19: render-preview refused without it). The gate exists so a
  // human reads the storyboard — the auto run reads it by construction:
  // the article was just judged ≥90 by the cross-model review loop.
  const approveZh = await approveCheckpoint(zhRoot, { stage: "storyboard" });
  if (!approveZh.ok) return fail("approve-storyboard-zh", 1);
  record("approve-storyboard-zh", 0);

  // make-footage is operator-only (2026-12-11 cost mandate): the auto
  // lane renders from the scene stills and never spends on footage. A
  // clip sitting on disk is left alone — only an operator decides to
  // pay for footage, with `video make-footage`.
  await reportRender(zhRoot, "zh");
  if (!(await quotaGate("make-zh"))) {
    return deferRun("quota below the bar at make-zh");
  }
  const makeZhCode = await runMakeCli({
    project: slug,
    cwd: repoRoot,
  });
  if (makeZhCode !== 0) return fail("make-zh", makeZhCode);
  record("make-zh", 0);
  // These steps read the same finished Chinese project and write to
  // separate directories. Join both before moving to the English render.
  const [wechat, translation] = await Promise.allSettled([
    publishOne("wechat-zh"),
    (async () => {
      const started = Date.now();
      const code = await runTranslate({
        project: slug,
        lang: "en-US",
        cwd: repoRoot,
        model: "glm", // owner mandate: auto spends only minimax+glm
      });
      return { code, elapsedMs: Date.now() - started };
    })(),
  ]);
  if (wechat.status === "rejected") throw wechat.reason;
  if (translation.status === "rejected") throw translation.reason;
  const { code: translateCode, elapsedMs: translateMs } = translation.value;
  if (translateCode !== 0)
    return fail("translate-en", translateCode, translateMs);
  record("translate-en", 0, translateMs);

  // One language-render per window: the gate decides whether this run
  // continues into make-en or hands the edition to the next run's en
  // phase (the store stamps say what is missing).
  if (!(await quotaGate("make-en"))) {
    return deferRun("quota below the bar at make-en");
  }

  const enRoot = l10nRootOrThrow(zhRoot, "en-US");
  const approveEn = await approveCheckpoint(enRoot, { stage: "storyboard" });
  if (!approveEn.ok) return fail("approve-storyboard-en", 1);
  record("approve-storyboard-en", 0);

  await reportRender(enRoot, "en-US");
  const makeEnCode = await runMakeCli({
    project: slug,
    lang: "en-US",
    cwd: repoRoot,
    reuseImages: true,
  });
  if (makeEnCode !== 0) return fail("make-en", makeEnCode);
  record("make-en", 0);
  enRan = true;

  // Bilibili auto-publishes the Chinese edition. The English edition
  // rides its own lanes once its render is in. Upload failures are
  // non-fatal. Lane order matches the operator's checklist: zh lanes
  // first, en lanes right after their language's render.
  const lanes: PublishStepKind[] = ["bili-zh", "yt-zh"];
  if (enRan) lanes.push("yt-en");
  // douyin lanes suspended 2027-01-01 by owner order (restore on notice):
  // lanes.push("douyin-zh");
  // if (enRan) lanes.push("douyin-en");
  for (const kind of lanes) {
    await publishOne(kind);
  }
  if (publishFailures.length === 0) {
    console.log(
      "✓ published: bilibili zh (public), YouTube zh+en (private), 微信视频号 zh (public)",
    );
  }
  // zhihu companion reminder removed 2027-01-01 — the zhihu publishing plan
  // was canceled outright by the owner.

  const missingShorts: string[] = [];
  if (!opts.noShorts) {
    const verticalTargets: readonly (readonly ["zh" | "en", string])[] = enRan
      ? [
          ["zh", zhRoot],
          ["en", enRoot],
        ]
      : [["zh", zhRoot]];
    for (const [language, root] of verticalTargets) {
      const edition = path.relative(path.join(repoRoot, "projects"), root);
      const verticalRoot = path.join(root, "vertical");
      const master = path.join(verticalRoot, "output", "final-mixed.mp4");
      const shortsPath = path.join(verticalRoot, "youtube", "shorts.mp4");
      try {
        const verticalCode = await runVertical({
          project: root,
          cwd: repoRoot,
        });
        record(`vertical-${language}`, verticalCode);
        if (verticalCode !== 0) throw new Error("vertical render failed");
        const shortsCode = await runShorts({
          project: verticalRoot,
          cwd: repoRoot,
        });
        record(`shorts-${language}`, shortsCode);
        if (shortsCode !== 0 || !existsSync(shortsPath))
          throw new Error("Shorts export missing");
      } catch (error) {
        missingShorts.push(language);
        console.error(
          `✗ ${edition}: ${error} — retry video vertical "${root}" and video shorts "${verticalRoot}"`,
        );
        continue;
      }

      conditions.push(
        `Shorts ${language}: ${path.relative(repoRoot, shortsPath)}`,
      );
      const englishTitle = path.join(root, "youtube", "title.txt");
      const topic =
        language === "zh"
          ? entry.topic
          : (existsSync(englishTitle) &&
              readFileSync(englishTitle, "utf8").trim()) ||
            (existsSync(path.join(root, "article.md")) &&
              readFileSync(path.join(root, "article.md"), "utf8").match(
                /^# (.+)$/m,
              )?.[1]) ||
            "English edition";
      if (language === "zh") {
        // TikTok lane reserved: metadata lands as JSON; the upload itself
        // awaits the Content Posting API (app review) — upload manually.
        const hookPath = path.join(
          repoRoot,
          "projects",
          slug,
          "youtube",
          "shorts-hook.txt",
        );
        const tiktokDir = path.join(repoRoot, "projects", slug, "tiktok");
        mkdirSync(tiktokDir, { recursive: true });
        writeFileSync(
          path.join(tiktokDir, "package.json"),
          JSON.stringify(
            {
              platform: "tiktok",
              video: path.relative(
                path.join(repoRoot, "projects", slug),
                shortsPath,
              ),
              master: path.relative(
                path.join(repoRoot, "projects", slug),
                master,
              ),
              title: entry.topic,
              description: existsSync(hookPath)
                ? readFileSync(hookPath, "utf8").trim()
                : "",
              tags: entry.anchors ?? [],
              visibility: "public",
              note: "TikTok API lane reserved (Content Posting API needs app review) — upload manually at tiktok.com",
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
      }
      const upCode = await (opts.uploadShorts ?? uploadShortsToYouTube)({
        repoRoot,
        slug: edition,
        topic,
        shortsPath,
        verticalMaster: master,
        ...(entry.anchors !== undefined ? { anchors: entry.anchors } : {}),
        ...(opts.shortsCredentials !== undefined
          ? { creds: opts.shortsCredentials }
          : {}),
      });
      record(`shorts-upload-${language}`, upCode);
      if (upCode !== 0) publishFailures.push(`shorts-upload-${language}`);
    }
  }
  if (missingShorts.length > 0)
    return fail(`shorts-${missingShorts.join("+")}`, 1);

  await recordRun(
    repoRoot,
    "succeeded",
    [
      ...conditions,
      ...stageTrace(),
      ...publishFailures.map((f) => `publish failed (non-fatal): ${f}`),
    ],
    startedAt,
    slug,
  );
  releaseAutoLock(repoRoot);
  console.log(`✓ auto complete — ${slug}`);
  console.log(`  zh: projects/${slug}/output/final-mixed.mp4`);
  if (enRan)
    console.log(`  en: projects/${slug}/l10n/en-US/output/final-mixed.mp4`);
  console.log(`  manual uploads: Bilibili en (optional), Zhihu`);
  return 0;
}

/** RunRecord has no free-form field, so the evaluated conditions land in
 *  `error` — for a skipped run it IS the reason, for a success it is the
 *  stage trace. "skipped"/"dry-run" collapse onto "succeeded": the check
 *  itself completed; the decision lives in `error`. */
async function recordRun(
  repoRoot: string,
  status: "skipped" | "dry-run" | "failed" | "succeeded" | "awaiting-approval",
  conditions: string[],
  startedAt: number,
  slug?: string,
  /** Explicit artifacts — the draft-only pass has no MP4s yet, so it
   *  passes [] instead of the make-run defaults. */
  outputFiles?: string[],
): Promise<void> {
  try {
    await writeRun(repoRoot, {
      run_id: formatRunId("backlog-auto"),
      stage: "backlog-auto",
      status:
        status === "failed" ? ("failed" as const) : ("succeeded" as const),
      actor: "agent" as const,
      tool: "video-backlog",
      input_commit: safeGitHead(repoRoot),
      input_files: ["backlog.yaml", "backlog-archive.yaml"],
      output_files:
        outputFiles ??
        (slug !== undefined && status === "succeeded"
          ? [
              `projects/${slug}/output/final-mixed.mp4`,
              `projects/${slug}/l10n/en-US/output/final-mixed.mp4`,
            ]
          : []),
      created_at: new Date().toISOString(),
      duration_ms: Date.now() - startedAt,
      provider: "minimax+glm",
      model: "token-plan",
      ...(conditions.length > 0 ? { error: conditions.join(" | ") } : {}),
    });
  } catch {
    // A run-record write must never turn a skip into a crash.
  }
}

export function addAutoCommand(backlog: Command): void {
  backlog
    .command("auto")
    .description(
      "spare-capacity producer: when MiniMax is idle 1h and ≥80% quota remains, draft+render the judge's top idea in zh and en-US",
    )
    .option(
      "--dry-run",
      "evaluate the trigger conditions and would-pick only — no pipeline, no store writes",
    )
    .option(
      "--min-remaining <n>",
      "required remaining percent in both Token Plan windows (default 80)",
      (v) => parseInt(v, 10),
    )
    .option(
      "--install-scheduler",
      "install the daily (01:00 and 11:00) launchd LaunchAgent for this check",
    )
    .option("--remove-scheduler", "remove the auto-producer LaunchAgent")
    .option("--scheduler-status", "report the auto-producer LaunchAgent state")
    .option(
      "--no-shorts",
      "skip both language editions of Shorts and their uploads",
    )
    .option(
      "--shorts-provider <provider>",
      "shorts generation: mock (ffmpeg preserves the landscape frame in a vertical inset, default, free) | minimax (AI vertical clip, spends quota)",
    )
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(
      async (opts: {
        dryRun?: boolean;
        minRemaining?: number;
        installScheduler?: boolean;
        removeScheduler?: boolean;
        schedulerStatus?: boolean;
        noShorts?: boolean;
        shortsProvider?: string;
        cwd?: string;
      }) => {
        process.exitCode = await runBacklogAuto({
          ...(opts.dryRun === true ? { dryRun: true } : {}),
          ...(opts.minRemaining !== undefined
            ? { minRemaining: opts.minRemaining }
            : {}),
          ...(opts.installScheduler === true ? { installScheduler: true } : {}),
          ...(opts.removeScheduler === true ? { removeScheduler: true } : {}),
          ...(opts.schedulerStatus === true ? { schedulerStatus: true } : {}),
          ...(opts.noShorts === true ? { noShorts: true } : {}),
          ...(opts.shortsProvider !== undefined
            ? { shortsProvider: opts.shortsProvider as "mock" | "minimax" }
            : {}),
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        });
      },
    );
}
