import type { Command } from "commander";
import {
  computeMakeImpact,
  formatImpact,
  parseImageSourcesMode,
  runMake,
  type ImageSourcesMode,
  type ImageProviderName,
} from "@video/make";
import { resolveProjectDir } from "./project-path.js";
import { l10nRootOrThrow } from "./translate-command.js";
import { loadOrCompileStoryboard } from "@video/video-renderer";
import {
  forecastLine,
  projectDurationSec,
} from "./completion-forecast-line.js";
import { reportQuotaHint } from "./credits-display.js";
import {
  recordMakePartial,
  recordProgress,
  recordQuality,
} from "./backlog-store.js";
import {
  enforceProductionGates,
  productionProjectContext,
} from "./production-gates.js";
import { makeProgress } from "@video/make";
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
  /** Image provider for scene visuals: minimax (image-01),
   *  mock, or none. */
  imageProvider?: ImageProviderName;
  /** Adopt the base edition's scene images for a l10n variant — the
   *  stills are language-free, so the translated make skips the whole
   *  image pass instead of re-drawing every frame (a second full spend
   *  on the same picture). */
  reuseImages?: boolean;
  /** Historical-picture retrieval: on (default) | off. */
  sources?: ImageSourcesMode;
  /** Public-domain footage for scene backgrounds: off (default) | on. */
  /** Local music library dir — BGM tags resolve to {tag}.wav inside it. */
  bgmDir?: string;
  /** Local SFX library dir — same lookup rule as bgmDir. */
  sfxDir?: string;
  /** SFX generation when no --sfx-dir: auto (default) |
   *  cloudflare-elevenlabs | mock. */
  sfxProvider?: "auto" | "cloudflare-elevenlabs" | "mock";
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
  // language workdir l10n/<lang>/ (created by `video translate`), itself
  // a full project root with its own image set. The briefs differ per
  // language, so the cache keys differ: without --reuse-images every
  // scene re-draws (a second full image pass on the same picture). With
  // it the base edition's frames are adopted under this edition's keys
  // and only TTS/render re-spend per language.
  let projectRoot = resolvedProject.root;
  if (opts.lang !== undefined) {
    try {
      projectRoot = l10nRootOrThrow(resolvedProject.root, opts.lang);
    } catch (err) {
      console.error((err as Error).message);
      return 1;
    }
  }

  // Novel gates (2026-12-07 operator mandate) + fail-closed backlog store
  // (2026-12-08) — the same production approval entry the standalone
  // `resume` article-flow command now shares (see production-gates.ts).
  const production = productionProjectContext(resolvedProject.root, opts.cwd);
  const gate = enforceProductionGates({
    ...production,
    projectArg: opts.project,
    command,
  });
  if (gate !== null) return gate;
  const { repoRoot, projectSlug, editionPath } = production;
  const language =
    opts.lang ?? (editionPath[0] === "l10n" ? editionPath[1] : undefined);
  const lane = language === "en-US" ? "en" : "zh";
  const writeMakeReceipt =
    opts.dryRun !== true && !editionPath.includes("vertical");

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
    ...(opts.reuseImages !== undefined
      ? { reuseImages: opts.reuseImages }
      : {}),
    ...(opts.sources !== undefined ? { sources: opts.sources } : {}),
    ...(opts.voiceCast !== undefined ? { voiceCast: opts.voiceCast } : {}),
    ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
    ...(opts.bgmDir !== undefined ? { bgmDir: opts.bgmDir } : {}),
    ...(opts.sfxDir !== undefined ? { sfxDir: opts.sfxDir } : {}),
    ...(opts.sfxProvider !== undefined
      ? { sfxProvider: opts.sfxProvider }
      : {}),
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
  if (report.tts !== undefined) {
    console.log(
      `  tts: ${report.tts.cached.length} cached, ${report.tts.synthesized.length} synthesized`,
    );
  }
  const failed = report.steps.filter((s) => s.status === "fail");
  // The PARTIAL state goes into the store whether the run succeeded or
  // failed — that is the whole point of it: a crashed make is exactly
  // the case that needs to be remembered. The coarse whole-make
  // receipt below still only lands on success.
  if (writeMakeReceipt) {
    await stampPartialMake(repoRoot, projectSlug, lane, projectRoot);
  }
  if (failed.length > 0) {
    // 2026-12-19 (credits design §3 #4): a quota/balance refusal in a
    // step appends the failing provider's remaining balance once.
    await reportQuotaHint(
      failed.map((step) => `${step.name}: ${step.message ?? ""}`).join(" | "),
    );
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
      const impact = await computeMakeImpact(projectRoot, {
        ...(opts.voiceCast ? { voiceCast: opts.voiceCast } : {}),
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
  let totalDurationSec: number | null = null;
  if (opts.dryRun !== true) {
    try {
      const { renderPlan } = await loadOrCompileStoryboard(projectRoot);
      const fps = renderPlan?.project?.fps;
      if (
        typeof fps === "number" &&
        fps > 0 &&
        typeof renderPlan.totalFrames === "number"
      ) {
        totalDurationSec = renderPlan.totalFrames / fps;
      }
    } catch {
      /* fall back to the storyboard/article duration */
    }
  }
  if (totalDurationSec === null) {
    totalDurationSec = projectDurationSec(projectRoot);
  }
  const forecast = forecastLine(totalDurationSec);
  if (forecast !== null) console.log(`  ${forecast}`);
  // The store is the source of truth for `backlog status`: a successful
  // make is recorded immediately and pushed to Cloudflare, so a deleted
  // projects/ dir cannot un-know a finished film. Recording is best-effort
  // — a film made outside the backlog has no entry to stamp, and a
  // --dry-run executed nothing to record.
  if (writeMakeReceipt) {
    // 阶段回执补全（2026-12-08）：SFX 占位与配音分轨是 CURRENT 状态标记，
    // make 改善后翻转（mock → real），与 write-once 的进度回执不同。
    const voiceText =
      report.steps.find((s) => s.name === "voice-cast")?.outputs?.join("\n") ??
      "";
    const sfx =
      opts.sfxDir !== undefined || opts.sfxProvider === "cloudflare-elevenlabs"
        ? "real"
        : opts.sfxProvider === "mock"
          ? "mock"
          : process.env.CLOUDFLARE_ACCOUNT_ID &&
              process.env.CLOUDFLARE_API_TOKEN
            ? "real"
            : "mock";
    const voice =
      voiceText.includes("multi") || voiceText.includes("bible cast")
        ? "split"
        : "single";
    recordProgress(repoRoot, projectSlug, [`make-${lane}`]);
    recordQuality(repoRoot, projectSlug, { sfx, voice });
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
      "scene-image provider: minimax (image-01), minimax-h3, cloudflare-minimax-h3, openai, hybrid (base + key per scene), mock, none (--fake implies none). Defaults and per-scene fallback order come from routing.scene_image in llm.yaml",
    )
    .option(
      "--image-sources <mode>",
      "historical-picture retrieval for scene images: on (default — look for a freely-licensed historical picture for the scenes that show one) | off",
    )
    .option(
      "--reuse-images",
      "with --lang: adopt the base edition's scene images instead of re-drawing every frame (the stills are language-free; overlays render per edition)",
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
    .option(
      "--sfx-provider <mode>",
      "SFX generation when no --sfx-dir: auto (default — Cloudflare ElevenLabs text-to-sound when Cloudflare credentials are set, else mock) | cloudflare-elevenlabs | mock",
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
          voiceCast?: string;
          bgmDir?: string;
          sfxDir?: string;
          dryRun?: boolean;
          lang?: string;
        },
      ) => {
        const sources = parseImageSourcesMode(opts.imageSources);
        const voiceCast = parseVoiceCastMode(opts.voiceCast);
        process.exitCode = await runMakeCli({
          project,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.fake !== undefined ? { fake: opts.fake } : {}),
          ...(opts.imageProvider !== undefined
            ? { imageProvider: opts.imageProvider }
            : {}),
          ...(sources !== undefined ? { sources } : {}),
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
