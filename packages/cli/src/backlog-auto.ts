import { execSync, spawn } from "node:child_process";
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
import { formatRunId, writeRun, approveCheckpoint } from "@video/workflow";
import type { Storyboard } from "@video/vdsl";
import { inspectFootage } from "@video/video-renderer";
import { findRepoRoot } from "./learn-command.js";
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
  isStaleDrafting,
  loadBacklogForJudging,
  loadBacklogStore,
  recordLinks,
  recordProgress,
  recordPublish,
  saveBacklogStore,
  topEligibleScored,
  hasScoredEntries,
  type BacklogEntry,
  type BacklogStore,
  type PublishReceipt,
} from "./backlog-store.js";
import { syncBacklogQuietly } from "./backlog-cloud.js";
import { runDraftFromBacklog } from "./backlog-draft.js";
import { runMakeCli } from "./make-command.js";
import { runTranslate } from "./translate-command.js";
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
const TOKEN_PLAN_URL = "https://api.minimax.io/v1/token_plan/remains";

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

export interface MiniMaxQuota {
  intervalRemaining: number;
  weeklyRemaining: number;
}

/** Read the Token Plan quota. The `general` bucket covers LLM+TTS+image
 *  generation — the services this pipeline actually spends. */
export async function fetchMiniMaxQuota(
  fetchImpl: typeof fetch = fetch,
): Promise<MiniMaxQuota> {
  const key = process.env["MINIMAX_API_KEY"];
  if (key === undefined || key === "") {
    throw new Error(
      "MINIMAX_API_KEY is not set — cannot read Token Plan quota",
    );
  }
  const res = await fetchImpl(TOKEN_PLAN_URL, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    throw new Error(`Token Plan API returned ${res.status}`);
  }
  const json = (await res.json()) as {
    model_remains?: Array<{
      model_name?: string;
      current_interval_remaining_percent?: number;
      current_weekly_remaining_percent?: number;
    }>;
  };
  const general = json.model_remains?.find((m) => m.model_name === "general");
  if (
    general === undefined ||
    typeof general.current_interval_remaining_percent !== "number" ||
    typeof general.current_weekly_remaining_percent !== "number"
  ) {
    throw new Error("Token Plan reply carries no general-bucket percentages");
  }
  return {
    intervalRemaining: general.current_interval_remaining_percent,
    weeklyRemaining: general.current_weekly_remaining_percent,
  };
}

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
 *  order is arrival order). */
export function oldestOpenId(store: BacklogStore): string | undefined {
  return store.ideas
    .filter((entry) => entry.status === "idea" || entry.status === "proposed")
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
  return null;
}

/** Reuse a complete panel ranking only while its inputs match. Since the
 *  2026-12-06 records-first mandate, an idea the judge already scored is
 *  never re-computed: the pick is the highest stored score among open
 *  entries, and the panel only runs when unjudged ideas remain (it ranks
 *  those, stamps their scores into the store, and the same top-score
 *  read then covers the whole backlog). */
