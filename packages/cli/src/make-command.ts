import type { Command } from "commander";
import path from "node:path";
import {
  computeMakeImpact,
  formatImpact,
  parseImageSourcesMode,
  parseVideoSourcesMode,
  runMake,
  type ImageSourcesMode,
  type ImageProviderName,
  type VideoSourcesMode,
} from "@video/make";
import { resolveProjectDir } from "./project-path.js";
import { l10nRootOrThrow } from "./translate-command.js";
import { findRepoRoot } from "./learn-command.js";
import {
  loadBacklogStore,
  novelGatesPending,
  recordMakePartial,
  recordProgress,
  recordQuality,
  type BacklogEntry,
} from "./backlog-store.js";
import { makeProgress } from "@video/make";
import { syncBacklogQuietly } from "./backlog-cloud.js";
import {
  MARK_FAIL,
  MARK_OK,
  MARK_RUN,
  MARK_SKIP,
  brandBannerLine,
  formatProgressEvent,
} from "./ui.js";

export interface MakeOptions {
  project: string;
  requireFootage?: boolean;
  cwd?: string;
  fake?: boolean;
  dryRun?: boolean;
  /** Render the translated variant in l10n/<lang>/ (see video translate). */
  lang?: string;
  /** Image provider for scene visuals: minimax (real AI), openai, gemini,
   *  mock, or none. */
  imageProvider?: ImageProviderName;
  /** Historical-picture retrieval: on (default) | off. */
  sources?: ImageSourcesMode;
  /** Public-domain footage for scene backgrounds: off (default) | on. */
  videoSources?: VideoSourcesMode;
  /** Local music library dir — BGM tags resolve to {tag}.wav inside it. */
  bgmDir?: string;
  /** Local SFX library dir — same lookup rule as bgmDir. */
  sfxDir?: string;
  /** Voice cast: auto (default) | on | off — forwarded to `video make`. */
  voiceCast?: "auto" | "on" | "off";
  /** BGM generation: auto (MiniMax when key present) | minimax | mock. */
  /** Continue where the last run stopped — the journal proves which
   *  steps already finished, so they are not redone. */
  resume?: boolean;
}

/** Stamp the partial make state from the per-step journal — the steps
 *  that completed and the one that stopped the run. */
async function stampPartialMake(
  repoRoot: string,
  slug: string,
  lane: string,
  projectRoot: string,
): Promise<boolean> {
  const progress = await makeProgress(projectRoot);
  if (progress === undefined) return false;
  return recordMakePartial(repoRoot, slug, lane, {
    done: progress.completed,
    ...(progress.stoppedAt === undefined
      ? {}
      : { stopped: progress.stoppedAt }),
    ...(progress.at === undefined ? {} : { at: progress.at }),
  });
}

export async function runMakeCli(opts: MakeOptions): Promise<number> {
  const command = opts.requireFootage ? "make-footage" : "make";
  const resolvedProject = resolveProjectDir(opts.project, opts.cwd);
  if (!resolvedProject.ok) {
    console.error(resolvedProject.message);
    return 1;
  }
  // Multi-language (2026-10-26): `--lang en-US` runs make against the
  // language workdir l10n/<lang>/ (created by `video translate`), which is
  // itself a full project root sharing the canonical image set — so image
  // caches hit and only TTS/render re-spend per language.
  let projectRoot = resolvedProject.root;
  if (opts.lang !== undefined) {
    try {
      projectRoot = l10nRootOrThrow(resolvedProject.root, opts.lang);
    } catch (err) {
      console.error((err as Error).message);
      return 1;
    }
  }

  // Novel gates (2026-12-07 operator mandate): a fiction adaptation must
  // carry both human-approval receipts — the beat-by-beat original-text
  // comparison, then the character designs — before any paid render.
  // Exit 2 like the draft ask gate: pending human action, nothing spent.
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  let entry: BacklogEntry | undefined;
  try {
    entry = loadBacklogStore(repoRoot).ideas.find(
      (candidate) => candidate.project === path.basename(resolvedProject.root),
    );
  } catch (err) {
    // FAIL CLOSED (2026-12-08): a malformed backlog.yaml cannot prove
    // the project is not a novel, and a novel needs its approval
    // receipts before any paid render. An unreadable store is not
    // evidence of "no gates pending" — so stop here, spend nothing.
    console.error(
      `✗ backlog.yaml 无法解析（backlog store unreadable）— make 不执行，未产生任何花费`,
    );
    console.error(`  原因：${(err as Error).message}`);
    console.error(
      `  修复：修复 backlog.yaml（使其可被 YAML 解析）后重新运行 \`video ${command} ${opts.project}\``,
    );
    return 2;
  }
  const missing = entry === undefined ? [] : novelGatesPending(entry);
  if (missing.length > 0) {
    console.error(
      `✗ 小说改编未过审批门（缺 ${missing.join(" + ")}）— make 不执行，未产生任何花费`,
    );
    console.error(
      `  顺序：原文对照（逐节拍对照表）→ 人物定妆；每道经用户裁决后 video backlog record ${path.basename(resolvedProject.root)} ${missing.join(" ")}`,
    );
    return 2;
  }

  // Banner BEFORE the run: the first live progress lines arrive with
  // project context, and watchers (agents polling output) know which
  // project is producing them.
  console.log(brandBannerLine());
  console.log(`▷ ${opts.project}  ·  ${command}`);
  console.log("");

  const report = await runMake({
    // video-progress/1: live step/scene/heartbeat lines on stderr; the
    // final report table below stays the authoritative summary.
    onEvent: (e) => console.error(formatProgressEvent(e)),
    projectRoot,
    ...(opts.requireFootage ? { requireFootage: true } : {}),
    ...(opts.fake !== undefined ? { fake: opts.fake } : {}),
    ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
    ...(opts.imageProvider !== undefined
      ? { imageProvider: opts.imageProvider }
      : {}),
    ...(opts.sources !== undefined ? { sources: opts.sources } : {}),
    ...(opts.videoSources !== undefined
      ? { videoSources: opts.videoSources }
      : {}),
    ...(opts.voiceCast !== undefined ? { voiceCast: opts.voiceCast } : {}),
    ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
    ...(opts.bgmDir !== undefined ? { bgmDir: opts.bgmDir } : {}),
    ...(opts.sfxDir !== undefined ? { sfxDir: opts.sfxDir } : {}),
  });

  // Pretty-print the report. Marks come from the shared ui module so the
  // operator reads the same vocabulary across `video status / make / qa`.
  for (const s of report.steps) {
    const tag =
      s.status === "ran"
        ? MARK_OK
        : s.status === "skip"
          ? MARK_SKIP
          : s.status === "would-run"
            ? MARK_RUN
            : MARK_FAIL;
    const line = `  ${tag} ${s.name}` + (s.message ? `: ${s.message}` : "");
    console.log(line);
    for (const o of s.outputs ?? []) console.log(`      ${o}`);
  }
  const failed = report.steps.filter((s) => s.status === "fail");
  // The PARTIAL state goes into the store whether the run succeeded or
  // failed — that is the whole point of it: a crashed make is exactly
  // the case that needs to be remembered. The coarse whole-make
  // receipt below still only lands on success.
  if (opts.dryRun !== true) {
    const partialStamped = await stampPartialMake(
      findRepoRoot(opts.cwd ?? process.cwd()),
      path.basename(resolvedProject.root),
      opts.lang === "en-US" ? "en" : "zh",
      projectRoot,
    );
    if (partialStamped) {
      syncBacklogQuietly(findRepoRoot(opts.cwd ?? process.cwd()));
    }
  }
  if (failed.length > 0) {
    console.error(
      `\n${command}: ${failed.length} step(s) failed — fix and re-run \`video ${command} ${opts.project}\``,
    );
    return 1;
  }
  // v0.8 (G2): with --dry-run, the step list says "would-run" — the impact
  // table says WHAT would actually happen (images/scenes/TTS vs caches,
  // visuals gate, storyboard drift). Read-only: no provider constructed.
  if (opts.dryRun === true && !opts.requireFootage) {
    try {
      const impact = computeMakeImpact(projectRoot, {
        ...(opts.imageProvider !== undefined
          ? { imageProvider: opts.imageProvider }
          : {}),
        ...(opts.fake !== undefined ? { fake: opts.fake } : {}),
      });
      console.log("\nimpact (nothing executed):");
      for (const line of formatImpact(impact)) console.log(`  ${line}`);
    } catch (err) {
      console.error(`impact: ${(err as Error).message}`);
    }
  }
  console.log(`\n${command}: done`);
  // The store is the source of truth for `backlog status`: a successful
  // make is recorded immediately and pushed to Cloudflare, so a deleted
  // projects/ dir cannot un-know a finished film. Recording is best-effort
  // — a film made outside the backlog has no entry to stamp, and a
  // --dry-run executed nothing to record.
  if (opts.dryRun !== true) {
    const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
    // 阶段回执补全（2026-12-08）：SFX 占位与配音分轨是 CURRENT 状态标记，
    // make 改善后翻转（mock → real），与 write-once 的进度回执不同。
    const voiceText =
      report.steps.find((s) => s.name === "voice-cast")?.outputs?.join("\n") ??
      "";
    const sfx = opts.sfxDir !== undefined ? "real" : "mock";
    const voice =
      voiceText.includes("multi") || voiceText.includes("bible cast")
        ? "split"
        : "single";
    const slug = path.basename(resolvedProject.root);
    const lane = opts.lang === "en-US" ? "en" : "zh";
    const stamped = recordProgress(repoRoot, slug, [`make-${lane}`]);
    const qualityStamped = recordQuality(repoRoot, slug, { sfx, voice });
    if (stamped || qualityStamped) syncBacklogQuietly(repoRoot);
  }
  return 0;
}