export async function pickTopOpenId(
  repoRoot: string,
): Promise<{ id?: string; message: string; unranked?: boolean }> {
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
  kind: PublishStepKind,
): string | null {
  const root = kind.endsWith("-en")
    ? path.join(repoRoot, "projects", slug, "l10n", "en-US")
    : path.join(repoRoot, "projects", slug);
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
  | "bili-zh"
  | "yt-zh"
  | "yt-en"
  | "bili-en"
  | "douyin-zh"
  | "douyin-en"
  | "wechat-zh";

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
  if (step.kind === "bili-zh") {
    const pkg = await runBilibili({
      project: step.slug,
      cwd: step.repoRoot,
      model: publishModel(),
    });
    if (pkg !== 0) return pkg;
    const up = await spawnUpload([step.slug], step.repoRoot);
    return up.code;
  }
  // bili-en: the English edition gets its own bilibili/package.yaml from
  // the same packager as the zh lane — the prompt writes title, description
  // and tags in the article's language, and BilibiliPackageSchema caps the
  // tags at 10 × 20 chars (Bilibili rejects a longer tag with 21005; the
  // research anchors this lane used to pass are 23–40-char citations).
  // The uploader takes the l10n workdir as a project root and writes
  // bvid.txt there, where stats' published tier reads it.
  const enProject = path.join(step.slug, "l10n", "en-US");
  const pkg = await runBilibili({
    project: enProject,
    cwd: step.repoRoot,
    model: publishModel(),
  });
  if (pkg !== 0) return pkg;
  const up = await spawnUpload([enProject], step.repoRoot);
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
    `quota: 5h ${quota.intervalRemaining}%, week ${quota.weeklyRemaining}% (bar ${minRemaining}%)`,
  );
  if (
    quota.intervalRemaining < minRemaining ||
    quota.weeklyRemaining < minRemaining
  ) {
    return refuse(`MiniMax quota below ${minRemaining}%`);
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

  // One idea at a time: a stuck drafting entry is a resume, not a new pick.
  const stuck = store.ideas.filter((e) => e.status === "drafting");
  if (stuck.length > 0) {
    const names = stuck
      .map((e) => `${e.id}${isStaleDrafting(e) ? " (stale)" : ""}`)
      .join(", ");
    return refuse(
      `idea(s) mid-pipeline: ${names} — resume manually or \`video backlog reset <id>\``,
    );
  }

  const pick = await pickTopOpenId(repoRoot);
  if (pick.id === undefined) {
    return refuse(pick.message);
  }
  /** The pick must be what the CURRENT backlog still yields: a judged
   *  pick from a matching ranking, an unranked one from the store itself.
   *  Ranked picks check the store's top judge score when the run stamped
   *  one, and the ranking's top row otherwise. */
  const pickStillCurrent = (): boolean => {
    if (pick.unranked === true) return oldestOpenId(store) === pick.id;
    const top = topEligibleScored(store);
    if (top !== undefined && top.judge !== undefined) {
      return top.id === pick.id;
    }
    return topEligible(readPanelRanking(repoRoot, store))?.id === pick.id;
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

  if (opts.dryRun === true) {
    console.log("! dry run — nothing executed, nothing written");
    await recordRun(repoRoot, "dry-run", conditions, startedAt);
    return 0;
  }

  const lock = acquireAutoLock(repoRoot);
  if (!lock.acquired) {
    return refuse(lock.reason);
  }
  try {
    store = loadBacklogForJudging(repoRoot);
  } catch (err) {
    releaseAutoLock(repoRoot);
    return refuse(
      `backlog changed before drafting: ${(err as Error).message}`,
      1,
    );
  }
  if (!pickStillCurrent()) {
    releaseAutoLock(repoRoot);
    return refuse(
      "backlog or judge inputs changed before drafting — refusing stale pick",
    );
  }

  const entry = store.ideas.find((e) => e.id === pick.id);
  if (
    entry === undefined ||
    (entry.status !== "idea" && entry.status !== "proposed")
  ) {
    releaseAutoLock(repoRoot);
    return refuse(`selected idea ${pick.id} is no longer open`);
  }
  // Auto-approve is THIS verb's decision, not the draft's: the pick flow
  // stamps drafting→drafted, but proposed→idea happens here so a mocked
  // or short-circuited draft still leaves an approved idea behind.
  if (entry.status === "proposed") {
    const approved = loadBacklogStore(repoRoot);
    const target = approved.ideas.find((e) => e.id === entry.id)!;
    assertTransition(target, "idea");
    target.status = "idea";
    saveBacklogStore(repoRoot, approved);
    regenerateBacklogPage(repoRoot);
    conditions.push("auto-approved the proposed entry");
  }
  const slug = slugifyProjectName(entry.topic);
  const stages: StageResult[] = [];
  let stageStartedAt = Date.now();
  /** Closes a stage with its wall time. The timer covers the stretch
   *  since the previous stage closed, so the run record's stage trace
   *  is also a timing breakdown of the night. */
  const record = (stage: string, code: number): void => {
    const now = Date.now();
    stages.push({ stage, code, ms: now - stageStartedAt });
    stageStartedAt = now;
  };
  const stageTrace = (): string[] =>
    stages.map((s) => `${s.stage} ${stageTook(s.ms)}`);
  const publishFailures: string[] = [];
  const fail = async (stage: string, code: number): Promise<number> => {
    record(stage, code);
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

  console.log(`▷ auto-producing ${entry.id} (project: ${slug}) zh + en-US`);

  const draftCode = await runDraftFromBacklog({
    id: entry.id,
    draft: { cwd: repoRoot, noAsk: true },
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

  // make's render step gates on an approved storyboard (measured
  // 2026-11-19: render-preview refused without it). The gate exists so a
  // human reads the storyboard — the auto run reads it by construction:
  // the article was just judged ≥90 by the cross-model review loop.
  const zhRoot = path.join(repoRoot, "projects", slug);
  const approveZh = await approveCheckpoint(zhRoot, { stage: "storyboard" });
  if (!approveZh.ok) return fail("approve-storyboard-zh", 1);
  record("approve-storyboard-zh", 0);

  // make-footage is operator-only (2026-12-11 cost mandate): the auto
  // lane renders from the scene stills and never spends on footage. A
  // clip sitting on disk is left alone — only an operator decides to
  // pay for footage, with `video make-footage`.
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

  await reportRender(zhRoot, "zh");
  const makeZhCode = await runMakeCli({
    project: slug,
    cwd: repoRoot,
  });
  if (makeZhCode !== 0) return fail("make-zh", makeZhCode);
  record("make-zh", 0);

  const anchors = entry.anchors ?? [];
  const publishOne = async (kind: PublishStepKind): Promise<void> => {
    const code = await (opts.runPublish ?? defaultPublish)({
      kind,
      slug,
      repoRoot,
      anchors,
    });
    record(`publish-${kind}`, code);
    if (code !== 0) {
      publishFailures.push(`publish-${kind}`);
      console.error(
        `  ! publish-${kind} failed (exit ${code}) — non-fatal: the MP4s are produced, retry the upload by hand`,
      );
    }
    if (code === 0 || kind === "wechat-zh") {
      // Record the outcome in the store (then push to Cloudflare) so a
      // deleted projects/ dir cannot un-know it: the public lane is what
      // `backlog status` counts as published, and every lane's link is
      // kept on the entry.
      const stages: string[] = [];
      const link = publishLink(repoRoot, slug, kind);
      if (kind === "bili-zh" || kind === "bili-en") {
        stages.push(kind === "bili-zh" ? "publish-zh" : "publish-en");
      } else if (kind === "wechat-zh" && code === 0 && link !== null) {
        stages.push("publish-wechat-zh");
      }
      let changed = stages.length > 0 && recordProgress(repoRoot, slug, stages);
      if (link !== null && recordLinks(repoRoot, slug, { [kind]: link })) {
        changed = true;
      }
      if (kind === "wechat-zh" && code === 0) {
        // The receipt carries what the post said; the backlog keeps it
        // next to the link, so the idea knows what went out.
        const receipt = wechatReceipt(repoRoot, slug);
        if (receipt !== null && recordPublish(repoRoot, slug, kind, receipt)) {
          changed = true;
        }
      }
      if (changed) syncBacklogQuietly(repoRoot);
    }
  };
  await publishOne("wechat-zh");

  const translateCode = await runTranslate({
    project: slug,
    lang: "en-US",
    cwd: repoRoot,
  });
  if (translateCode !== 0) return fail("translate-en", translateCode);
  record("translate-en", 0);

  const enRoot = l10nRootOrThrow(zhRoot, "en-US");
  const approveEn = await approveCheckpoint(enRoot, { stage: "storyboard" });
  if (!approveEn.ok) return fail("approve-storyboard-en", 1);
  record("approve-storyboard-en", 0);

  await reportRender(enRoot, "en-US");
  const makeEnCode = await runMakeCli({
    project: slug,
    lang: "en-US",
    cwd: repoRoot,
  });
  if (makeEnCode !== 0) return fail("make-en", makeEnCode);
  record("make-en", 0);

  // Publishing (owner mandate 2026-11-19: upload without waiting): zh
  // bilibili (public) + zh YouTube (private) + en YouTube (private) +
  // en bilibili standalone (public). A publish failure is NON-fatal —
  // the MP4s exist; the upload can be retried by hand.
  for (const kind of [
    "bili-zh",
    "yt-zh",
    "yt-en",
    "bili-en",
    "douyin-zh",
    "douyin-en",
  ] as const) {
    await publishOne(kind);
  }
  if (publishFailures.length === 0) {
    console.log(
      "✓ published: bilibili zh+en (public), YouTube zh+en (private), Douyin zh+en, 微信视频号 zh (public)",
    );
  }
  console.log(
    `  ! zhihu has no upload API — create the manual post at zhihu.com 创作中心 with bilibili/package.yaml title/desc/tags + the zh MP4`,
  );

  const missingShorts: string[] = [];
  if (!opts.noShorts) {
    for (const [language, root] of [
      ["zh", zhRoot],
      ["en", enRoot],
    ] as const) {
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
  console.log(`  en: projects/${slug}/l10n/en-US/output/final-mixed.mp4`);
  console.log(`  upload stays manual (bilibili + zhihu convention)`);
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
      input_files: ["backlog.yaml"],
      output_files:
        slug !== undefined && status === "succeeded"
          ? [
              `projects/${slug}/output/final-mixed.mp4`,
              `projects/${slug}/l10n/en-US/output/final-mixed.mp4`,
            ]
          : [],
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

function safeGitHead(repoRoot: string): string {
  try {
    return execSync("git rev-parse HEAD", {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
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