export function registerMake(program: Command): void {
  program
    .command("make-footage")
    .description("Render with a supplied video clip for every scene")
    .argument("<project>", "project topic, folder name, path, or unique prefix")
    .option("--cwd <dir>", "base directory for the project")
    .option("--dry-run", "check clip availability without rendering")
    .option("--fake", "use silent placeholder narration")
    .option("--bgm-dir <dir>", "local BGM library directory")
    .option("--sfx-dir <dir>", "local SFX library directory")
    .option("--lang <lang>", "render the translated variant from l10n/<lang>")
    .action(async (project: string, opts: Omit<MakeOptions, "project">) => {
      process.exitCode = await runMakeCli({
        ...opts,
        project,
        requireFootage: true,
      });
    });

  program
    .command("make")
    .argument(
      "<project>",
      "project: topic, folder name, path, or unique prefix (required)",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--fake",
      "use FakeTTSProvider (no Edge-TTS network call) — produces silent placeholder WAVs",
    )
    .option(
      "--image-provider <provider>",
      "scene-image provider: minimax, minimax-h3, cloudflare-minimax-h3, openai, gemini, mock, none (--fake implies none). Defaults and per-scene fallback order come from routing.scene_image in llm.yaml",
    )
    .option(
      "--image-sources <mode>",
      "historical-picture retrieval for scene images: on (default — look for a freely-licensed historical picture for the scenes that show one) | off",
    )
    .option(
      "--video-sources <mode>",
      "public-domain footage for scene backgrounds: on|off (default on)",
    )
    .option(
      "--voice-cast <mode>",
      "quoted characters get voices of their own when the voice-cast stage decides the film needs it (two speaking roles, two quoted lines): auto (default) | off (single narrator)",
    )
    .option(
      "--bgm-dir <dir>",
      "local BGM library dir — the bgm tag from audio-config.yaml resolves to {tag}.wav inside it (default: mock silent placeholder)",
    )
    .option(
      "--sfx-dir <dir>",
      "local SFX library dir — sfx cue tags resolve to {tag}.wav inside it (default: mock silent placeholder)",
    )
    .option("--dry-run", "log which steps would run without executing them")
    .option(
      "--resume",
      "continue where the last run stopped — steps the journal proves are done are skipped",
    )
    .option(
      "--lang <lang>",
      "render a translated language variant from l10n/<lang>/ (created by `video translate`) — same shared images, per-language narration/captions/output",
    )
    .action(
      async (
        project: string,
        opts: {
          cwd?: string;
          fake?: boolean;
          imageProvider?: ImageProviderName;
          imageSources?: string;
          videoSources?: string;
          voiceCast?: string;
          bgmDir?: string;
          sfxDir?: string;
          dryRun?: boolean;
          lang?: string;
        },
      ) => {
        const sources = parseImageSourcesMode(opts.imageSources);
        const videoSources = parseVideoSourcesMode(opts.videoSources);
        const voiceCast = parseVoiceCastMode(opts.voiceCast);
        process.exitCode = await runMakeCli({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.fake !== undefined ? { fake: opts.fake } : {}),
          ...(opts.imageProvider !== undefined
            ? { imageProvider: opts.imageProvider }
            : {}),
          ...(sources !== undefined ? { sources } : {}),
          ...(videoSources !== undefined ? { videoSources } : {}),
          ...(voiceCast !== undefined ? { voiceCast } : {}),
          ...(opts.bgmDir !== undefined ? { bgmDir: opts.bgmDir } : {}),
          ...(opts.sfxDir !== undefined ? { sfxDir: opts.sfxDir } : {}),
          ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
          ...(opts.lang !== undefined ? { lang: opts.lang } : {}),
        });
      },
    );
}

/** Parse `--voice-cast`. An unknown value is ignored with a warning — the
 *  stage keeps its default rather than failing a render over a typo. */
function parseVoiceCastMode(
  value: string | undefined,
): "auto" | "on" | "off" | undefined {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "on" || value === "off") return value;
  console.warn(`warning: unknown --voice-cast "${value}" — using auto`);
  return undefined;
}
