import { planStory } from "./story.js";
export { planStory } from "./story.js";
import { generateMotion } from "./motion.js";
import { projectReferences } from "./project-references.js";
import { execFile } from "node:child_process";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  copyFile,
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  parseArticleWithRecovery,
  articleToStoryboardYaml,
  expandScenePrompt,
  resolveImageStyle,
  stylePromptSuffix,
  characterRootFor,
  IMAGE_PROMPT_REVISION,
  type ParsedArticle,
  type SceneIdentity,
} from "@video/draft";
import {
  CooldownActiveError,
  GLMProvider,
  MiniMaxProvider,
  chatProviderFor,
  chatWithFallback,
  cooldownRemainingMs,
  defaultModel,
  isRateLimitError,
  loadProviderConfig,
  mediaRouting,
  noteRateLimited,
  providerChain,
  stripReasoning,
  type Provider,
} from "@video/llm";
import {
  joinSpeech,
  applyVoiceCast,
  runVoiceCast,
  type SynthesizeSegment,
  type VoiceCastStageResult,
} from "./voice-cast-stage.js";
import { dubProviderFor, type VoiceCastChat } from "./voice-cast.js";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import {
  FakeTTSProvider,
  EdgeTTSProvider,
  VoiceboxTTSProvider,
  MinimaxTTSProvider,
  TTSError,
  type TTSProvider,
  type TTSResult,
} from "@video/tts";
import { resolveAvailableNarration } from "./narration.js";
export { resolveAvailableNarration } from "./narration.js";
import { resolveSceneCast } from "./scene-cast.js";
import {
  buildCaptionCues,
  loadStoryboardOverrides,
  measureSceneAudio,
  mp3ToWav,
  overridesPath,
  readResolvedDurations,
  readSceneTimings,
  syncSceneDurations,
  probeAudioDuration,
} from "@video/media";
import { planBgmWindows, renderBgmTimeline } from "@video/audio-mix";
import {
  CloudflareElevenLabsSfxProvider,
  curatedBgmDirectory,
  EarshotSfxProvider,
  earshotBinary,
  FileBasedAudioAssetProvider,
  listMoods,
  loadLocalBgmLibrary,
  MockAudioAssetProvider,
  resolveBgmTag,
  type AudioAssetProvider,
} from "@video/audio-assets";
import {
  CloudflareMinimaxH3ImageProvider,
  CloudflareMuseImageProvider,
  hasCloudflareImageCredentials,
  MiniMaxH3ImageProvider,
  CloudflareMuseVideoProvider,
  MetaMuseVideoProvider,
  MiniMaxH3VideoProvider,
  MiniMaxImageProvider,
  MockImageProvider,
  OpenAIImageProvider,
  type ImageProvider,
  type ImageResult,
  loadBakeManifest,
  bakeDigestFor,
  runBakeText,
  normalizeToJpeg,
} from "@video/media-generators";
import {
  clearSceneSource,
  downloadCandidate,
  readAllSceneSources,
  sceneSourcePath,
  sha256Text,
  sourceLogLine,
  writeAttributionFile,
  writeHistoricalSummaryFile,
  writeSceneSource,
  type PictureSource,
  type SceneSourcePlan,
  type SceneSourceRecord,
} from "@video/image-sources";
import {
  resolveHistoricalSources,
  resolveImageSourcesMode,
  type ImageSourcesMode,
} from "./image-sources.js";
import { loadLessonStore, promptRules, rulesDigest } from "@video/learn";
import { mixProject, type MixProjectOptions } from "./mix.js";
import {
  applyOverrides,
  extractOverrides,
  isFootageSrc,
  serializeOverrides,
} from "./storyboard-overrides.js";
import { planImageScenes, replacedSceneNumbers } from "./image-plan.js";
import {
  isKnownImageProvider,
  hybridImagePolicy,
  imageProviderIsPinned,
  resolveImageProvider,
  workspaceRootFor,
  type ImageProviderName,
} from "./image-provider.js";
import { planSceneImageProviders } from "./scene-image-routing.js";
import { readSceneRoutes } from "./scene-routes.js";
import { inspectFootage } from "@video/video-renderer";
import {
  imageCacheKey,
  judgeImageSceneCache,
  readImageCacheSidecar,
  requestedImageSize,
  selfRenderedSceneNumbers,
  visualsGateState,
  writeImageCacheSidecar,
} from "./visual-cache.js";
import {
  judgeTtsSceneCache,
  ttsCacheInputsFor,
  ttsScenesFromArticle,
  type TtsScene,
} from "./tts-cache.js";
import {
  createStepJournal,
  readJournal,
  writeMakeSummary,
  type StepJournal,
} from "./make-journal.js";
import {
  mixTailCacheSpec,
  renderTailCacheSpec,
  tailCacheHit,
  tailCacheKey,
  writeTailCache,
  type TailCacheSpec,
} from "./render-cache.js";

/** The storyboard document shape every step that reads or stamps
 *  `storyboard/storyboard.yaml` agrees on. `visual.props` stays open —
 *  components carry component-specific keys (src, textOverlaySrc, …). */
interface StoryboardVisual {
  component?: string;
  props?: Record<string, unknown>;
}
interface StoryboardScene {
  id?: string;
  visual?: StoryboardVisual;
  [key: string]: unknown;
}
interface StoryboardDoc {
  scenes?: StoryboardScene[];
  [key: string]: unknown;
}
const storyboardPathOf = (projectRoot: string): string =>
  path.join(projectRoot, "storyboard", "storyboard.yaml");

export {
  ttsCacheKey,
  ttsCacheInputsFor,
  ttsScenesFromArticle,
  ZH_VOICE,
  EN_VOICE,
  type TtsCacheKeyInput,
  type TtsScene,
  type TtsSettings,
} from "./tts-cache.js";
export { computeMakeImpact, formatImpact } from "./impact.js";
export {
  isKnownImageProvider,
  hybridImagePolicy,
  imageProviderIsPinned,
  resolveImageProvider,
  workspaceRootFor,
  DEFAULT_HYBRID_POLICY,
  type HybridImagePolicy,
  type ImageProviderName,
} from "./image-provider.js";
export {
  groupRoutesByProvider,
  planSceneImageProviders,
  sceneCharacterCount,
  sceneProviderOverride,
  type SceneImageRoute,
  type SceneImageRouteReason,
} from "./scene-image-routing.js";
export {
  planOverridesMigration,
  type MigrationEntry,
  type StoryboardMigrationPlan,
} from "./overrides-migration.js";
export {
  isLegacySceneKey,
  legacySceneKey,
  serializeOverrides,
} from "./storyboard-overrides.js";
export { proposeVoiceCastRewrites } from "./voice-cast-stage.js";
export { applyVoiceCastRewrite } from "./voice-cast.js";
export {
  makeProgress,
  readJournal,
  type MakeProgress,
} from "./make-journal.js";
export {
  mixProject,
  pickNarrations,
  type MixOutcome,
  type MixProjectOptions,
} from "./mix.js";
export {
  imageSceneNumbers,
  readVisualsCheckpoint,
  rejectVisualsScene,
  visualsGateState,
  writeVisualsCheckpoint,
} from "./visual-cache.js";
export {
  readSceneRoutes,
  sceneRoutesPath,
  writeSceneRoute,
} from "./scene-routes.js";
export {
  parseImageSourcesMode,
  resolveHistoricalSources,
  resolveImageSourcesMode,
  type HistoricalSourceOutcome,
  type ImageSourcesMode,
} from "./image-sources.js";

/**
 * `video-progress/1` — live pipeline progress events (v0.7.1 plan).
 *
 * Emission is pure: events carry data, never print. The CLI owns the
 * stderr formatting (`formatProgressEvent` in `packages/cli/src/ui.ts`);
 * library callers pass `onEvent` to observe, or nothing to stay silent.
 */
export type ProgressEventKind = "start" | "done" | "fail" | "heartbeat";

export interface ProgressEvent {
  kind: ProgressEventKind;
  /** Step name ("tts") or item label ("tts scene_03"). */
  label: string;
  /** Whole-call seconds — set on done/fail/heartbeat. */
  elapsedSec?: number;
  /** 1-based position within a scene loop, when known. */
  index?: number;
  total?: number;
  message?: string;
}

export type ProgressEmit = (e: ProgressEvent) => void;

export const noopEmit: ProgressEmit = () => {};

/** Elapsed whole seconds since `t0`. */
/**
 * v0.12: run the Pillow text-overlay pass for one project, then stamp
 * each scene's `visual.props.textOverlaySrc` so the renderer knows
 * where to look. The Pillow script is intentionally written in Python
 * — Pillow is the project standard for image-text compositing, and the
 * CLI language stays out of the way.
 *
 * Returns the list of generated overlay files for the run report.
 */
/** A repo script the pipeline shells out to. Two layouts: the source
 *  repo (`<cwd>/scripts/<name>`) and the published single-file package
 *  (the scripts ship under `assets/scripts/` beside the bundle). The
 *  first that exists wins; null means "not available here". */
function resolveRepoScript(name: string): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), "scripts", name),
    path.resolve(here, "assets", "scripts", name),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function runTextOverlayPass(projectRoot: string): Promise<string[]> {
  // The script lives at <repo>/scripts/pillow-text-overlay.py. The
  // `make` step runs from the repo root (CLI cwd), so the relative
  // path is stable regardless of which project triggered the run.
  const scriptPath = resolveRepoScript("pillow-text-overlay.py");
  if (scriptPath === null) {
    return [
      "text-overlay: skipped — scripts/pillow-text-overlay.py not found (it ships with the source repo; a published install can point VIDEO_PYTHON at a local copy)",
    ];
  }
  // Find a python that has Pillow + PyYAML installed. The CLI's
  // pre-flight (`bash check_setup.sh`) only checks the LLM deps; the
  // Pillow stack is opt-in, so this step no-ops gracefully when the
  // user hasn't installed Pillow yet.
  const pythonCandidates =
    process.env["VIDEO_PYTHON"] !== undefined
      ? [process.env["VIDEO_PYTHON"]]
      : ["python3", "python"];
  let python: string | undefined;
  for (const cand of pythonCandidates) {
    const probe = spawnSync(
      cand,
      ["-c", "from PIL import Image, ImageDraw, ImageFont; import yaml"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (probe.status === 0) {
      python = cand;
      break;
    }
  }
  if (python === undefined) {
    return [
      `text-overlay: skipped — no python with Pillow + PyYAML found (tried ${pythonCandidates.join(", ")})`,
    ];
  }
  // Pass the RESOLVED ROOT PATH, not a slug: the script used to resolve
  // `projects/<basename>/`, which broke for nested workdirs
  // (projects/<id>/l10n/<lang>/ — basename is the LANG). Language variants
  // also get --overwrite: the shared text/ dir holds whichever language
  // rendered last, so each make must regenerate its own banners before
  // the render step reads them.
  const proc = spawnSync(
    python,
    [
      scriptPath,
      projectRoot,
      "--overwrite",
      // Caption fallback: with no_captions the storyboard carries no
      // caption text, so the banner pulls from the article's own captions.
      "--article",
      path.join(projectRoot, "article.md"),
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (proc.status !== 0) {
    const stderr = (proc.stderr ?? "").split("\n").slice(-3).join(" | ");
    // Key-info overlays are a default product feature (2026-10-26): a
    // script failure is a step failure, not a silent degradation — the
    // en-US variant once shipped with NO overlays because this was a
    // swallowed warning.
    throw new Error(
      `Pillow text-overlay failed (exit ${proc.status}) — ${stderr}`,
    );
  }
  // Stamp textOverlaySrc into the storyboard's ImageBackground scenes.
  // The make run is the only place that knows both the project root
  // and the freshly-generated overlay paths, so the stamp lives here
  // (not in sync-storyboard, which is keyed on article.md content).
  const storyboardPath = storyboardPathOf(projectRoot);
  if (!existsSync(storyboardPath)) {
    return ["text-overlay: storyboard.yaml missing — nothing to stamp"];
  }
  const parsed = parseYaml(
    readFileSync(storyboardPath, "utf8"),
  ) as StoryboardDoc;
  const overlays: string[] = [];
  for (const scene of parsed.scenes ?? []) {
    if (scene.visual?.component !== "ImageBackground") continue;
    const idNum = scene.id?.match(/scene[-_]?(\d+)/)?.[1];
    if (idNum === undefined) continue;
    // pillow-text-overlay.py writes UNPADDED names (scene_2.png) while
    // ids are zero-padded (scene-02) — normalize or 2-9 never match.
    const overlayPath = path.join(
      projectRoot,
      "assets",
      "images",
      "text",
      `scene_${parseInt(idNum, 10)}.png`,
    );
    if (!existsSync(overlayPath)) continue;
    scene.visual.props = {
      ...(scene.visual.props ?? {}),
      textOverlaySrc: overlayPath,
    };
    overlays.push(overlayPath);
  }
  writeFileSync(storyboardPath, yamlStringify(parsed), "utf8");
  return [
    `text-overlay: Pillow wrote ${overlays.length} overlay file(s)`,
    `text-overlay: stamped textOverlaySrc on ${overlays.length} scene(s)`,
    ...(proc.stdout ? [proc.stdout.trim()] : []),
  ];
}

function elapsedSinceSec(t0: number): number {
  return Math.round((Date.now() - t0) / 1000);
}

/**
 * Run `run()`, emitting `heartbeat` events through `emit` while it
 * waits: first beat once the call has lasted `afterSec` (default 30),
 * then every `everySec` (default 20). Beats stop when the promise
 * settles. This is the "time to time" signal that keeps a long single
 * call (image generation, render, LLM draft) distinguishable from a hang.
 */
export function heartbeat<T>(
  label: string,
  run: () => Promise<T>,
  emit: ProgressEmit = noopEmit,
  opts: { everySec?: number; afterSec?: number } = {},
): Promise<T> {
  const everyMs = (opts.everySec ?? 20) * 1000;
  const afterMs = (opts.afterSec ?? 30) * 1000;
  const t0 = Date.now();
  // First beat exactly at afterMs (setTimeout), then every everyMs — the
  // old single-interval version fired the first beat at the first
  // everyMs multiple ≥ afterMs (40s for the 30/20 defaults).
  const beat = () =>
    emit({
      kind: "heartbeat",
      label,
      elapsedSec: elapsedSinceSec(t0),
    });
  let interval: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    beat();
    interval = setInterval(beat, everyMs);
  }, afterMs);
  return run().finally(() => {
    clearTimeout(first);
    clearInterval(interval); // no-op when the first beat never fired
  });
}

export interface MakeOptions {
  projectRoot: string;
  requireFootage?: boolean;
  /** Use offline fake provider (no Edge-TTS network call). */
  fake?: boolean;
  /** Skip steps whose outputs are newer than their inputs. Default true. */
  idempotent?: boolean;
  /** If true, log what would be done without executing. */
  dryRun?: boolean;
  /** Continue where the last run stopped: the journal proves which
   *  steps already finished (and their files are still on disk), so
   *  those are skipped instead of redone. */
  resume?: boolean;
  /** Voice cast: "auto" (default) lets the stage decide whether quoted
   *  characters get voices of their own; "off" never re-voices a film. */
  voiceCast?: "auto" | "on" | "off" | undefined;
  /** Image provider for scene visuals: "minimax"
   * (hosted AI image APIs), "mock" (deterministic placeholder), or
   * "none" (skip image generation; scenes without cached images use the
   * theme background). */
  imageProvider?: ImageProviderName;
  /** Adopt the base edition's scene images (projects/<id>/assets/images)
   *  for a l10n variant instead of re-drawing them. Scene stills are
   *  language-free — text overlays render per edition — so a translated
   *  make was paying a second full image pass for the same frames. The
   *  copy is keyed with THIS edition's inputs, so later makes of the
   *  edition read cached. */
  reuseImages?: boolean;
  /** Historical-picture retrieval for the scene images: "on" (default —
   *  look for a freely-licensed historical picture for the scenes that
   *  show one) or "off". */
  sources?: ImageSourcesMode;
  /** Public-domain footage retrieval for scene backgrounds: "off"
   *  (default until proven) or "on". */
  /** Local music library for real BGM — a directory containing
   * `{tag}.wav` (or any .wav whose name contains the tag). Without it
   * the audio-assets step writes a mock silent placeholder. */
  bgmDir?: string;
  /** Local SFX library, same lookup rule as bgmDir. */
  sfxDir?: string;
  /** SFX generation when no sfxDir: "auto" (default — Cloudflare
   *  ElevenLabs text-to-sound when Cloudflare credentials are set, else
   *  mock) | "cloudflare-elevenlabs" | "mock". */
  sfxProvider?: "auto" | "cloudflare-elevenlabs" | "mock";
  /** BGM generation backend: "auto" (default) uses MiniMax music
   * generation when MINIMAX_API_KEY is set, else silent mock. */

  /** v0.7.1 (video-progress/1): live progress events (step start/done,
   * per-scene items, heartbeats). Default noop — the CLI passes a
   * stderr printer. */
  onEvent?: ProgressEmit;
}

export interface MakeStep {
  name: string;
  status: "skip" | "would-run" | "ran" | "fail";
  message?: string;
  outputs?: string[];
}

export interface MakeReport {
  steps: MakeStep[];
  outputFiles: string[];
  /** Present on a resumed run: where the previous run stopped. */
  resume?: { stoppedAt?: string };
  /** Per-scene synthesis counts from the tts step — unchanged scenes
   *  cache-hit (0 synthesized) no matter how many times the pipeline
   *  reruns; a narration edit re-synthesizes exactly that scene. */
  tts?: { synthesized: string[]; cached: string[] };
}

/** Process-boundary adapters, injectable so tests can drive the whole
 *  pipeline without ffmpeg/Remotion/CLI subprocesses. The defaults shell
 *  out (`video preview`, `video mix`, `ffmpeg`); everything else in the
 *  pipeline is already offline-selectable via MakeOptions (fake/mock
 *  providers), so these three are the only seams tests need. */
export interface MakeDeps {
  renderPreview?: (
    projectRoot: string,
    article: ParsedArticle,
  ) => Promise<string[]>;
  mix?: (projectRoot: string, config: AudioConfigShape) => Promise<string[]>;
  mp3ToWav?: (
    mp3Bytes: Uint8Array,
    minDurationSec: number,
  ) => Promise<Uint8Array>;
}

/**
 * The durations the RENDER will use, in scene order.
 *
 * The footage coverage check compares a clip's length against the scene
 * it fills, so it must judge against the duration the scene will
 * actually have:
 *  - the MEASURED narration (the WAV on disk — the truth the sync
 *    step turns into the render plan's duration), or
 *  - the article's declared duration, when the narration has not been
 *    synthesized yet.
 *
 * The storyboard's own duration is the placeholder the sync replaces
 * (and the resolved-durations file still holds it when no narration
 * exists) — judging a clip against it would refuse a build that
 * renders fine.
 */
async function sceneRenderDurations(
  projectRoot: string,
  scenes: readonly { id: string; duration?: number }[],
): Promise<(number | undefined)[]> {
  // The SAME measurement the sync step uses — the numbers the render
  // plan's durations come from.
  const measured = await measureSceneAudio(projectRoot);
  const resolved = await readResolvedDurations(projectRoot);
  const durations: (number | undefined)[] = [];
  for (const [index, scene] of scenes.entries()) {
    const sceneNumber = String(index + 1);
    const measuredSec = measured.get(sceneNumber);
    if (measuredSec !== undefined) {
      durations.push(measuredSec);
      continue;
    }
    // The narration exists but carries no usable length (a stub): the
    // resolved duration is what the last sync wrote.
    const wav = path.join(projectRoot, "assets", "audio", `${scene.id}.wav`);
    if (existsSync(wav)) {
      const resolvedSec =
        resolved[`scene-${String(index + 1).padStart(2, "0")}`] ??
        resolved[scene.id];
      if (typeof resolvedSec === "number" && resolvedSec > 0) {
        durations.push(resolvedSec);
        continue;
      }
    }
    durations.push(
      scene.duration !== undefined && scene.duration > 0
        ? scene.duration
        : undefined,
    );
  }
  return durations;
}

/** Apply `"原词 -> 替换词"` lines to the narration a provider will SPEAK.
 *  Purely an input-layer pin — article text and captions stay untouched. */
export function applySubstitutions(
  narration: string,
  substitutions: string[] | undefined,
): string {
  if (!substitutions?.length) return narration;
  let text = narration;
  for (const line of substitutions) {
    const [from, to] = line.split(" -> ").map((part) => part.trim());
    if (from && to) text = text.split(from).join(to);
  }
  return text;
}

/** Run the make pipeline against an article.md + audio-config.yaml project. */
export async function runMake(
  opts: MakeOptions,
  deps: MakeDeps = {},
): Promise<MakeReport> {
  const idempotent = opts.idempotent !== false;
  const dryRun = opts.dryRun === true;
  const report: MakeReport = { steps: [], outputFiles: [] };

  // video-progress/1: one stderr-bound event sink shared by every step.
  const emit = opts.onEvent ?? noopEmit;
  // The journal — a durable per-step trace under <projectRoot>/runs/.
  // A dry run executes nothing, so it writes nothing.
  const journal = dryRun ? undefined : createStepJournal(opts.projectRoot);
  // --resume reads the journal for diagnostics: where the last run
  // stopped. Reuse is judged per step by current input (each step's own
  // cache), never by the journal's success records (PR 03).
  const resumeView =
    opts.resume === true ? await readJournal(opts.projectRoot) : undefined;
  if (resumeView !== undefined) {
    report.resume = {
      ...(resumeView.stoppedAt === undefined
        ? {}
        : { stoppedAt: resumeView.stoppedAt.stage }),
    };
  }
  const step = (
    name: string,
    run: () => Promise<string[]>,
    cache?: TailCacheSpec,
  ) => runStep(report, name, idempotent, dryRun, run, emit, cache, journal);

  // 0. Inputs must exist.
  const started = Date.now();
  // One summary record per run — the whole-run trace beside the per-step
  // records, so a failed run says what it was and how far it got.
  const finish = async (): Promise<MakeReport> => {
    if (!dryRun) {
      const failed = report.steps.find((s) => s.status === "fail");
      await writeMakeSummary(opts.projectRoot, {
        status: failed === undefined ? "succeeded" : "failed",
        durationMs: Date.now() - started,
        ...(failed?.message === undefined ? {} : { error: failed.message }),
      });
    }
    report.outputFiles = await collectOutputs(opts.projectRoot);
    return report;
  };
  const articlePath = path.join(opts.projectRoot, "article.md");
  const audioConfigPath = path.join(opts.projectRoot, "audio-config.yaml");
  if (!existsSync(articlePath)) {
    failStep(report, "inputs", `article.md not found at ${articlePath}`);
    return finish();
  }
  if (!existsSync(audioConfigPath)) {
    failStep(
      report,
      "inputs",
      `audio-config.yaml not found at ${audioConfigPath}`,
    );
    return finish();
  }

  const articleMd = await readFile(articlePath, "utf8");
  let article: ParsedArticle;
  try {
    const parsed = parseArticleWithRecovery(articleMd);
    article = parsed.article;
    planStory(article);
    if (parsed.recoveredCount > 0) {
      report.steps.push({
        name: "recover-narrations",
        status: "ran",
        message:
          `article.md had ${parsed.recoveredCount} empty scene narrations — ` +
          `back-filled from ## section bodies (LLM draft was malformed)`,
      });
    }
  } catch (err) {
    failStep(
      report,
      "inputs",
      `failed to parse article.md: ${(err as Error).message}`,
    );
    return finish();
  }
  if (opts.requireFootage) {
    // PR 06: the coverage check needs the scene's DURATION — a clip
    // shorter than the scene it fills is a build failure. Without the
    // duration the check silently passed here and only the render step
    // failed, so the dry-run promised a build the run refused.
    //
    // The duration must be the one the RENDER will use: the resolved
    // duration (the measured narration) when the project has one, else
    // the article's declared duration. The storyboard's own duration is
    // the placeholder the sync replaces — judging the clip against it
    // would refuse a build that renders.
    const durations = await sceneRenderDurations(
      opts.projectRoot,
      article.scenes,
    );
    const coverage = await inspectFootage(
      opts.projectRoot,
      article.scenes.map((_scene, index) => {
        const duration = durations[index];
        return {
          id: `scene-${String(index + 1).padStart(2, "0")}`,
          ...(duration === undefined ? {} : { duration }),
        };
      }),
    );
    report.steps.push({
      name: "footage-coverage",
      status: coverage.errors.length > 0 ? "fail" : "ran",
      outputs: [...coverage.lines, ...coverage.errors],
    });
    if (coverage.errors.length > 0) return finish();
  }

  const audioConfig = parseYaml(
    await readFile(audioConfigPath, "utf8"),
  ) as AudioConfigShape;

  // v0.8 (G4): visuals approval gate — opt-in via `require_visual_approval:
  // true` in article.md frontmatter. make refuses to render unless the
  // on-disk image set matches an approved visuals checkpoint. In --dry-run
  // the impact table reports gate state instead (this block is skipped).
  //
  // PR 05: the gate is judged against the picture set the run WILL
  // produce. A picture that is about to be regenerated makes the
  // approval stale BEFORE the spend — otherwise the run replaced an
  // approved picture behind the gate's back and only the NEXT run
  // noticed the receipt was stale.
  if (article.frontmatter["require_visual_approval"] === true && !dryRun) {
    const pending = replacedSceneNumbers(
      planImageScenes({
        projectRoot: opts.projectRoot,
        article,
        provider: resolveImageProvider(
          opts.fake,
          opts.imageProvider,
          article.frontmatter.image_provider,
        ),
      }),
    );
    const gate = visualsGateState(opts.projectRoot, { pending });
    if (gate.state !== "ok") {
      failStep(
        report,
        "visuals-gate",
        gate.state === "missing-checkpoint"
          ? "require_visual_approval: true but no approved visuals checkpoint — run `video visuals <project>`, review the contact sheet, then `video approve visuals <project>`"
          : `visuals changed since approval — stale: ${gate.staleScenes.map((n) => `scene_${n}`).join(", ")}. Re-run \`video visuals <project>\`, then \`video approve visuals <project>\``,
      );
      return finish();
    }
    report.steps.push({
      name: "visuals-gate",
      status: "ran",
      message: "image set matches the approved visuals checkpoint",
    });
  }

  try {
    const narration: { provider?: TTSProvider; voice?: string } = {};
    let voiceCast: VoiceCastStageResult | undefined;
    await step("voice-cast", async () => {
      const resolved = await resolveNarrationProvider(
        article,
        opts.fake === true,
      );
      narration.provider = resolved.provider;
      narration.voice = resolved.voice;
      if (article.frontmatter.story)
        return [
          opts.voiceCast === "off"
            ? "story: narrator only"
            : "story: authored speakers, no adviser",
        ];
      voiceCast = await runVoiceCast({
        projectRoot: opts.projectRoot,
        article,
        language: article.frontmatter.language,
        mode: opts.voiceCast ?? "auto",
        narrator: {
          provider: narration.provider?.name ?? "",
          voice: narration.voice ?? "",
        },
        chat:
          opts.fake === true ||
          opts.imageProvider === "mock" ||
          opts.voiceCast === "off"
            ? null
            : createVoiceCastChat(),
        synthesize: null,
      });
      return voiceCast.lines;
    });

    await step("sync-storyboard", () =>
      syncStoryboardFromArticle(opts.projectRoot, article),
    );

    // 1. Generate scene visuals from article's visual descriptions.
    //    Produces assets/images/scene_N.jpg used by ImageBackground.
    //    `--fake` defaults to "none" so it can use cached images without
    //    making network requests; missing images remain quiet backgrounds.
    if (!opts.requireFootage) {
      await step("generate-visuals", () =>
        generateSceneVisuals(opts.projectRoot, article, {
          provider: resolveImageProvider(
            opts.fake,
            opts.imageProvider,
            article.frontmatter.image_provider,
          ),
          providerLocked: imageProviderIsPinned(
            opts.fake,
            opts.imageProvider,
            article.frontmatter.image_provider,
          ),
          onEvent: emit,
          ...(opts.sources !== undefined ? { sources: opts.sources } : {}),
          ...(opts.reuseImages === true
            ? { reuseImagesFrom: baseImagesDirOf(opts.projectRoot) }
            : {}),
        }),
      );
    }

    // 1b. v0.12: Pillow text-overlay pass. Reads storyboard.yaml, walks
    //     every scene, and writes a transparent PNG to
    //     assets/images/text/scene_N.png with the scene's key-info
    //     title rendered on top. The renderer composites this above the
    //     background image and below the captions strip. Run only when
    //     at least one scene is an ImageBackground — the script is a
    //     no-op for non-image scenes, but the noise is not.
    await step("text-overlay", () => runTextOverlayPass(opts.projectRoot));

    // 1c. TTS scenes — narrate each scene's CONFIRMED voice-over text.
    const ttsStep = async () => {
      const result = await runTts(
        opts.projectRoot,
        article,
        audioConfig,
        {
          fake: opts.fake === true,
          narration,
          useCast: opts.voiceCast !== "off",
        },
        deps.mp3ToWav,
        emit,
      );
      report.tts = { synthesized: result.synthesized, cached: result.cached };
      return result.outputs;
    };
    await step("tts", ttsStep);

    const narratorProvider = narration.provider;
    const narratorVoice = narration.voice;
    const decided = voiceCast;
    if (
      decided?.decision.mode === "multi" &&
      narratorProvider !== undefined &&
      narratorVoice !== undefined
    ) {
      const segmentDir = await mkdtemp(path.join(tmpdir(), "voice-cast-segs-"));
      try {
        await step("voice-cast-dub", () =>
          applyVoiceCast({
            projectRoot: opts.projectRoot,
            article,
            decision: decided.decision,
            language: article.frontmatter.language,
            narrator: { provider: narratorProvider.name, voice: narratorVoice },
            synthesize: voiceCastSynthesizer(
              narratorProvider,
              article.frontmatter.language,
              segmentDir,
            ),
          }),
        );
      } finally {
        rm(segmentDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    // 1b. Resync storyboard.yaml durations to actual TTS lengths.
    await step("sync-durations", () => syncSceneDurations(opts.projectRoot));

    if (
      !opts.fake &&
      !opts.requireFootage &&
      (process.env.VIDEO_MOTION === "auto" ||
        process.env.VIDEO_MOTION_PROVIDER !== undefined)
    ) {
      // Provider: minimax-h3 (default, plan-keyed), meta-muse (Meta Model
      // API direct, $0.08/s on MODEL_API_KEY) or cloudflare-muse-video
      // (same model through the Cloudflare /ai/run route, billed on the
      // CLOUDFLARE_* keys — the route this account can actually bill).
      const provider =
        process.env.VIDEO_MOTION_PROVIDER === "meta-muse"
          ? new MetaMuseVideoProvider()
          : process.env.VIDEO_MOTION_PROVIDER === "cloudflare-muse-video"
            ? new CloudflareMuseVideoProvider()
            : new MiniMaxH3VideoProvider();
      const rawBudget = process.env.MOTION_BUDGET_SEC;
      const budgetSec =
        rawBudget !== undefined && rawBudget !== ""
          ? Number(rawBudget)
          : undefined;
      await step("generate-motion", () =>
        generateMotion(opts.projectRoot, article, provider, {
          budgetSec: Number.isFinite(budgetSec) ? budgetSec : undefined,
        }),
      );
    }

    // 1c. Captions SRT from the duration-synced storyboard — cue times
    // match the rendered video, not the LLM's duration estimates (§16).
    await step("captions", () =>
      writeCaptionsSrt(opts.projectRoot, article.frontmatter.language),
    );

    // 2. Materialize declared BGM/SFX assets.
    await step("audio-assets", () =>
      runAudioAssets(opts.projectRoot, audioConfig, {
        ...(opts.bgmDir !== undefined ? { bgmDir: opts.bgmDir } : {}),
        ...(opts.sfxDir !== undefined ? { sfxDir: opts.sfxDir } : {}),
        ...(opts.sfxProvider !== undefined
          ? { sfxProvider: opts.sfxProvider }
          : {}),
      }),
    );

    // 3. Render preview (compile article → VDSL → mp4).
    await step(
      "render-preview",
      () =>
        deps.renderPreview
          ? deps.renderPreview(opts.projectRoot, article)
          : runRenderPreview(opts.projectRoot, opts.requireFootage === true),
      renderTailCacheSpec(opts.projectRoot),
    );

    // 4. Mix narration + BGM + SFX cues.
    await step(
      "mix",
      () => (deps.mix ?? runMix)(opts.projectRoot, audioConfig),
      mixTailCacheSpec(opts.projectRoot),
    );
  } catch {
    // runStep already recorded the failure; later steps depend on the
    // failed one's outputs, so stop here and let the CLI report it.
  }

  return finish();
}

async function runStep(
  report: MakeReport,
  name: string,
  idempotent: boolean,
  dryRun: boolean,
  run: () => Promise<string[]>,
  emit: ProgressEmit = noopEmit,
  cache?: TailCacheSpec,
  journal?: StepJournal,
): Promise<void> {
  if (dryRun) {
    report.steps.push({ name, status: "would-run" });
    return;
  }
  // The tail cache: the inputs decide the output, so unchanged inputs
  // mean the work is already done. The tail was the one part of the
  // pipeline with no cache — an interrupted render meant re-rendering.
  let cacheKey: string | undefined;
  if (cache !== undefined) {
    cacheKey = await tailCacheKey(await cache.inputs());
    if (name === "mix" && cache !== undefined) {
      const prevPath = path.join(cache.anchor, "..", "preview.mp4");
      const prevBytes = existsSync(prevPath)
        ? sha256Hex(readFileSync(prevPath)).slice(0, 12)
        : "absent";
      console.error(`[mixkey] ${cacheKey} prev=${prevBytes}`);
    }
    if (await tailCacheHit(cache.anchor, cache.requires, cacheKey)) {
      report.steps.push({
        name,
        status: "skip",
        message: "inputs unchanged — the cached output is reused",
      });
      return;
    }
  }
  // PR 03: the journal is a trace, not a reuse oracle. Whether a step's
  // work is already done is judged by current input — the tail cache
  // above for hash-able steps, each step's internal cache (TTS per
  // scene, visuals per scene, render per scene) for the rest. Steps
  // without a trusted cache identity simply recompute.
  const t0 = Date.now();
  const journalStep =
    journal === undefined ? undefined : await journal.begin(name);
  emit({ kind: "start", label: name });
  try {
    const outputs = await heartbeat(name, run, emit);
    emit({ kind: "done", label: name, elapsedSec: elapsedSinceSec(t0) });
    report.steps.push({ name, status: "ran", outputs });
    if (journal !== undefined && journalStep !== undefined) {
      await journal.complete(journalStep, {
        status: "succeeded",
        durationMs: Date.now() - t0,
        outputs,
      });
    }
    if (cache !== undefined && cacheKey !== undefined) {
      await writeTailCache(cache.anchor, cacheKey);
    }
  } catch (err) {
    emit({
      kind: "fail",
      label: name,
      elapsedSec: elapsedSinceSec(t0),
      message: (err as Error).message,
    });
    report.steps.push({
      name,
      status: "fail",
      message: (err as Error).message,
    });
    if (journal !== undefined && journalStep !== undefined) {
      await journal.complete(journalStep, {
        status: "failed",
        durationMs: Date.now() - t0,
        error: (err as Error).message,
      });
    }
    throw err;
  }
}

function failStep(report: MakeReport, name: string, message: string): void {
  report.steps.push({ name, status: "fail", message });
}

/**
 * Refresh storyboard.yaml from the current article.md so the renderer
 * always sees the up-to-date scene list. Only rewrites when the
 * article's scene IDs differ from the storyboard's (preserves
 * hand-edited component/props on matching scenes).
 */
/**
 * Carry the motion plan across a storyboard re-derivation.
 *
 * `video motion` writes the plan (per-scene `animations`, `transition`,
 * and the `kenBurnsScale` that holds a still frame still) into
 * storyboard.yaml — but storyboard.yaml is DERIVED from article.md. So
 * any re-derivation (a changed scene count, a corrupt file, a hand
 * re-derive) silently dropped the plan: the still frames started
 * drifting again, with nothing in the log to say so.
 *
 * Scenes present in both copies keep their plan; new scenes get none.
 */
export function preserveMotionPlan(
  next: { scenes?: Record<string, unknown>[] },
  prev: { scenes?: { id?: string }[] },
): number {
  const prevById = new Map<string, Record<string, unknown>>();
  for (const s of prev.scenes ?? []) {
    if (typeof s.id === "string") {
      prevById.set(s.id, s as Record<string, unknown>);
    }
  }
  let kept = 0;
  for (const scene of next.scenes ?? []) {
    const id = scene["id"];
    if (typeof id !== "string") continue;
    const old = prevById.get(id);
    if (old === undefined) continue;
    for (const field of ["animations", "transition"]) {
      if (scene[field] === undefined && old[field] !== undefined) {
        scene[field] = old[field];
        kept += 1;
      }
    }
    const oldProps = (
      old["visual"] as { props?: Record<string, unknown> } | undefined
    )?.props;
    const newProps = (
      scene["visual"] as { props?: Record<string, unknown> } | undefined
    )?.props;
    if (
      oldProps?.["kenBurnsScale"] !== undefined &&
      newProps !== undefined &&
      newProps["kenBurnsScale"] === undefined
    ) {
      newProps["kenBurnsScale"] = oldProps["kenBurnsScale"];
      kept += 1;
    }
  }
  return kept;
}

export interface StoryboardSync {
  /** The storyboard YAML the project SHOULD have right now — derived
   *  from article.md, with the motion plan carried over. */
  yaml: string;
  /** True when the on-disk storyboard differs from it (stale or absent). */
  stale: boolean;
  /** The content hash of the derivation — the sidecar's value. */
  hash: string;
  /** What changed, for the log. */
  notes: string[];
  /** How many motion-plan fields were carried over. */
  kept: number;
  /** Project files to write only when syncing, never when previewing the derivation. */
  overridesUpdate?: { backup: string; yaml: string };
}

/**
 * Compute the storyboard the project SHOULD have, without touching the
 * file.
 *
 * The review agent needs this: it reads the storyboard, and after a hand
 * edit of article.md the on-disk storyboard still carries the OLD
 * narrations — so the judge quotes wording the article no longer has.
 * Deriving in memory gives the judge the current article without
 * mutating a human-approved project (the Review Agent is read-only).
 */
export async function deriveStoryboardSync(
  projectRoot: string,
  article: ParsedArticle,
): Promise<StoryboardSync> {
  const storyboardPath = storyboardPathOf(projectRoot);
  const hashPath = path.join(path.dirname(storyboardPath), ".derived-hash");
  const derivedHash = createHash("sha256")
    .update(
      JSON.stringify({
        // Bump when article-to-storyboard routing changes so existing
        // projects are re-derived once instead of keeping retired scene
        // components indefinitely.
        derivation_revision: 2,
        fm: {
          no_captions: article.frontmatter["no_captions"] === true,
          captions_source: article.frontmatter["captions_source"],
          channel_profile: article.frontmatter["channel_profile"],
          // These frontmatter keys change the DERIVED storyboard, so
          // they belong in the freshness hash. Without them the make
          // skipped the re-derive and the change silently did nothing:
          // flipping `visual_mode` to image left the storyboard's
          // self-rendered components in place (2026-11-14 — the film
          // kept its diagrams), and a theme change never reached the
          // storyboard at all.
          visual_mode: article.frontmatter["visual_mode"],
          theme: article.frontmatter["theme"],
          title_style: article.frontmatter["title_style"],
        },
        scenes: article.scenes.map((s) => ({
          id: s.id,
          duration: s.duration,
          caption: s.caption,
          visual: s.visual,
          narration: s.narration,
          component: s.component,
          code: s.code,
          code_file_name: s.code_file_name,
          code_line_numbers: s.code_line_numbers,
          code_layout: s.code_layout,
        })),
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const storedHash = existsSync(hashPath)
    ? readFileSync(hashPath, "utf8").trim()
    : null;
  const existingOverrides = loadStoryboardOverrides(projectRoot);
  // The ARTICLE's scene ids — the ids that travel with the scene's
  // content when the author reorders scenes. The overrides document is
  // keyed by them (PR 08): the storyboard's own ids are positional, so
  // an override keyed by them follows the POSITION, not the scene.
  const articleSceneIds = article.scenes.map((s) => s.id);
  if (!existsSync(storyboardPath)) {
    let yaml = articleToStoryboardYaml(article);
    if (existingOverrides !== null) {
      const derived = parseYaml(yaml) as { scenes?: Record<string, unknown>[] };
      applyOverrides(derived, existingOverrides, new Set(), articleSceneIds);
      yaml = yamlStringify(derived);
    }
    return {
      yaml,
      stale: true,
      hash: derivedHash,
      notes: ["storyboard.yaml: created from article.md"],
      kept: 0,
    };
  }

  const yamlText = readFileSync(storyboardPath, "utf8");
  let parsed: {
    scenes?: { id?: string; visual?: { component?: string } }[];
  };
  try {
    parsed = parseYaml(yamlText) as typeof parsed;
  } catch (err) {
    // A corrupt storyboard used to fall through as {scenes: []} SILENTLY,
    // which forces the ids-mismatch path below and rewrites the whole
    // file — destroying hand-edited components/props with zero warning.
    // Rewriting is still the only sane recovery; say so loudly.
    console.warn(
      `warning: storyboard.yaml is unparseable (${(err as Error).message}) — regenerating from article.md, hand edits will be lost`,
    );
    parsed = { scenes: [] };
  }

  const articleIds = article.scenes.map(
    (_, i) => `scene-${String(i + 1).padStart(2, "0")}`,
  );
  const storyboardIds = (parsed.scenes ?? []).map((s) => s.id ?? "");
  const idsMatch =
    articleIds.length === storyboardIds.length &&
    articleIds.every((id, i) => id === storyboardIds[i]);

  const articleChanged = !idsMatch || storedHash !== derivedHash;
  const nextDoc = parseYaml(articleToStoryboardYaml(article)) as {
    scenes?: Record<string, unknown>[];
  };
  const resolvedDurations = await readResolvedDurations(projectRoot);
  if (Object.keys(resolvedDurations).length === 0) {
    // Older projects can recover the last timeline from the compiled
    // VDSL. If it is unavailable, measure the previous WAVs before TTS
    // replaces them.
    const compiled = await readFile(
      path.join(projectRoot, "vdsl", "vdsl.yaml"),
      "utf8",
    ).catch(() => "");
    try {
      const previous = parseYaml(compiled) as {
        scenes?: { id?: string; duration?: number }[];
      } | null;
      for (const scene of previous?.scenes ?? []) {
        if (
          typeof scene.id === "string" &&
          typeof scene.duration === "number" &&
          Number.isFinite(scene.duration) &&
          scene.duration > 0
        ) {
          resolvedDurations[scene.id] = scene.duration;
        }
      }
    } catch {
      // Older VDSL may be a stub or incomplete.
    }
    if (Object.keys(resolvedDurations).length === 0) {
      const measured = await measureSceneAudio(projectRoot);
      for (const scene of parsed.scenes ?? []) {
        const number = scene.id?.match(/^scene[-_]?(\d+)$/)?.[1];
        if (scene.id === undefined || number === undefined) continue;
        const duration = measured.get(String(Number(number)));
        if (duration !== undefined)
          resolvedDurations[scene.id] = Number(duration.toFixed(2));
      }
    }
  }

  const extraction = extractOverrides(
    parsed,
    nextDoc,
    existingOverrides,
    resolvedDurations,
    articleSceneIds,
  );
  const kept = articleChanged ? preserveMotionPlan(nextDoc, parsed) : 0;
  const target = articleChanged ? nextDoc : parsed;
  const before = JSON.stringify(target);
  // Keep the existing timeline on an unchanged build until duration sync
  // can resolve author minimums against the current narration after TTS.
  const overridesApplied = applyOverrides(
    target,
    extraction.doc,
    articleChanged ? undefined : new Set(Object.keys(resolvedDurations)),
    articleSceneIds,
  );
  const stale = articleChanged || JSON.stringify(target) !== before;

  const notes = [
    ...(!articleChanged
      ? []
      : [
          idsMatch
            ? `storyboard.yaml: article content changed — re-derived (${articleIds.length} scenes, motion plan kept: ${kept})`
            : `storyboard.yaml: ${articleIds.length} scenes synced from article.md`,
        ]),
    ...(kept > 0
      ? [`storyboard.yaml: kept the motion plan (${kept} field(s))`]
      : []),
    ...(extraction.changed || extraction.conflicted.length > 0
      ? [
          `storyboard.yaml: extracted ${extraction.extracted.length} hand-edited field(s) into overrides.yaml (${extraction.extracted.join(", ") || "none"})${extraction.conflicted.length > 0 ? ` — CONFLICTS kept the author's value: ${extraction.conflicted.join(", ")}` : ""}`,
        ]
      : []),
    ...(stale && overridesApplied > 0
      ? [`storyboard.yaml: overrides applied (${overridesApplied} field(s))`]
      : []),
  ];
  return {
    yaml: stale ? yamlStringify(target) : yamlText,
    stale,
    hash: derivedHash,
    notes,
    kept,
    ...(extraction.changed
      ? {
          overridesUpdate: {
            backup: yamlText,
            yaml: serializeOverrides(extraction.doc),
          },
        }
      : {}),
  };
}

export async function syncStoryboardFromArticle(
  projectRoot: string,
  article: ParsedArticle,
): Promise<string[]> {
  const storyboardPath = storyboardPathOf(projectRoot);
  const hashPath = path.join(path.dirname(storyboardPath), ".derived-hash");
  const sync = await deriveStoryboardSync(projectRoot, article);
  if (sync.overridesUpdate !== undefined) {
    const backupPath = path.join(
      path.dirname(storyboardPath),
      "storyboard.yaml.bak",
    );
    if (!existsSync(backupPath))
      await writeFile(backupPath, sync.overridesUpdate.backup, "utf8");
    await writeFile(
      overridesPath(projectRoot),
      sync.overridesUpdate.yaml,
      "utf8",
    );
  }
  if (!sync.stale) return sync.notes;
  await mkdir(path.dirname(storyboardPath), { recursive: true });
  // Keep the storyboard this one replaces: a legacy overrides document
  // is keyed by POSITION, and only the replaced storyboard still says
  // which scene each position held (PR 08's migration reads it).
  await writeFile(
    path.join(path.dirname(storyboardPath), ".previous-storyboard.yaml"),
    await readFile(storyboardPath, "utf8").catch(() => ""),
    "utf8",
  );
  await writeFile(storyboardPath, sync.yaml, "utf8");
  await writeFile(hashPath, sync.hash, "utf8");
  return sync.notes;
}

/** Target length of ONE image-to-video clip, in seconds — the timeline a
 *  `scene_N.clip.prompt.txt` brief must fill. Image-to-video models
 *  generate ~5s clips (MiniMax Hailuo: 6s@1080P, 10s@768P); a 16-44s scene
 *  is covered by several clips of the same brief, not by one long timeline.
 *  Kept in step with the shorts path's default (`video shorts` → 5s). */

/**
 * Generate an AI image for each scene's `visual:` description and save
 * to `assets/images/scene_N.jpg`. Idempotent — skips scenes whose image
 * already exists. When the provider is "none" or a scene has no visual
 * description, it is skipped and the renderer uses a quiet theme background.
 *
 * The chosen provider is tried first, then its configured fallback providers.
 * - No silent fallback art: a MiniMax run fails when any visual-bearing scene still lacks an image
 *   after the chain. Offline runs keep only the theme background.
 *
 * v0.4 (T3): when `--image-provider minimax`, the article's one-line
 * `visual:` is rewritten into a real image prompt (subject · lighting ·
 * composition · style) via `expandScenePrompt`. The expansion is cached
 * on disk so re-runs are free; the `.prompt.txt` sidecar next to each
 * JPG is auditable.
 */

/**
 * The billing fix a failed image run should surface, or null when the
 * failure is not an exhausted balance (a plain rate limit, a bad request,
 * a network drop). Extracted from the scene loop so a test can pin which
 * provider messages count as "out of credits".
 */
export function billingHintFor(reason: string): string | null {
  return /credit_balance_exhausted|insufficient_quota|no credits (?:left|remaining)/i.test(
    reason,
  )
    ? reason
    : null;
}

export function createImageChain(
  providers: readonly ImageProviderName[],
  mockSize?: { width: number; height: number },
): { name: string; provider: ImageProvider }[] {
  return providers.flatMap<{ name: string; provider: ImageProvider }>(
    (name) => {
      if (name === "none") return [];
      if (name === "mock")
        return [{ name, provider: new MockImageProvider(mockSize) }];
      if (name === "minimax")
        return [{ name, provider: new MiniMaxImageProvider() }];
      if (name === "openai")
        return [{ name, provider: new OpenAIImageProvider() }];
      // H3-Image: generation AND reference-image editing. The reference
      // endpoint takes 1–16 data-URI images, so a scene with several
      // characters keeps every likeness instead of collapsing to one —
      // image-01 caps at a single subject reference (2026-12-12 rule:
      // scenes with more than one cast reference route here through
      // routing.scene_image.reference_fallback).
      if (name === "minimax-h3")
        return [{ name, provider: new MiniMaxH3ImageProvider() }];
      if (name === "cloudflare-minimax-h3") {
        if (!hasCloudflareImageCredentials()) return [];
        return [{ name, provider: new CloudflareMinimaxH3ImageProvider() }];
      }
      // Muse Image 2 on Cloudflare — flat $0.01/image, 1–10 references.
      // The chains' LAST entry: the MiniMax family spends first, muse
      // only absorbs what the quota could not (2026-12-28 rule).
      if (name === "cloudflare-muse") {
        if (!hasCloudflareImageCredentials()) return [];
        return [{ name, provider: new CloudflareMuseImageProvider() }];
      }
      throw new Error(`Disabled image provider: ${name}.`);
    },
  );
}

/**
 * One film, one image model — the deterministic style-drift gate.
 * Throws when this run's scene frames were served by more than one
 * image model. Records with an empty servedBy (legacy sidecars, archive
 * borrows) are skipped: unknown must not fail, known-but-mixed must.
 *
 * `allowed` lists the model families a DECLARED route may use — the
 * hybrid route's base and key models. Every other mix still fails.
 */
export function assertUniformImageServing(
  servedByScene: readonly { scene: number; servedBy: string }[],
  opts?: { allowed?: readonly string[] },
): void {
  // cloudflare-minimax-h3 IS minimax-h3 behind a gateway — same model, no
  // style consequence. Only a different MODEL FAMILY counts as drift.
  const familyOf = (servedBy: string): string =>
    servedBy.replace(/^cloudflare-/, "");
  const known = servedByScene
    .filter((r) => r.servedBy !== "")
    .map((r) => ({ ...r, family: familyOf(r.servedBy) }));
  const models = [...new Set(known.map((r) => r.family))];
  if (models.length <= 1) return;
  const allowed = opts?.allowed ?? [];
  if (models.every((m) => allowed.includes(m))) return;
  const table = models
    .map(
      (m) =>
        `  ${m}: scene(s) ${known
          .filter((r) => r.family === m)
          .map((r) => r.scene)
          .join(", ")}`,
    )
    .join("\n");
  throw new Error(
    `image style drift: this film's frames were served by ${models.length} different image models:\n${table}\n` +
      `Pin one model via article.md image_provider (or --image-provider) and re-run — ` +
      `frames already from the right model stay cached.`,
  );
}

/** The model families a hybrid film may draw with: the base chain and
 *  the key chain, with the Cloudflare gateway counted as the model
 *  behind it. Any other model sneaking in still trips the drift gate. */
function hybridFamilies(
  policy: { base: ImageProviderName; key: ImageProviderName },
  route: {
    default: string;
    fallback?: Partial<Record<string, string[]>> | undefined;
    reference_fallback?: Partial<Record<string, string[]>> | undefined;
  },
): string[] {
  const families = new Set<string>();
  for (const provider of [policy.base, policy.key]) {
    for (const name of providerChain(
      route,
      provider as typeof route.default,
      true,
    )) {
      families.add(name.replace(/^cloudflare-/, ""));
    }
  }
  return [...families];
}

/** The model families this run's built chains may serve: every provider
 *  the chains name, gateway prefixes stripped. The uniform-serving gate
 *  allows exactly these — a quota fallthrough to a chain-declared
 *  fallback (cloudflare-muse) is a declared mix, anything undeclared
 *  still trips. */
export function declaredImageFamilies(
  chains: readonly (readonly { name: string }[])[],
): string[] {
  const families = new Set<string>();
  for (const chain of chains)
    for (const { name } of chain)
      families.add(name.replace(/^cloudflare-/, ""));
  return [...families];
}

/** One abandoned chain entry: the provider that was tried (or skipped
 *  while cooling) before the entry that served the scene, with the
 *  honest log line naming it and the reason. */
export interface ImageChainFallthrough {
  readonly name: string;
  readonly line: string;
}

/** True for the failures a chain may fall through on: HTTP 429/402/403
 *  and every provider phrasing of a quota/rate-limit refusal, plus
 *  CooldownActiveError (already cooling — do not spend a call on it).
 *  Everything else — bad prompt, invalid auth, 4xx contract errors — is
 *  NOT transient. */
export function isTransientImageProviderError(err: unknown): boolean {
  return isRateLimitError(err) || err instanceof CooldownActiveError;
}

/**
 * Try each provider in the chain in order; the first success wins.
 * Each entry gets ONE generate call (its own internal retry policy
 * still applies) and is never revisited within the call — cross-scene
 * suppression is the cooldown registry's job. Throws an aggregate error
 * when every entry fails.
 *
 * `pinned` marks the first entry as a deliberate style choice (CLI flag
 * or article frontmatter): non-transient failures fail the scene;
 * rate-limit/quota refusals fall through. Every fall-through is returned
 * in the result (`fallthroughs`) so the caller can log it.
 */
export async function generateWithChain(
  chain: { name: string; provider: ImageProvider }[],
  req: {
    prompt: string;
    width: number;
    height: number;
    referenceImages?: { base64: string; contentType: string }[];
  },
  opts: { pinned?: boolean } = {},
): Promise<
  ImageResult & { servedBy: string; fallthroughs: ImageChainFallthrough[] }
> {
  const referenceCount = req.referenceImages?.length ?? 0;
  const wantsReferences = referenceCount > 0;
  // A provider with no reference endpoint IGNORES `referenceImages` — it
  // would draw the scene from the text alone and the borrowed picture
  // would vanish without a word. Such providers are skipped, not tried.
  const usable = wantsReferences
    ? chain.filter(
        ({ provider }) =>
          provider.supportsReferences === true &&
          referenceCount <= (provider.maxReferenceImages ?? Infinity),
      )
    : chain;
  const errors: string[] = [];
  const fallthroughs: ImageChainFallthrough[] = [];
  for (let index = 0; index < usable.length; index += 1) {
    const { name, provider } = usable[index]!;
    const next = usable[index + 1]?.name ?? "(chain exhausted)";
    // Rate-limit cooldown (2026-12-13): a provider that just answered
    // 429/quota stays out of the pool for its full window instead of
    // re-absorbing a generate call (and its 20-second envelope sleeps)
    // every scene. Skipped entries cost nothing; the aggregate error
    // names each cooldown so the operator sees WHY a chain ran dry.
    const cooling = cooldownRemainingMs(name);
    if (cooling > 0) {
      const reason = `rate-limit cooldown, ${Math.ceil(cooling / 60_000)} min left`;
      errors.push(`${name}: ${reason}`);
      fallthroughs.push({
        name,
        line: `provider ${name} rate-limited/quota (${reason}) — falling back to ${next}`,
      });
      continue;
    }
    try {
      const result = await provider.generate(req);
      return { ...result, servedBy: name, fallthroughs };
    } catch (err) {
      if (isRateLimitError(err)) noteRateLimited(name, err);
      const reason = (err as Error).message;
      errors.push(`${name}: ${reason}`);
      const transient = isTransientImageProviderError(err);
      if (opts.pinned === true && index === 0 && !transient) {
        throw new Error(`${name}: ${reason}`);
      }
      fallthroughs.push({
        name,
        line: transient
          ? `provider ${name} rate-limited/quota — falling back to ${next}`
          : `provider ${name} failed (${reason}) — falling back to ${next}`,
      });
    }
  }
  throw new Error(
    errors.join(" | ") ||
      (wantsReferences
        ? "no reference-capable image provider available"
        : "no image provider available"),
  );
}

/** MiniMax's image API caps the prompt at 1500 characters (see
 *  packages/media-generators/src/minimax-image.ts). The budget here is
 *  that ceiling minus a margin, and it bounds the CAST block only — the
 *  brief the expander wrote is the scene's own text. */
export const IMAGE_PROMPT_BUDGET = 1450;

/** How many cast reference images the reference-capable chain accepts.
 *
 *  The caller (sceneJob) must slice the scene's references to this cap —
 *  generateWithChain filters providers by `referenceCount <=
 *  maxReferenceImages`, so handing it three references against MiniMax's
 *  cap of one silently removed the only provider and failed the scene
 *  with "no reference-capable image provider available" (2026-12-12:
 *  every 2+-character scene of one film failed this way). The scene's
 *  FIRST listed characters are the attached ones; the rest keep their
 *  likeness through the anchors already written into the brief.
 *  0 ⇒ attach no references (text anchors only); Infinity ⇒ no cap. */
export function attachedCastReferences(
  chain: readonly {
    provider: {
      supportsReferences?: boolean;
      maxReferenceImages?: number;
    };
  }[],
): number {
  let cap = 0;
  for (const { provider } of chain) {
    if (provider.supportsReferences !== true) continue;
    cap = Math.max(
      cap,
      provider.maxReferenceImages ?? Number.POSITIVE_INFINITY,
    );
  }
  return cap;
}

/**
 * The cast block: which reference image is which person.
 *
 * The expander already wrote the anchors into the brief, and
 * `image-prompt.ts` is explicit that anchors must not be duplicated — so
 * this block carries only what nothing else carries: the binding from
 * reference image N to a role, and the rule that a role is one person.
 *
 * A clipped anchor digest follows as a redundancy net (the expander is
 * a model and may paraphrase; `figure` — the "this is a man, not a
 * literal name" anchor — sorts first and survives the tightest budget).
 * The caller reserves this block's size in the expander's brief budget
 * (`trailingBlockReserve`), so brief + suffix + block stays inside the
 * MiniMax 1500-char cap and the cheapest provider stays reachable; when
 * the budget cannot hold the digest, the heads are still returned whole —
 * they alone decide whether the scene fits minimax or falls through.
 */
export function buildCastBlock(
  identities: readonly SceneIdentity[],
  budget: number,
): string {
  const heads = identities.map(
    (identity, index) =>
      `Reference image ${index + 1} is ${identity.name} (${identity.id}). Use only that person's likeness and proportions. Draw one person per role in the scene, never the turnaround layout.`,
  );
  let block = heads.join("\n");
  const used = block.length + 1;
  let left = budget - used;
  if (left <= 0) return block;
  for (const [index, identity] of identities.entries()) {
    if (left <= 0) break;
    const order = (line: string): number =>
      /^(figure):/.test(line)
        ? 0
        : /^(face_shape|silhouette):/.test(line)
          ? 1
          : 2;
    const digest = identity.anchorLines
      .filter((line) => /^(figure|face_shape|silhouette):/.test(line))
      .sort((a, b) => order(a) - order(b))
      .slice(0, 2)
      .map((line) => (line.length > 60 ? `${line.slice(0, 60)}…` : line))
      .join("; ");
    if (digest === "" || digest.length + 1 > left) continue;
    block = block.replace(heads[index]!, `${heads[index]!} ${digest}`);
    left -= digest.length + 1;
  }
  return block;
}

function visualChatProvider(name: string): Provider {
  return chatProviderFor(name);
}

/** The base edition's image dir for a l10n variant root
 *  (`…/l10n/<lang>/`), or undefined when the root is not a language
 *  variant. This is where `--reuse-images` copies scene frames from. */
export function baseImagesDirOf(projectRoot: string): string | undefined {
  const parts = projectRoot.split(path.sep);
  const l10n = parts.lastIndexOf("l10n");
  if (l10n <= 0 || parts[l10n + 1] === undefined) return undefined;
  // join(sep) keeps the leading empty part, so "/repo/…" stays absolute.
  const base = parts.slice(0, l10n).join(path.sep);
  return path.join(base, "assets", "images");
}

export async function generateSceneVisuals(
  projectRoot: string,
  article: ParsedArticle,
  opts: {
    provider: ImageProviderName;
    /** True when the provider was deliberately chosen (CLI flag or
     *  article frontmatter): only a rate-limit/quota refusal may pass
     *  the pin to the routing fallback; non-transient failures still
     *  fail the scene. */
    providerLocked?: boolean;
    onEvent?: ProgressEmit | undefined;
    /** Historical-picture retrieval: "on" (default) or "off". */
    sources?: ImageSourcesMode | undefined;
    /** Public-domain footage retrieval: "off" (default) or "on". */
    /** A pre-computed video plan — the injection seam for callers that
     *  already know which scenes are footage-worthy. */
    /** A pre-computed source plan — the injection seam for callers that
     *  already know which scenes are historical. */
    sourcePlan?: SceneSourcePlan[] | undefined;
    /** The picture sources to search. Defaults to the standard set
     *  (Commons, Wikipedia, the museums, the project's own pictures). */
    pictureSources?: PictureSource[] | undefined;
    /** Adopt this directory's scene_N.jpg frames for scenes this edition
     *  has not drawn yet (the base edition of a l10n variant). */
    reuseImagesFrom?: string | undefined;
  },
): Promise<string[]> {
  if (opts.provider === "none") {
    updateStoryboardForImages(projectRoot, []);
    return [];
  }
  if (
    opts.provider === "cloudflare-minimax-h3" &&
    !hasCloudflareImageCredentials()
  ) {
    throw new Error(
      "image_provider cloudflare-minimax-h3 requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
    );
  }

  const imageDir = path.join(projectRoot, "assets", "images");
  await mkdir(imageDir, { recursive: true });

  /** Which image model served each scene this run — the style-drift
   *  guard's input. Cache hits report the sidecar's recorded model;
   *  legacy sidecars and archive borrows report nothing and are
   *  skipped. */
  const servedByScene: { scene: number; servedBy: string }[] = [];

  // v0.10.5: per-scene baked text (titles/quotes). Loaded before the scene
  // loop because the digest joins the image cache key — baked text lives
  // inside the jpg, so it is an input, not a post-effect.
  const bakeManifest = await loadBakeManifest(imageDir);

  const refs = projectReferences(projectRoot);
  const isMock = opts.provider === "mock";
  const route = mediaRouting("scene_image");
  // The hybrid route (2026-12-20): the film may name "hybrid", and then
  // EVERY SCENE PICKS ITS MODEL — the cheap one for ordinary shots, the
  // key one for the hard ones (two characters in a frame, a marked key
  // shot, a rejected shot). The rule set lives in
  // scene-image-routing.ts, so the dry-run table and this run agree.
  const hybrid = opts.provider === "hybrid";
  const policy = hybridImagePolicy();
  const routes = planSceneImageProviders({
    article,
    provider: opts.provider,
    policy,
    overrides: readSceneRoutes(projectRoot),
    style: article.frontmatter.image_style,
  });
  // A model in the route that cannot run must fail BEFORE the spend, not
  // at the first scene that needs it.
  for (const provider of new Set(routes.map((r) => r.provider))) {
    if (
      provider === "cloudflare-minimax-h3" &&
      !hasCloudflareImageCredentials()
    )
      throw new Error(
        "image_provider cloudflare-minimax-h3 requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
      );
  }
  // One chain per model in play — a provider instance holds an HTTP
  // client, so the chain is built once and shared by every scene.
  const chains = new Map<string, { name: string; provider: ImageProvider }[]>();
  const chainFor = (
    provider: ImageProviderName,
    withReferences = false,
  ): { name: string; provider: ImageProvider }[] => {
    const key = `${provider}:${withReferences ? "ref" : "plain"}`;
    const cached = chains.get(key);
    if (cached) return cached;
    // `openai` is a chain-of-one: it has no entry in routing.scene_image's
    // fallback tables, so providerChain must not narrow the preference away.
    const built = createImageChain(
      providerChain(route, provider as typeof route.default, withReferences),
    );
    chains.set(key, built);
    return built;
  };

  // v0.6: image-style preset from article.md frontmatter (`image_style:`),
  // defaulting to flat-vector. Shapes prompt expansion + the fallback line.
  const imageStyle = resolveImageStyle(article.frontmatter.image_style);

  // Clip briefs and source planning have separate prompt contracts.
  const expansionProvider = isMock ? null : new MiniMaxProvider();
  const story = planStory(article);
  const visualRoute = isMock || story ? null : loadProviderConfig().visual;
  const imagePromptProvider = visualRoute
    ? visualChatProvider(visualRoute.primary)
    : null;
  const imagePromptFallback =
    visualRoute?.fallback && visualRoute.fallback !== visualRoute.primary
      ? visualChatProvider(visualRoute.fallback)
      : undefined;

  const outputs: string[] = [];
  const generatedImages: string[] = [];
  // Lessons recorded by `video learn` from human review of earlier
  // videos. Active ones (corroborated or high-confidence) are spliced
  // into the image prompt contract. "" in the common case.
  const wsRoot = workspaceRootFor(projectRoot);
  const learnedImageRules =
    wsRoot === null ? "" : promptRules(loadLessonStore(wsRoot), "image-prompt");
  // CS-12: the character bible is shared across films, so it lives at the
  // workspace root rather than inside a project.
  const characterRoot = characterRootFor(projectRoot);
  // Historical pictures: one plan for the whole article, then a retrieval
  // for the scenes the plan marked historical. Both steps are allowed to
  // fail — a picture archive being down must not fail a render.
  const sourceMode = resolveImageSourcesMode(
    opts.sources,
    article.frontmatter.historical_images ?? (story ? "off" : undefined),
  );
  const historical = await resolveHistoricalSources({
    projectRoot,
    article,
    workspaceRoot: wsRoot,
    provider: expansionProvider,
    mode: sourceMode,
    // Whether a reference picture can reach a provider at all. When it
    // cannot, the picture becomes the frame instead of being dropped.
    // Keep the archive's existing direct-frame behavior. The MiniMax
    // reference routes here are for character likenesses.
    referenceCapable: false,
    ...(opts.sourcePlan !== undefined ? { plan: opts.sourcePlan } : {}),
    ...(opts.pictureSources !== undefined
      ? { sources: opts.pictureSources }
      : {}),
  });
  outputs.push(...historical.notes);
  const sourceResolutions = historical.resolutions;
  // The pictures that actually reached a frame (as the frame, or as the
  // reference the model drew from) — written to the attribution file.
  const sourceRecords: { scene: number; record: SceneSourceRecord }[] = [];
  if (learnedImageRules !== "") {
    outputs.push(
      `image prompts: applying ${learnedImageRules.split("\n").filter((l) => l.startsWith("- ")).length} human-review lesson(s)`,
    );
  }
  // Scenes rendered by their own visual families (canvas components,
  // or already ImageBackground) never consume the generated
  // JPG — skip them so image quota is spent only where it lands on screen.
  const selfRendered = selfRenderedSceneNumbers(projectRoot);
  const emit = opts.onEvent ?? noopEmit;
  const total = article.scenes.length;

  // Image generation is the slowest stage of an image-mode film: the LLM
  // prompt expansion plus the image call take ~90 s a scene, and 42 scenes
  // serially is an hour of waiting. The work per scene is independent —
  // its own file, its own API calls — and the provider tolerates
  // concurrent requests (measured: two image calls in 15 s), so the
  // scenes run in a small pool. `IMAGE_POOL` sets its width.
  //
  // Width 4 → 8 on 2026-11-24: a 36-scene film spent 67 min in this
  // stage with ~3 calls in flight and NO provider throttling (zero 429s
  // in the logs); the pool, not the provider, was the constraint. The
  // cap rises to 12 for the same reason — raising it costs nothing
  // when the provider is the bottleneck.
  const poolSize = Math.max(
    1,
    Math.min(12, Number(process.env["IMAGE_POOL"] ?? 8) || 8),
  );

  /** One scene's image: cache check → prompt expansion → generation.
   *  Returns the scene's own log lines and the image path it produced. */
  const failedScenes: number[] = [];
  /** An out-of-credits 429 is the one failure whose fix is neither a
   *  retry nor a provider swap — its message carries the billing fix and
   *  is surfaced verbatim in the step's thrown error. */
  let billingHint: string | null = null;
  const sceneJob = async (
    i: number,
  ): Promise<{ lines: string[]; generated: string | null }> => {
    const lines: string[] = [];
    const scene = article.scenes[i]!;
    const visual = story?.[i]?.prompt ?? scene.visual ?? "";
    if (!visual || visual.trim().length === 0) {
      // A visual-bearing film with a missing visual line would render a
      // self-drawn component — the thing real runs must never ship.
      if (!isMock) failedScenes.push(i + 1);
      return { lines, generated: null };
    }
    if (!story && selfRendered.has(i + 1)) return { lines, generated: null };

    const imagePath = path.join(imageDir, `scene_${i + 1}.jpg`);
    // The hybrid route decides this scene's model; every other film uses
    // one model for every scene.
    const route = routes[i];
    const sceneProvider = route?.provider ?? opts.provider;
    const chain = chainFor(sceneProvider);
    const referenceChain = chainFor(sceneProvider, true);
    const reqSize = requestedImageSize(
      sceneProvider,
      article.frontmatter.format,
    );
    const reqWidth = reqSize.width;
    const reqHeight = reqSize.height;
    // A borrowed historical picture is an image INPUT, so it joins the cache
    // key exactly like the visual line does. A different picture means a
    // different image.
    const cast = resolveSceneCast(projectRoot, article, i);
    // Attach at most as many character references as the provider chain
    // accepts (MiniMax image-01: one). The scene's first listed characters
    // get their reference image; the rest ride on the anchors in the brief.
    // Passing more than the cap let generateWithChain's filter silently
    // drop the only provider and fail the whole scene.
    const castCap =
      cast === null
        ? 0
        : opts.providerLocked === true
          ? attachedCastReferences(referenceChain.slice(0, 1))
          : attachedCastReferences(referenceChain);
    const attachedCast =
      cast === null || castCap <= 0
        ? null
        : {
            identities: cast.identities.slice(0, castCap),
            references: cast.references.slice(0, castCap),
          };
    // A locked provider that cannot take every reference SILENTLY drops
    // the rest (image-01 caps at one) — under a style lock that means a
    // multi-character scene quietly loses its likenesses. Fail loudly
    // instead. The cap is the locked chain's own, so the hybrid route
    // needs no special case: its key model takes every reference.
    if (
      opts.providerLocked === true &&
      cast !== null &&
      cast.references.length > castCap
    ) {
      throw new Error(
        `scene_${i + 1}: ${cast.references.length} character references need a provider that takes them ` +
          `(image-01 keeps only one) — image_provider ${sceneProvider} is locked; ` +
          `switch the lock to minimax-h3, cloudflare-minimax-h3 or openai`,
      );
    }
    const resolution = cast === null ? sourceResolutions.get(i + 1) : undefined;
    let sourceDigest = resolution?.digest ?? "";
    // G1 (v0.8): content-keyed freshness replaces existence-only caching.
    // PR 05: the verdict comes from the ONE image judgment shared with
    // the dry-run impact table — key assembly, sidecar comparison and the
    // legacy-adoption guard live in visual-cache.ts. The key terms are
    // assembled once here so the judge and the direct-borrow re-digest
    // cannot drift apart.
    const keyInput = (digest: string) => ({
      sceneNumber: i + 1,
      visual,
      imageStyle,
      provider: sceneProvider,
      learnedDigest: rulesDigest(learnedImageRules),
      promptRevision: IMAGE_PROMPT_REVISION,
      bakeDigest: bakeDigestFor(i + 1, bakeManifest),
      sourceDigest: digest,
      ...(refs.key(cast?.digest) ? { castDigest: refs.key(cast?.digest) } : {}),
      width: reqWidth,
      height: reqHeight,
    });
    const cacheKeyFor = (digest: string): string =>
      imageCacheKey(keyInput(digest));
    const judgment = judgeImageSceneCache({
      allowAdopt: !story,
      ...keyInput(sourceDigest),
      imageDir,
    });
    let cacheKey = cacheKeyFor(sourceDigest);
    if (judgment.verdict === "cached") {
      if (judgment.servedBy !== undefined)
        servedByScene.push({ scene: i + 1, servedBy: judgment.servedBy });
      return { lines, generated: imagePath };
    }
    if (judgment.verdict === "adopt") {
      // Upgrading must not re-spend on untouched scenes: write the
      // current key, keep the image.
      writeImageCacheSidecar(judgment.jpgPath, judgment.cacheKey);
      return { lines, generated: judgment.jpgPath };
    }
    if (opts.reuseImagesFrom !== undefined && !story) {
      const baseImage = path.join(opts.reuseImagesFrom, `scene_${i + 1}.jpg`);
      if (existsSync(baseImage)) {
        // The stills carry no language — text overlays render per
        // edition — so the translated edition adopts the base frame
        // instead of paying a second full image pass. Keyed with THIS
        // edition's inputs: a later make of this edition reads cached,
        // and the reuse itself never re-spends either. The serving
        // model carries over so the one-model gate stays truthful, and
        // a borrowed-archive attribution travels with the pixels.
        await copyFile(baseImage, judgment.jpgPath);
        const baseServedBy = readImageCacheSidecar(baseImage)?.servedBy;
        writeImageCacheSidecar(judgment.jpgPath, cacheKey, baseServedBy);
        if (baseServedBy !== undefined)
          servedByScene.push({ scene: i + 1, servedBy: baseServedBy });
        const baseSource = sceneSourcePath(opts.reuseImagesFrom, i + 1);
        if (existsSync(baseSource)) {
          await copyFile(
            baseSource,
            path.join(imageDir, path.basename(baseSource)),
          );
          lines.push(
            `scene_${i + 1}: attribution carried over from the base edition`,
          );
        }
        lines.push(`scene_${i + 1}: reused base-edition image (no re-draw)`);
        return { lines, generated: judgment.jpgPath };
      }
    }
    if (existsSync(judgment.jpgPath)) {
      if (!story && cast === null) await rm(judgment.jpgPath, { force: true });
      lines.push(
        `scene_${i + 1}: stale image — regenerating (${judgment.reason ?? "inputs changed"})`,
      );
    }
    // The scene will be drawn now — the model must be runnable. A cached
    // scene never reaches this line, so a re-run of a finished film does
    // not need the other model's credentials.
    if (
      sceneProvider === "openai" &&
      !(process.env["OPENAI_API_KEY"] ?? "").trim()
    )
      throw new Error(
        `scene_${i + 1}: the hybrid route draws this scene with openai — set OPENAI_API_KEY, or change routing.scene_image.hybrid.key in llm.yaml`,
      );

    const itemLabel = `image scene_${i + 1}`;
    const itemAt = { index: i + 1, total };
    const itemT0 = Date.now();
    const emitItem = (
      kind: "start" | "done" | "fail",
      extra: { message?: string } = {},
    ): void => {
      emit({
        kind,
        label: itemLabel,
        ...itemAt,
        elapsedSec: elapsedSinceSec(itemT0),
        ...extra,
      });
    };
    emitItem("start");

    // Borrow the picture, if this scene has one. The download happens HERE,
    // after the cache check, so a cached scene spends no network.
    let borrowed: { bytes: Uint8Array; record: SceneSourceRecord } | null =
      null;
    if (resolution !== undefined && resolution.candidate !== null) {
      const candidate = resolution.candidate;
      const downloaded = await downloadCandidate(candidate);
      const normalized =
        downloaded === null ? null : await normalizeToJpeg(downloaded.bytes);
      if (downloaded === null || normalized === null) {
        lines.push(
          `scene_${i + 1}: could not use the historical picture — generating without it`,
        );
        // The scene's image is about to become a generated one, so any
        // sidecar from an earlier run must go: a sidecar that outlives
        // its picture makes the credit file claim a picture that is not
        // on screen.
        clearSceneSource(imageDir, i + 1);
        // The key must not claim a picture the scene does not use, or the
        // next run would keep the picture-less image as "fresh".
        sourceDigest = "";
        cacheKey = cacheKeyFor(sourceDigest);
      } else {
        borrowed = {
          bytes: normalized.bytes,
          record: {
            schema: "scene-source/1",
            mode: resolution.mode,
            source: candidate.source,
            title: candidate.title,
            author: candidate.author,
            license: candidate.license,
            licenseUrl: candidate.licenseUrl,
            pageUrl: candidate.pageUrl,
            fileUrl: candidate.fileUrl,
            localPath: candidate.localPath,
            digest: sourceDigest,
            sha256: downloaded.sha256,
            retrievedAt: new Date().toISOString(),
          },
        };
      }
    }

    let promptForImage = visual;
    if (imagePromptProvider) {
      try {
        const { prompt, providerName } = await expandScenePrompt(
          {
            id: scene.id,
            visual,
            caption: scene.caption,
            narration: scene.narration,
            // CS-12: the characters this scene cites. Their anchors are
            // spliced into the brief — the image model takes no reference
            // image, so this text is the consistency mechanism.
            ...(scene.characters !== undefined
              ? { characters: scene.characters }
              : {}),
            // Motion opt-in (CS: 动镜): the animators read it off the
            // storyboard the same way they read durations.
            ...(scene.motion !== undefined ? { motion: scene.motion } : {}),
          },
          imagePromptProvider,
          projectRoot,
          i + 1,
          {
            style: imageStyle,
            fallbackProvider: imagePromptFallback,
            learned: learnedImageRules,
            // v0.10: the declared era/region/culture. Absent in older
            // articles, in which case the expander behaves exactly as before.
            setting: article.frontmatter.setting,
            ...(article.frontmatter.format !== undefined
              ? { format: article.frontmatter.format }
              : {}),
            characterRoot,
            ...(cast === null ? {} : { identities: cast.identities }),
            // Reserve room for the cast block this caller appends after the
            // brief (buildCastBlock below). Without the reservation the
            // assembled prompt overflowed MiniMax's 1500 characters and the
            // scene silently lost its cheapest provider. Only the attached
            // subset gets a block — the block names reference images.
            ...(attachedCast === null
              ? {}
              : {
                  trailingBlockReserve: buildCastBlock(
                    attachedCast.identities,
                    IMAGE_PROMPT_BUDGET,
                  ).length,
                }),
            // The borrowed picture is attached to the request; the brief
            // says what it is for.
            ...(borrowed !== null && resolution?.mode === "reference"
              ? {
                  referenceNote: `${borrowed.record.title} — ${borrowed.record.source}, ${borrowed.record.license}`,
                }
              : {}),
          },
        );
        promptForImage = prompt;
        lines.push(
          `assets/images/scene_${i + 1}.prompt.txt (LLM-expanded${providerName ? ` via ${providerName}` : ""}, style=${imageStyle})`,
        );
      } catch (err) {
        // Fall back to the raw visual line so a provider hiccup doesn't
        // stall the whole render. The style suffix still applies — the
        // image model must see the style contract on every path.
        promptForImage = `${visual}\n${stylePromptSuffix(imageStyle)}`;
        lines.push(
          `scene_${i + 1}: prompt expansion failed, using raw visual — ${(err as Error).message.slice(0, 60)}`,
        );
      }
    }

    if (attachedCast !== null) {
      // MiniMax's image API caps the prompt at 1500 characters, and a
      // scene with three characters overflows it when the full anchors are
      // repeated here — the expander already wrote them into the brief
      // (and image-prompt.ts is explicit that anchors must not be
      // duplicated). So this block carries what only it can carry: WHICH
      // reference image is which person — for the attached subset only;
      // the unattached characters have no reference image to name. The
      // anchor digest is a short redundancy net, added only while it fits
      // the budget.
      promptForImage +=
        "\n" +
        buildCastBlock(
          attachedCast.identities,
          IMAGE_PROMPT_BUDGET - promptForImage.length,
        );
    }
    // The 1500-character cap is MiniMax's (image-01 rejects longer
    // prompts). The key model takes longer briefs, so the cap is the
    // base model's rule, not the film's.
    if (story && sceneProvider !== "openai" && promptForImage.length > 1500)
      throw new Error(
        scene.id + ": story prompt plus references exceeds 1500 characters",
      );
    // `direct` mode: the borrowed picture IS the frame. No image model, no
    // spend — the archive's own picture becomes the scene.
    if (borrowed !== null && resolution?.mode === "direct") {
      await writeFile(imagePath, borrowed.bytes);
      writeImageCacheSidecar(imagePath, cacheKey);
      writeSceneSource(imageDir, i + 1, borrowed.record);
      sourceRecords.push({ scene: i + 1, record: borrowed.record });
      emitItem("done");
      lines.push(sourceLogLine(i + 1, borrowed.record));
      return { lines, generated: imagePath };
    }

    // The image prompt is final here (expansion + cast anchors) — write the
    // clip prompt against it before the image is generated. Direct-borrow
    // frames returned above: the archive's picture is not ours to animate.

    try {
      let referenceImages = isMock
        ? undefined
        : (attachedCast?.references ??
          (borrowed !== null && resolution?.mode === "reference"
            ? [
                {
                  base64: Buffer.from(borrowed.bytes).toString("base64"),
                  contentType: "image/jpeg",
                },
              ]
            : undefined));
      if (!isMock && refs.images.length && resolution?.mode !== "direct") {
        const cap = attachedCastReferences(
          opts.providerLocked ? referenceChain.slice(0, 1) : referenceChain,
        );
        if (!cap)
          throw Error(
            "Project references require an image provider supporting references",
          );
        const all = [...(referenceImages ?? []), ...refs.images];
        referenceImages = all.slice(0, cap);
        if (all.length > cap)
          lines.push(
            "Reference limit: kept " +
              cap +
              " of " +
              all.length +
              " (cast/source first)",
          );
      }
      const { bytes, servedBy, fallthroughs } = await heartbeat(
        itemLabel,
        () =>
          generateWithChain(
            referenceImages?.length ? referenceChain : chain,
            {
              prompt: promptForImage,
              width: reqWidth,
              height: reqHeight,
              ...(referenceImages !== undefined ? { referenceImages } : {}),
            },
            { pinned: opts.providerLocked === true },
          ),
        emit,
      );
      for (const fallthrough of fallthroughs) {
        lines.push(`scene_${i + 1}: ${fallthrough.line}`);
      }
      await writeFile(imagePath, bytes);
      writeImageCacheSidecar(imagePath, cacheKey, servedBy);
      servedByScene.push({ scene: i + 1, servedBy });
      if (borrowed !== null) {
        writeSceneSource(imageDir, i + 1, borrowed.record);
        sourceRecords.push({ scene: i + 1, record: borrowed.record });
        lines.push(sourceLogLine(i + 1, borrowed.record));
      } else {
        // This frame is generated, not borrowed — the sidecar must say
        // so by not existing.
        clearSceneSource(imageDir, i + 1);
      }
      emitItem("done");
      lines.push(
        `assets/images/scene_${i + 1}.jpg` +
          (hybrid ? ` (${sceneProvider})` : "") +
          (servedBy !== sceneProvider
            ? ` (served by ${servedBy} fallback)`
            : ""),
      );
      return { lines, generated: imagePath };
    } catch (err) {
      // The reference could not be drawn — but the picture is already in
      // hand, and it may BE the frame. Losing the scene to a provider
      // that could not draw a composed shot is a worse outcome than
      // showing the picture itself.
      if (
        borrowed !== null &&
        borrowed.record.mode === "reference" &&
        resolution?.candidate?.directEligible === true
      ) {
        const directDigest = `direct:${sha256Text(resolution.candidate.digestKey)}`;
        await writeFile(imagePath, borrowed.bytes);
        writeImageCacheSidecar(imagePath, cacheKeyFor(directDigest));
        const record: SceneSourceRecord = {
          ...borrowed.record,
          mode: "direct",
          digest: directDigest,
        };
        writeSceneSource(imageDir, i + 1, record);
        sourceRecords.push({ scene: i + 1, record });
        lines.push(
          `scene_${i + 1}: the reference could not be drawn — the picture becomes the frame`,
        );
        lines.push(sourceLogLine(i + 1, record));
        emitItem("done");
        return { lines, generated: imagePath };
      }
      // Real runs: the post-pool guard below fails the step — no silent
      // fallback art. Mock runs: non-fatal by contract.
      const reason = (err as Error).message;
      const hint = billingHintFor(reason);
      if (hint !== null) billingHint = hint;
      failedScenes.push(i + 1);
      emitItem("fail", { message: reason });
      lines.push(`scene_${i + 1}: image gen failed — ${reason.slice(0, 60)}`);
    }
    return { lines, generated: null };
  };

  // Which pictures are on screen when the run starts. The credit file is
  // rewritten when that set changes — including when a run takes the last
  // borrowed picture away.
  const creditedBefore = JSON.stringify(readAllSceneSources(imageDir));
  // Run the jobs in a pool, then flatten the results in SCENE order so
  // the log reads the same as a serial run.
  const results = new Array<{ lines: string[]; generated: string | null }>(
    article.scenes.length,
  );
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex++;
      if (index >= article.scenes.length) return;
      results[index] = await sceneJob(index);
    }
  };
  const workers = Math.min(poolSize, Math.max(1, article.scenes.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  for (const r of results) {
    if (r === undefined) continue;
    outputs.push(...r.lines);
    if (r.generated !== null) generatedImages.push(r.generated);
  }

  // The plan-and-outcome summary. The console lines below are gone when
  // the run ends, so the file is the durable record of what the film
  // ASKED for a picture and what each scene actually got — including the
  // scenes that asked and got nothing.
  if (historical.planned && historical.plan.length > 0) {
    const summary = writeHistoricalSummaryFile(imageDir, {
      plan: historical.plan,
      resolutions: historical.resolutions,
      // The sidecars on disk are the truth: they say which pictures are
      // actually in the frames.
      sidecars: readAllSceneSources(imageDir),
    });
    outputs.push(
      `assets/images/${path.basename(summary)} (plan + outcome for ${historical.plan.length} scene(s))`,
    );
  } else if (sourceMode === "off") {
    // The film turned the feature off. Say so in the file, so a table
    // from an earlier run cannot be read as this run's outcome.
    const summary = writeHistoricalSummaryFile(imageDir, {
      plan: [],
      resolutions: new Map(),
      disabled: true,
    });
    outputs.push(
      `assets/images/${path.basename(summary)} (historical pictures off for this film)`,
    );
  }

  // The attribution file is written from the SIDECARS on disk, not from
  // this run's records: a scene whose image was cached still borrowed a
  // picture, and the file has to keep saying so. A run that credited
  // nothing but cleared a sidecar (a scene regenerated without its
  // picture) rewrites it too — left alone, the file goes on claiming a
  // picture that is no longer on screen.
  const creditedNow = readAllSceneSources(imageDir);
  if (JSON.stringify(creditedNow) !== creditedBefore) {
    const attribution = writeAttributionFile(imageDir, creditedNow);
    outputs.push(
      `assets/images/${path.basename(attribution)} (${creditedNow.length} borrowed picture(s) credited)`,
    );
  }

  // 2026-11 policy: a REAL-provider run never ships a self-drawn
  // component in place of a missing image. The chain already gave every
  // configured provider a chance; anything still missing fails the step
  // loudly. Offline/mock runs use a quiet theme background instead.
  if (!isMock && failedScenes.length > 0) {
    const tried = [
      ...new Set([...chains.values()].flat().map((c) => c.name)),
    ].join(" → ");
    throw new Error(
      `image generation failed for scene(s) ${failedScenes.join(", ")} ` +
        `(tried: ${tried}) — refusing to ` +
        `render a self-drawn fallback component. ` +
        // The billing hint already ends with "then re-run make (cached
        // scenes stay cached)" — appending the generic tail would repeat it.
        (billingHint !== null
          ? billingHint
          : `Fix the provider or rate limit and re-run; cached scenes are free.`),
    );
  }

  // One film, one image model. Different models interpret the same style
  // contract differently, so a run whose frames came from two models has
  // already lost cross-scene style consistency no matter what the prompt
  // says (2026-12-15 马车夫的座位: adjacent scenes split across
  // minimax-h3 and cloudflare-minimax-h3). Fail the run with the scene
  // table; the fix is a locked provider plus a re-run (cached frames
  // from the right model stay cached).
  //
  // The hybrid route (2026-12-20) is the declared exception: its two
  // models are the policy's own base and key. The declared chain
  // families are the equivalent for plain routes — a quota fallthrough
  // to the chain's own tail (cloudflare-muse, 2026-12-28) is declared,
  // any THIRD model sneaking in still trips the gate.
  assertUniformImageServing(servedByScene, {
    allowed:
      hybrid === true
        ? hybridFamilies(policy, route)
        : declaredImageFamilies([...chains.values()]),
  });

  if (bakeManifest) {
    const baked = await runBakeText({
      imagesDir: imageDir,
      manifest: bakeManifest,
    });
    if (baked.ok && baked.baked.length > 0) {
      outputs.push(
        `assets/images: baked text onto scene(s) ${baked.baked.join(", ")} (Pillow)`,
      );
    } else if (!baked.ok) {
      outputs.push(`bake text failed — ${baked.error ?? "unknown"}`);
    }
  }

  {
    const switched = updateStoryboardForImages(projectRoot, generatedImages);
    if (generatedImages.length > 0) {
      outputs.push(
        `storyboard.yaml: ${switched}/${generatedImages.length} scenes switched to ImageBackground`,
      );
    }
  }
  for (const built of chains.values()) {
    for (const { provider: p } of built) {
      if ("dispose" in p && typeof p.dispose === "function") {
        (p as { dispose: () => void }).dispose();
      }
    }
  }
  return outputs;
}

/** Bind generated stills to image scenes and migrate legacy shape scenes.
 * Scenes without an image keep only the theme background; no geometric
 * illustration fallback is ever restored. */
function updateStoryboardForImages(
  projectRoot: string,
  imagePaths: string[],
): number {
  const storyboardPath = storyboardPathOf(projectRoot);
  if (!existsSync(storyboardPath)) return 0;

  const yamlText = readFileSync(storyboardPath, "utf8");
  let parsed: StoryboardDoc;
  try {
    parsed = parseYaml(yamlText) as StoryboardDoc;
  } catch {
    return 0;
  }
  if (!parsed.scenes) return 0;

  let switched = 0;
  let changed = false;
  for (const scene of parsed.scenes) {
    if (
      scene.visual?.component !== "AnimatedIllustration" &&
      scene.visual?.component !== "ImageBackground"
    ) {
      continue;
    }
    const idNum = scene.id?.match(/scene[-_]?(\d+)/)?.[1];
    if (!idNum) continue;
    const imagePath =
      imagePaths.find((p) => p.includes(`scene_${parseInt(idNum, 10)}.`)) ??
      path.join(
        projectRoot,
        "assets",
        "images",
        `scene_${parseInt(idNum, 10)}.jpg`,
      );
    const imageExists = existsSync(imagePath);
    const previousComponent = scene.visual.component;
    const previous = scene.visual.props ?? {};
    const props =
      previousComponent === "ImageBackground"
        ? { ...previous }
        : {
            ...(previous["fit"] === "cover" || previous["fit"] === "contain"
              ? { fit: previous["fit"] }
              : {}),
            ...(typeof previous["kenBurnsScale"] === "number"
              ? { kenBurnsScale: previous["kenBurnsScale"] }
              : {}),
            ...(isFootageSrc(previous["src"]) ? { src: previous["src"] } : {}),
          };
    if (!isFootageSrc(props["src"])) {
      if (imageExists) props["src"] = imagePath;
      else delete props["src"];
    }
    scene.visual.component = "ImageBackground";
    scene.visual.props = props;
    if (previousComponent === "AnimatedIllustration") switched++;
    changed = true;
  }

  if (changed) {
    writeFileSync(storyboardPath, yamlStringify(parsed), "utf8");
  }
  return switched;
}

export interface AudioConfigShape {
  voice?: string;
  bgm?: string | null;
  /** Multi-BGM timeline (branding 2026-10-05) — overrides `bgm`. */
  bgm_tracks?: { track: string; until_sec?: number }[];
  bgm_fade_in_sec?: number;
  bgm_fade_out_sec?: number;
  /** BGM bed level while narration is silent, in dBFS below full scale.
   *  The mixer default is -18; quieter ambient beds (e.g.
   *  ambient-take-your-pick at -12.5 LUFS) sit too far under the
   *  narration at that level and land the master below -23 LUFS.
   *  Optional — omit to use the mixer default. */
  bgm_attenuation_db?: number;
  /** Master loudness target in integrated LUFS (two-pass linear loudnorm).
   *  Optional — omit for the mixer default (-14); null disables
   *  normalization. */
  loudness_target_lufs?: number | null;
  pause_between_sentences_sec?: number;
  /** MiniMax pronunciation hints, each `"字词 -> pinyin5"`. Threaded into
   *  every TTS request; the TTS cache key moves only for scenes whose
   *  narration contains a hinted word. */
  pronunciations?: string[];
  /** TTS-input text substitutions, each `"原词 -> 替换词"`. */
  tts_text_substitutions?: string[];
  sfx?: Record<string, string>;
  /** Free-text generation prompts keyed by SFX tag — passed to generation
   *  providers (earshot, cloudflare-elevenlabs) verbatim; lookup providers
   *  ignore it. Without a prompt the tag itself is templated into the
   *  request. */
  sfx_prompts?: Record<string, string>;
  /** Seconds every SFX cue starts before its scene's narration (0 = at
   *  narration start). Lets a transition sound land on the cut instead of
   *  under the first word. Optional — omit for 0. */
  sfx_lead_sec?: number;
}

/**
 * Read `audio-config.yaml` — the second human-edit file, and the one
 * the mix is configured by.
 *
 * A MISSING file yields an empty config (a project may have no audio
 * config at all); a MALFORMED one throws, because silently mixing with
 * a config nobody could read is how a project ends up with the wrong
 * BGM and nobody notices.
 */
export async function loadAudioConfig(
  projectRoot: string,
): Promise<AudioConfigShape> {
  const file = path.join(projectRoot, "audio-config.yaml");
  if (!existsSync(file)) return {};
  return parseYaml(await readFile(file, "utf8")) as AudioConfigShape;
}

/**
 * Translate `audio-config.yaml` into mix options.
 *
 * The BGM tag is resolved against the curated library
 * (`assets/bgm/`) with the project's own `assets/audio-assets/bgm/`
 * shadowing it — the file is passed straight to ffmpeg, NOT copied,
 * which would write an mp3 under a .wav name (the library is mp3) and
 * duplicate ~6 MB per project.
 *
 * THIS is the single translation `video make`'s mix step and the
 * standalone `video mix` command both use. They used to have two: the
 * command read mix.yaml (a file the pipeline does not write) and
 * ignored audio-config.yaml entirely, so `video mix` on a project whose
 * config says `bgm: light-gravity` played a DIFFERENT track and
 * dropped every SFX cue (measured 2026-11-16: the command mixed
 * `ambient-take-your-pick` with 0 cues where the make step mixed
 * `light-gravity` with 2 cues).
 */
export async function mixOptionsFromAudioConfig(
  projectRoot: string,
  config: AudioConfigShape,
): Promise<MixProjectOptions> {
  const mixOpts: MixProjectOptions = {};
  if (config.bgm && typeof config.bgm === "string") {
    mixOpts.bgmPath = await resolveLibraryBgm(projectRoot, config.bgm);
  }
  if (config.bgm_tracks && config.bgm_tracks.length > 0) {
    // Multi-BGM timeline (branding 2026-10-05): pre-render the ordered
    // windows into one wav, then mix it through the normal single-bgm
    // path — the ducker and master fades in the engine apply unchanged.
    const wsRoot = workspaceRootFor(projectRoot);
    const total = await totalNarrationSeconds(projectRoot);
    // Resolve every window's track up front: the resolver is async, while
    // planBgmWindows takes a synchronous lookup.
    const resolvedTracks = new Map<string, string>();
    for (const t of config.bgm_tracks) {
      resolvedTracks.set(t.track, await resolveBgmTrack(projectRoot, t.track));
    }
    const windows = planBgmWindows(
      config.bgm_tracks,
      total,
      (track) => resolvedTracks.get(track) ?? path.resolve(projectRoot, track),
    );
    const timelinePath = await renderBgmTimeline(
      windows,
      path.join(projectRoot, "assets", "audio-assets", "bgm", "_timeline.wav"),
    );
    console.log(
      `  bgm timeline: ${windows.map((w) => `${path.basename(w.path)}[${w.startSec.toFixed(1)}-${w.endSec.toFixed(1)}s]`).join(" → ")}`,
    );
    mixOpts.bgmPath = timelinePath;
  }
  if (typeof config.bgm_fade_in_sec === "number") {
    mixOpts.bgmFadeInSec = config.bgm_fade_in_sec;
  }
  if (typeof config.bgm_attenuation_db === "number") {
    mixOpts.bgmAttenuationDb = config.bgm_attenuation_db;
  }
  if (typeof config.bgm_fade_out_sec === "number") {
    mixOpts.bgmFadeOutSec = config.bgm_fade_out_sec;
  }
  if (config.loudness_target_lufs !== undefined) {
    mixOpts.loudnessTargetLufs = config.loudness_target_lufs;
  }
  // CS-15: the SFX cues live in audio-config.yaml — one of the two
  // human-edit files — but the mix engine only ever read mix.yaml, so
  // every cue declared here was silently dropped: the .wav files were
  // materialised and then never played. Pass them through explicitly.
  if (config.sfx !== undefined) {
    mixOpts.sfx = config.sfx;
  }
  if (typeof config.sfx_lead_sec === "number") {
    mixOpts.sfxLeadSec = config.sfx_lead_sec;
  }
  return mixOpts;
}

/**
 * Probe each scene's TTS WAV and rewrite storyboard.yaml so `duration:`
 * matches actual audio length. Now lives in @video/media (shared with
 * `video preview`, which must sync before validating audio-vs-scene).
 */
export { syncSceneDurations as syncStoryboardDurations } from "@video/media";
import { retry, sha256Hex } from "@video/shared";

/** SRT from the duration-synced storyboard: cue boundaries accumulate the
 * MEASURED scene durations, so captions stay aligned when TTS runs longer
 * than the LLM estimated (the common case — that's why sync exists).
 *
 * CS-07: the per-scene split calls the SAME `buildCaptionCues` the burn-in
 * track was compiled with, so the burned captions and this file cannot
 * disagree about where a cue starts. Scene-relative cue times are offset
 * by the accumulated runtime to give absolute SRT stamps. */
export async function writeCaptionsSrt(
  projectRoot: string,
  lang: string,
): Promise<string[]> {
  const scenes = await readSceneTimings(projectRoot);
  const srtPath = path.join(projectRoot, "captions", `${lang}.srt`);
  await mkdir(path.dirname(srtPath), { recursive: true });
  let sceneStart = 0;
  const blocks: string[] = [];
  let index = 0;
  for (const s of scenes) {
    // CS-03: the same window the burn-in uses — the scene's spoken
    // length when it holds silence, so the SRT and the burned captions
    // cannot drift apart. The opening beat (lead-in) shifts the cues
    // forward: the voice starts after it, so the text must too.
    const window = s.speechSec ?? s.duration;
    const leadIn = s.leadInSec ?? 0;
    // The SAME text the compiler burns (captions.text when set, else the
    // narration) — CS-07: the SRT and the burned-in track must not
    // drift apart. The writer used the narration unconditionally, so a
    // storyboard with an explicit caption text produced two different
    // tracks.
    for (const cue of buildCaptionCues(s.captionText, window)) {
      index += 1;
      blocks.push(
        `${index}\n${formatSrtTime(sceneStart + leadIn + cue.startSec)} --> ${formatSrtTime(sceneStart + leadIn + cue.endSec)}\n${cue.lines.join("\n")}\n`,
      );
    }
    sceneStart += s.duration;
  }
  await writeFile(srtPath, blocks.join("\n"), "utf8");
  return [`captions/${lang}.srt`];
}

/** Resolve the narration provider + voice for an article — ONE
 *  resolution shared by the voice-cast stage (which needs the narrator's
 *  voice before TTS exists, PR 07) and the TTS step. Deterministic for
 *  the same inputs, so calling it twice cannot disagree. */
async function resolveNarrationProvider(
  article: ParsedArticle,
  fake: boolean,
): Promise<{ provider: TTSProvider; voice: string; warnings: string[] }> {
  const decision = await resolveAvailableNarration({
    fake,
    ttsProvider: article.frontmatter.tts_provider,
    voice: article.frontmatter.voice,
    language: article.frontmatter.language,
    voiceboxSpeed:
      typeof article.frontmatter.tts_speed === "number"
        ? article.frontmatter.tts_speed
        : undefined,
    ttsSpeed:
      typeof article.frontmatter.tts_speed === "number"
        ? article.frontmatter.tts_speed
        : undefined,
    voiceboxSentencePauseSec:
      typeof article.frontmatter.tts_sentence_pause_sec === "number"
        ? article.frontmatter.tts_sentence_pause_sec
        : undefined,
  });
  for (const w of decision.warnings) {
    console.warn(`warning: ${w}`);
  }
  return {
    provider: decision.provider,
    voice: decision.voice,
    warnings: decision.warnings,
  };
}

async function runTts(
  projectRoot: string,
  article: ParsedArticle,
  audioConfig: AudioConfigShape,
  opts: {
    fake?: boolean;
    narration?: { provider?: TTSProvider; voice?: string };
    useCast?: boolean;
  },
  convertMp3: (
    mp3Bytes: Uint8Array,
    minDurationSec: number,
  ) => Promise<Uint8Array> = mp3ToWav,
  onEvent: ProgressEmit = noopEmit,
): Promise<{
  outputs: string[];
  synthesized: string[];
  cached: string[];
}> {
  const voiceboxSpeed =
    typeof article.frontmatter.tts_speed === "number"
      ? article.frontmatter.tts_speed
      : undefined;
  const voiceboxSentencePauseSec =
    typeof article.frontmatter.tts_sentence_pause_sec === "number"
      ? article.frontmatter.tts_sentence_pause_sec
      : undefined;
  const { provider, voice } = await resolveNarrationProvider(
    article,
    opts.fake === true,
  );
  if (opts.narration !== undefined) {
    opts.narration.provider = provider;
    opts.narration.voice = voice;
  }
  const pause =
    typeof audioConfig.pause_between_sentences_sec === "number"
      ? audioConfig.pause_between_sentences_sec
      : undefined;
  const pronunciations = Array.isArray(audioConfig.pronunciations)
    ? audioConfig.pronunciations.filter(
        (line): line is string =>
          typeof line === "string" && line.includes(" -> "),
      )
    : undefined;
  const substitutions = Array.isArray(audioConfig.tts_text_substitutions)
    ? audioConfig.tts_text_substitutions.filter(
        (line): line is string =>
          typeof line === "string" && line.includes(" -> "),
      )
    : undefined;

  const result = await synthesizeSceneAudio({
    projectRoot,
    scenes: ttsScenesFromArticle(article, opts.useCast),
    provider,
    voice,
    language: article.frontmatter.language,
    ...(pause !== undefined ? { pauseSec: pause } : {}),
    ...(pronunciations !== undefined && pronunciations.length > 0
      ? { pronunciations }
      : {}),
    ...(substitutions !== undefined && substitutions.length > 0
      ? { substitutions }
      : {}),
    ...(voiceboxSpeed !== undefined ? { voiceboxSpeed } : {}),
    ...(voiceboxSentencePauseSec !== undefined
      ? { voiceboxSentencePauseSec }
      : {}),
    convertMp3,
    onEvent,
  });
  return {
    outputs: result.outputs,
    synthesized: result.synthesized,
    cached: result.cached,
  };
}

/** What a scene-pool synthesis run needs. Callers own provider
 *  selection: make resolves the voicebox/minimax degradation chain, the
 *  `video audio` verb passes its Edge/Fake choice. */
export interface SceneAudioParams {
  projectRoot: string;
  scenes: TtsScene[];
  provider: TTSProvider;
  voice: string;
  language: string;
  pauseSec?: number;
  voiceboxSpeed?: number;
  voiceboxSentencePauseSec?: number;
  pronunciations?: string[];
  substitutions?: string[];
  convertMp3?: (
    mp3Bytes: Uint8Array,
    minDurationSec: number,
  ) => Promise<Uint8Array>;
  onEvent?: ProgressEmit;
}

/** The outcome of a synthesis run. `outputs` and `synthesized` list only
 *  the scenes that were synthesized, in SCENE order. */
export interface SceneAudioResult {
  outputs: string[];
  synthesized: string[];
  cached: string[];
  totalDurationMs: number;
}

/** Per-scene narration synthesis with the content-keyed TTS cache — the
 *  one loop behind both `video make`'s tts step and the `video audio`
 *  verb (one WAV-sniff, one cache, one hold-padding rule). */
export async function synthesizeSceneAudio(
  params: SceneAudioParams,
): Promise<SceneAudioResult> {
  const convertMp3 = params.convertMp3 ?? mp3ToWav;
  const onEvent = params.onEvent ?? noopEmit;
  const audioDir = path.join(params.projectRoot, "assets", "audio");
  await mkdir(audioDir, { recursive: true });

  const cached: string[] = [];
  const total = params.scenes.length;

  // Pass 1 — the cache. Every scene is keyed and checked before any
  // synthesis starts, so the pool only ever carries real work.
  interface PendingScene {
    idx: number;
    scene: TtsScene;
    wavPath: string;
    cacheKey: string;
  }
  const pending: PendingScene[] = [];
  for (const [idx, scene] of params.scenes.entries()) {
    if (!scene.narration) continue; // nothing to say — keep any placeholder
    // The ONE cache judgment (PR 04): key derivation, sidecar comparison
    // and byte-size trust live in tts-cache.ts, shared with the dry-run
    // impact table. Only the retry/fallback choice stays execution-only.
    const judgment = judgeTtsSceneCache({
      scene,
      voice: params.voice,
      providerName: params.provider.name,
      language: params.language,
      pauseSec: params.pauseSec,
      voiceboxSpeed: params.voiceboxSpeed,
      voiceboxSentencePauseSec: params.voiceboxSentencePauseSec,
      pronunciations: params.pronunciations,
      substitutions: params.substitutions,
      audioDir,
    });
    if (judgment.verdict === "cached") {
      cached.push(scene.id);
      continue;
    }
    pending.push({
      idx,
      scene,
      wavPath: judgment.wavPath,
      cacheKey: judgment.cacheKey,
    });
  }

  /** One scene's synthesis, conversion and padding — the body of the old
   *  serial loop, now a unit the pool can run. Returns the speech length. */
  const synthesizeOne = async (job: PendingScene): Promise<number> => {
    const { idx, scene, wavPath, cacheKey } = job;
    const itemLabel = `tts ${scene.id}`;
    const itemAt = { index: idx + 1, total };
    const itemT0 = Date.now();
    const emitItem = (
      kind: "start" | "done" | "fail",
      extra: { message?: string } = {},
    ): void => {
      onEvent({
        kind,
        label: itemLabel,
        ...itemAt,
        elapsedSec: elapsedSinceSec(itemT0),
        ...extra,
      });
    };
    emitItem("start");
    let result;
    try {
      const speak = (text: string, voice: string) =>
        retry(
          () =>
            heartbeat(
              itemLabel,
              () =>
                params.provider.synthesize({
                  text: applySubstitutions(text, params.substitutions),
                  voice,
                  ...(params.pronunciations?.length
                    ? { pronunciations: params.pronunciations }
                    : {}),
                  language: params.language,
                  ...(params.pauseSec !== undefined
                    ? { pauseBetweenSentencesSec: params.pauseSec }
                    : {}),
                }),
              onEvent,
            ),
          // Only the rate limit is retried, and only because the pool can
          // cause it: concurrent scenes may arrive faster than the provider
          // allows. Everything else fails exactly as the serial loop did.
          { isRetriable: ttsCallWasRateLimited },
        );
      const lines = scene.lines;
      if (!lines?.length) result = await speak(scene.narration, params.voice);
      else if (lines.length === 1)
        result = await speak(
          lines[0]!.text,
          lines[0]!.speaker === "narrator" ? params.voice : lines[0]!.voice,
        );
      else {
        const workDir = await mkdtemp(path.join(tmpdir(), "story-lines-"));
        const target = path.join(workDir, "scene.wav");
        try {
          await joinSpeech({ workDir, target }, lines, async (line, i) => {
            const part = await speak(
              line.text,
              line.speaker === "narrator" ? params.voice : line.voice,
            );
            const file = path.join(workDir, "part-" + i + ".audio");
            await writeFile(file, part.audio);
            return file;
          });
          const audio = await readFile(target);
          result = {
            audio,
            durationMs: Math.round((await probeAudioDuration(target)) * 1000),
          };
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      }
    } catch (err) {
      // A pending job's on-disk WAV is stale by definition (its cache key
      // did not match, or it was seeded from another project). Synthesis
      // failed, so delete it: `video mix` picks WAVs by scene number
      // without re-checking keys, and a leftover would put the wrong
      // narration under this scene's subtitles.
      await rm(wavPath, { force: true });
      await rm(`${wavPath}.json`, { force: true });
      emitItem("fail", { message: (err as Error).message });
      throw err;
    }
    onEvent({
      kind: "done",
      label: itemLabel,
      ...itemAt,
      elapsedSec: elapsedSinceSec(itemT0),
    });
    // WAV providers return RIFF bytes; everything else is MP3.
    const isWav =
      result.audio.length >= 12 &&
      result.audio[0] === 0x52 &&
      result.audio[1] === 0x49 &&
      result.audio[2] === 0x46 &&
      result.audio[3] === 0x46;
    const wavBytes = isWav
      ? result.audio
      : await convertMp3(result.audio, scene.durationSec);
    // CS-03: the scene's 留白 — silence held after the voice stops. It is
    // padded INTO the narration wav, so the measured scene length is
    // speech + hold and the still frame keeps breathing after the line
    // ends. Padding the wav (rather than the storyboard duration) keeps
    // sync-durations' job intact: it still measures, it never guesses.
    const hold = scene.holdAfterSec;
    const padded =
      hold !== undefined && hold > 0
        ? await appendSilenceToWav(wavBytes, hold)
        : wavBytes;
    // The opening beat: silence BEFORE the voice, so the title card
    // settles (and the music bed rises) before the narration starts.
    // Prepended AFTER the hold padding, so the wav reads
    // [lead-in][speech][hold].
    const leadIn = scene.leadInSec;
    const withLeadIn =
      leadIn !== undefined && leadIn > 0
        ? await prependSilenceToWav(padded, leadIn)
        : padded;
    await writeFile(wavPath, withLeadIn);
    await writeTtsMeta(wavPath, {
      cacheKey,
      synthesizedAt: new Date().toISOString(),
      bytes: withLeadIn.byteLength,
    });
    return result.durationMs;
  };

  // Pass 2 — the pool (2026-11-25). A remote provider is one HTTP call per
  // scene and the calls are independent, so the serial loop left the
  // network idle for every scene but one. A worker that fails stops the
  // others from starting new work; the first error surfaces as before.
  const width = Math.min(ttsPoolWidth(params.provider.name), pending.length);
  const speechMs = new Map<number, number>();
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure !== undefined) return;
      const job = pending[next++];
      if (job === undefined) return;
      try {
        speechMs.set(job.idx, await synthesizeOne(job));
      } catch (err) {
        failure ??= { error: err };
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  if (failure !== undefined) throw failure.error;

  // Fold in SCENE order, so the returned lists read the same as a
  // serial run whatever order the pool finished in.
  const outputs: string[] = [];
  const synthesized: string[] = [];
  let totalDurationMs = 0;
  for (const job of pending) {
    outputs.push(`assets/audio/${job.scene.id}.wav`);
    synthesized.push(job.scene.id);
    totalDurationMs += speechMs.get(job.idx) ?? 0;
  }

  return { outputs, synthesized, cached, totalDurationMs };
}

/** How many scenes may synthesize at once. A remote provider is one HTTP
 *  call per scene and the calls are independent; a local model server
 *  (voicebox, f5tts) is bounded by the GPU, so extra requests would only
 *  queue there. `TTS_POOL` overrides both. */
function ttsPoolWidth(providerName: string): number {
  const raw = process.env["TTS_POOL"];
  const override = Number(raw);
  if (raw !== undefined && Number.isFinite(override) && override >= 1) {
    return Math.floor(override);
  }
  return providerName === "voicebox" || providerName === "f5tts" ? 1 : 4;
}

/** MiniMax reports a rate limit as HTTP 429, or inside a 200 as
 *  `base_resp.status_code` 1002 (minimax-tts.ts surfaces both as the
 *  error's `status`). Edge answers a throttled request with an EMPTY
 *  audio stream instead of a status — "No audio was received" — which
 *  is the same transient condition under another name: the text
 *  synthesizes fine a second later (measured: three scenes that failed
 *  in the pool synthesized without error when sent one at a time).
 *  Nothing else about a TTS call is worth retrying. */
export function ttsCallWasRateLimited(err: unknown): boolean {
  if (!(err instanceof TTSError)) return false;
  if (err.status === 429 || err.status === 1002) return true;
  return /No audio was received/i.test(err.message);
}

/** Sidecar shape for the TTS cache (`scene_N.wav.json`). */
interface TtsCacheMeta {
  cacheKey: string;
  synthesizedAt: string;
  /** WAV byte size at write time — the output half of the cache
   *  identity (PR 03). Sidecars written before PR 03 lack it and are
   *  treated as untrusted (the scene re-synthesizes once). */
  bytes?: number;
}

/** Write `bytes` to a temp dir, run ffmpeg with `args(src, out)`, and
 *  return the output bytes. One scaffold for the three byte-level audio
 *  fixes (lead-in silence, hold silence, SFX re-encode); the tmp dir is
 *  always removed. */
async function ffmpegToBytes(
  prefix: string,
  srcName: string,
  outName: string,
  bytes: Uint8Array,
  args: (src: string, out: string) => string[],
): Promise<Uint8Array> {
  const execFileAsync = promisify(execFile);
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const src = path.join(dir, srcName);
  const out = path.join(dir, outName);
  try {
    await writeFile(src, bytes);
    await execFileAsync("ffmpeg", ["-y", "-i", src, ...args(src, out)]);
    return new Uint8Array(await readFile(out));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Prepend `seconds` of silence to a WAV — the opening beat.
 *
 * The bytes go through ffmpeg's `adelay`, so the result is a real WAV the
 * mixer and the renderer read unchanged; the silence sits at the FRONT of
 * the file, ahead of the voice.
 */
async function prependSilenceToWav(
  wavBytes: Uint8Array,
  seconds: number,
): Promise<Uint8Array> {
  return ffmpegToBytes(
    "video-leadin-",
    "in.wav",
    "out.wav",
    wavBytes,
    (_src, out) => [
      "-af",
      `adelay=${Math.round(seconds * 1000)}:all=1`,
      "-c:a",
      "pcm_s16le",
      out,
    ],
  );
}

/**
 * Append `seconds` of silence to a WAV, preserving its format (sample
 * rate, channels, sample format). The bytes go through ffmpeg, so the
 * result is a real WAV the mixer and the renderer read unchanged — a
 * held frame's silence is part of the audio track, not a gap ffmpeg has
 * to guess at later.
 */
async function appendSilenceToWav(
  wavBytes: Uint8Array,
  seconds: number,
): Promise<Uint8Array> {
  return ffmpegToBytes(
    "video-hold-",
    "in.wav",
    "out.wav",
    wavBytes,
    (_src, out) => ["-af", `apad=pad_dur=${seconds}`, "-c:a", "pcm_s16le", out],
  );
}

async function writeTtsMeta(
  wavPath: string,
  meta: TtsCacheMeta,
): Promise<void> {
  const { writeFile: wf } = await import("node:fs/promises");
  await wf(`${wavPath}.json`, JSON.stringify(meta, null, 2), "utf8");
}

function formatSrtTime(sec: number): string {
  // Decompose from rounded total ms — per-field rounding can emit
  // invalid SRT like 00:00:59,1000.
  const totalMs = Math.round(sec * 1000);
  const h = Math.floor(totalMs / 3_600_000)
    .toString()
    .padStart(2, "0");
  const m = (Math.floor(totalMs / 60_000) % 60).toString().padStart(2, "0");
  const s = (Math.floor(totalMs / 1000) % 60).toString().padStart(2, "0");
  const ms = (totalMs % 1000).toString().padStart(3, "0");
  return `${h}:${m}:${s},${ms}`;
}

export interface AudioAssetDirs {
  bgmDir?: string;
  sfxDir?: string;
  /** SFX resolution: auto (default — local earshot when its CLI is
   *  installed, else Cloudflare ElevenLabs when the Cloudflare
   *  credentials are set, else mock) | earshot | cloudflare-elevenlabs |
   *  mock. A set sfxDir always wins — the user's own library outranks
   *  generation. */
  sfxProvider?: "auto" | "earshot" | "cloudflare-elevenlabs" | "mock";
}

/** Materialize the BGM/SFX tags declared in audio-config.yaml into
 *  assets/audio-assets/{bgm,sfx}/{tag}.wav. SFX resolution order per
 *  tag: sfxDir library (file-based lookup) → local earshot rendering
 *  (chosen by --sfx-provider earshot, or auto when the earshot CLI is
 *  installed) → Cloudflare ElevenLabs generation
 *  (`elevenlabs/eleven-text-to-sound-v3` via Workers AI, chosen by
 *  --sfx-provider cloudflare-elevenlabs or auto with Cloudflare
 *  credentials) → mock silent placeholder. Exported for direct testing. */
export async function runAudioAssets(
  projectRoot: string,
  config: AudioConfigShape,
  dirs: AudioAssetDirs = {},
): Promise<string[]> {
  const outputs: string[] = [];
  const assetsDir = path.join(projectRoot, "assets", "audio-assets");
  await mkdir(path.join(assetsDir, "bgm"), { recursive: true });
  await mkdir(path.join(assetsDir, "sfx"), { recursive: true });

  const mock = () => new MockAudioAssetProvider();
  const fileBased = () =>
    new FileBasedAudioAssetProvider({
      bgmDirectory: dirs.bgmDir ?? dirs.sfxDir ?? ".",
      sfxDirectory: dirs.sfxDir ?? dirs.bgmDir ?? ".",
    });

  /** BGM tags are resolved, not generated: there is no music service any
   *  more. This step no longer materialises BGM at all — `runMix` resolves
   *  the tag against the curated library and hands ffmpeg the real file.
   *  Copying it here would write an mp3 under a .wav name and duplicate
   *  ~6 MB into every project. Only a legacy user-supplied `bgmDir` of
   *  .wav files is still worth staging, and that path is unchanged. */
  const materializeBgm = async (tag: string): Promise<string | null> => {
    if (!dirs.bgmDir) return null;
    const out = path.join(assetsDir, "bgm", `${tag}.wav`);
    if (existsSync(out)) return null;
    const r = await fileBased().pickBackgroundMusic({ tag });
    await writeFile(out, r.bytes);
    return `assets/audio-assets/bgm/${tag}.wav (${r.source}, ${r.license})`;
  };

  if (config.bgm && typeof config.bgm === "string") {
    const line = await materializeBgm(config.bgm);
    if (line) outputs.push(line);
  }
  // Multi-BGM timeline: materialize every NAMED track tag exactly like
  // `bgm` above (path-shaped tracks point at existing files instead).
  for (const t of config.bgm_tracks ?? []) {
    if (isTrackPath(t.track)) continue;
    const line = await materializeBgm(t.track);
    if (line) outputs.push(line);
  }
  // PR 06: resolve the library BGM HERE, before the mix step's tail-cache
  // key is computed. The unresolved-tag placeholder is a mix INPUT, and
  // creating it mid-mix (after the key) made the first build store a key
  // the dry-run table could never reproduce — re-mixing forever.
  if (config.bgm && typeof config.bgm === "string") {
    await resolveLibraryBgm(projectRoot, config.bgm);
  }
  for (const t of config.bgm_tracks ?? []) {
    if (!isTrackPath(t.track)) await resolveLibraryBgm(projectRoot, t.track);
  }
  const sfx = config.sfx ?? {};
  const sfxPrompts = config.sfx_prompts ?? {};
  const sfxProvider = dirs.sfxProvider ?? "auto";
  const cfSfxReady =
    !!process.env.CLOUDFLARE_ACCOUNT_ID && !!process.env.CLOUDFLARE_API_TOKEN;
  const earshotBin = sfxProvider === "mock" ? null : earshotBinary();
  const modelId = defaultModel("sfx", "cloudflare-elevenlabs");
  for (const [sceneId, tag] of Object.entries(sfx)) {
    const out = path.join(assetsDir, "sfx", `${tag}.wav`);
    if (!existsSync(out)) {
      let provider: AudioAssetProvider;
      if (dirs.sfxDir !== undefined) {
        provider = fileBased();
      } else if (
        sfxProvider === "earshot" ||
        (sfxProvider === "auto" && earshotBin !== null)
      ) {
        if (earshotBin === null) {
          throw new Error(
            'sfx_provider earshot needs the earshot CLI — install it (uv pip install "earshot @ git+https://github.com/Leonxlnx/earshot") or set EARSHOT_BIN',
          );
        }
        provider = new EarshotSfxProvider({ binary: earshotBin });
      } else if (
        sfxProvider === "cloudflare-elevenlabs" ||
        (sfxProvider === "auto" && cfSfxReady)
      ) {
        provider = new CloudflareElevenLabsSfxProvider({
          modelId,
          ...(sfxPrompts[tag] !== undefined ? { prompt: sfxPrompts[tag] } : {}),
        });
      } else {
        provider = mock();
      }
      const r = await provider.pickSoundEffect({
        tag,
        ...(sfxPrompts[tag] !== undefined ? { prompt: sfxPrompts[tag] } : {}),
      });
      const bytes = r.source.startsWith("cloudflare-elevenlabs:")
        ? await mp3BytesToWav(r.bytes)
        : r.bytes;
      await writeFile(out, bytes);
      outputs.push(
        `assets/audio-assets/sfx/${tag}.wav [${sceneId}] (${r.source}, ${r.license})`,
      );
    }
  }
  return outputs;
}

/** Re-encode MP3 bytes (the Cloudflare SFX response format) as a real WAV
 *  (44.1 kHz 16-bit) so the staged {tag}.wav name tells the truth and the
 *  mixer receives a file ffmpeg reads without guessing the container. */
async function mp3BytesToWav(mp3: Uint8Array): Promise<Uint8Array> {
  return ffmpegToBytes("video-sfx-", "in.mp3", "out.wav", mp3, (_src, out) => [
    "-c:a",
    "pcm_s16le",
    "-ar",
    "44100",
    out,
  ]);
}

/** Resolve a BGM tag to a real audio file: the project's own
 *  `assets/audio-assets/bgm/` first, then the curated library at
 *  `<repo>/assets/bgm/`. Falls back to a silent placeholder so the mix
 *  still produces an output — an unknown tag is a planning mistake, not a
 *  reason to fail the whole render.
 *
 *  `assets/brand/` is also scanned: it predates the library and holds
 *  channel-level audio a project may already reference by path.
 */
export async function resolveLibraryBgm(
  projectRoot: string,
  tag: string,
): Promise<string> {
  const wsRoot = workspaceRootFor(projectRoot);
  const dirs = [
    path.join(projectRoot, "assets", "audio-assets", "bgm"),
    ...(wsRoot
      ? [curatedBgmDirectory(wsRoot), path.join(wsRoot, "assets", "brand")]
      : []),
  ].filter((d) => existsSync(d));
  try {
    return resolveBgmTag({
      tag,
      ...(dirs[0] !== undefined ? { projectDir: dirs[0] } : {}),
      ...(dirs[1] !== undefined ? { curatedDir: dirs[1] } : {}),
    }).path;
  } catch {
    // An unresolvable tag is a planning mistake, not a reason to fail the
    // render. Write a silent placeholder so ffmpeg always receives a real
    // file — but name it `.silent.wav`: the resolver and library scans
    // skip that suffix, so the placeholder can never shadow the real
    // library again (the old `${tag}.wav` name matched the project-local
    // override path and silenced every future run for that tag).
    const placeholder = path.join(
      projectRoot,
      "assets",
      "audio-assets",
      "bgm",
      `_unresolved-${tag}.silent.wav`,
    );
    // Idempotent write: the placeholder's bytes are deterministic, so an
    // unchanged tag must not bump the file's mtime — the mix tail-cache
    // stamps this file, and a rewritten-identical placeholder made the
    // mix re-run (and re-spend) on every build (PR 06).
    const r = await new MockAudioAssetProvider().pickBackgroundMusic({ tag });
    const existing = existsSync(placeholder)
      ? await readFile(placeholder)
      : null;
    const bytes = Buffer.from(r.bytes);
    if (existing === null || !existing.equals(bytes)) {
      await mkdir(path.dirname(placeholder), { recursive: true });
      await writeFile(placeholder, bytes);
    }
    const available = dirs
      .flatMap((d) => loadLocalBgmLibrary(d))
      .map((e) => e.tag);
    console.error(
      `  ! bgm tag "${tag}" not found — mixing silence. Add it to assets/bgm/,`,
    );
    console.error(
      `    or pick one of: ${available.join(", ") || "<library empty>"}`,
    );
    return placeholder;
  }
}

async function runRenderPreview(
  projectRoot: string,
  requireFootage: boolean,
): Promise<string[]> {
  // In-process call into the shared preview operation (same one behind
  // `video preview`) — no nested CLI subprocess, no dist-path assumptions.
  const { renderPreviewProject } = await import("@video/video-renderer");
  const outcome = await renderPreviewProject(projectRoot, {
    requireFootage,
    log: (l) => console.log(l),
  });
  for (const warning of outcome.warnings) console.warn(warning);
  if (!outcome.ok) {
    for (const line of outcome.lines) console.error(line);
    // The reason may live in the LINES (the storyboard approval gate
    // does) rather than in `error` — a step that reports "preview
    // failed" and nothing else sends the operator hunting.
    const reason =
      outcome.error !== ""
        ? outcome.error
        : (outcome.lines[0] ?? "preview failed");
    throw new Error(reason);
  }
  return outcome.outputs;
}

async function runMix(
  projectRoot: string,
  config: AudioConfigShape,
): Promise<string[]> {
  // The translation lives in one place (`mixOptionsFromAudioConfig`) so
  // the standalone `video mix` command and this step cannot drift — the
  // command used to read mix.yaml instead of audio-config.yaml and
  // mixed a different track with no SFX cues.
  const mixOpts = await mixOptionsFromAudioConfig(projectRoot, config);
  // In-process call into the shared mix operation (the same one behind
  // `video mix`) — no nested CLI subprocess, no dist-path assumptions.
  const outcome = await mixProject(projectRoot, mixOpts);
  for (const warning of outcome.warnings) console.warn(`  ! ${warning}`);
  for (const line of outcome.lines) console.log(line);
  if (!outcome.ok) {
    throw new Error(outcome.error !== "" ? outcome.error : "mix failed");
  }
  return outcome.outputs;
}

/** A track value is a FILE PATH when it looks like one — contains a
 * separator or an audio extension. Everything else is a named tag. */
function isTrackPath(track: string): boolean {
  return /[\\/]/.test(track) || /\.(wav|mp3|m4a|ogg|flac)$/i.test(track);
}

/**
 * Resolve ONE `bgm_tracks` window to a real audio file.
 *
 * A NAMED tag resolves exactly like the single-`bgm` path: the project's
 * own override first, then the curated workspace library, then the
 * workspace brand folder. (Hardcoding <project>/assets/audio-assets/bgm/
 * <tag>.wav broke every multi-window config that named a library track —
 * that file only exists when a `--bgm-dir` was staged, so ffmpeg died with
 * "No such file or directory" while building the timeline.)
 *
 * A PATH-shaped track resolves project-relative first, then workspace-
 * relative: shared brand audio lives in <ws>/assets/brand/.
 */
export async function resolveBgmTrack(
  projectRoot: string,
  track: string,
): Promise<string> {
  if (!isTrackPath(track)) return await resolveLibraryBgm(projectRoot, track);
  const inProject = path.resolve(projectRoot, track);
  if (existsSync(inProject)) return inProject;
  const wsRoot = workspaceRootFor(projectRoot);
  if (wsRoot && existsSync(path.resolve(wsRoot, track))) {
    return path.resolve(wsRoot, track);
  }
  return inProject; // missing → ffmpeg fails loudly downstream
}

/** Sum the measured scene narration wavs — the timeline's `until_sec`
 * values are absolute video seconds, so the windows need the real total,
 * not the article's estimate. */
async function totalNarrationSeconds(projectRoot: string): Promise<number> {
  const audioDir = path.join(projectRoot, "assets", "audio");
  const files = (await readdir(audioDir))
    .filter((f) => /^scene[-_]\d+\.wav$/i.test(f))
    .sort();
  if (files.length === 0) {
    throw new Error(`no scene narration wavs in ${audioDir} — run TTS first`);
  }
  let total = 0;
  for (const f of files) {
    total += await probeAudioDuration(path.join(audioDir, f));
  }
  return total;
}

async function collectOutputs(projectRoot: string): Promise<string[]> {
  const out: string[] = [];
  for (const dir of [
    "assets/audio",
    "captions",
    "assets/audio-assets",
    "output",
  ]) {
    const fullDir = path.join(projectRoot, dir);
    if (!existsSync(fullDir)) continue;
    // Shallow listing only — full recursive scan adds noise to the report.
    // (This used to read a `.placeholder` file that nothing ever writes,
    // so report.outputFiles was always [].)
    try {
      for (const name of await readdir(fullDir)) {
        if (!name.startsWith(".")) out.push(`${dir}/${name}`);
      }
    } catch {
      // unreadable directory — skip it in the report
    }
  }
  return out;
}

export { MockAudioAssetProvider };

/** The chat call the voice-cast stage makes, bound to make's own
 *  expansion provider. */
export function createVoiceCastChat(): VoiceCastChat {
  const provider = new MiniMaxProvider();
  // 2026-12-18 (Plan A): the fallback is GLM, not OpenAI. OpenAI is
  // pay-as-you-go, and this call is advisory — a plan-backed provider
  // covers it.
  const fallback = new GLMProvider();
  // No hidden reasoning: the answer is a small JSON object, and thinking
  // only adds minutes (the judge measured the same trade-off).
  //
  // And it retries: the provider's API answers a valid request with a
  // transient 400 now and then ("invalid params, missing required
  // parameter"), and the analysis catches every error — so one flaky
  // answer silently demoted the whole film to a single narrator, with
  // the characters' own voices never heard.
  //
  // 2026-12-12: a quota-exhausted primary (2056, 429) did exactly that —
  // the analysis came back null and the film lost its cast voices without
  // a word of warning. The fallback (OpenAI) takes the advisory call so
  // the characters keep the timbre the character bible decided.
  return async (messages) =>
    stripReasoning(
      (
        await chatWithFallback(
          provider,
          fallback,
          {
            messages,
            // No explicit temperature: the advisor only attributes quoted
            // lines, and gpt-6.2-sol (the quota fallback) rejects a custom
            // temperature outright — a 400 here silently demoted the film
            // to a single narrator (2026-12-12).
            thinking: "disabled",
            // A bounded request: the shared LLM timeout is 40 minutes
            // (a full draft needs it), which would turn one unanswered
            // request into a 40-minute stall in the middle of a render.
            timeoutMs: 120_000,
          },
          // One quick primary retry — a plan-quota wall will not lift in
          // seconds, so long backoff would only stall the render.
          { sleeps: [2_000] },
        )
      ).response.content,
    );
}

/** Edge-style rate string ("-6%", "+4%") → MiniMax speed multiplier
 *  (0.94, 1.04). Absent or "+0%" → undefined (the provider's default 1). */
function rateToSpeed(rate: string | undefined): number | undefined {
  if (rate === undefined || rate === "+0%") return undefined;
  const m = /^([+-]\d+)%$/.exec(rate);
  if (m === null) return undefined;
  return Math.min(2, Math.max(0.5, 1 + Number(m[1]) / 100));
}

/** One segment → one MP3 on disk. The narrator keeps its own provider;
 *  a cast segment reads through the provider its character's profile
 *  declares — MiniMax for the zh voices the bible casts, Edge otherwise
 *  — so a bible casting reaches the dub rather than being silently
 *  re-routed. */
function voiceCastSynthesizer(
  narrator: TTSProvider,
  language: string,
  dir: string,
): SynthesizeSegment {
  const edge = new Map<string, TTSProvider>();
  let n = 0;
  return async (segment, voice) => {
    let provider: TTSProvider;
    // The narrator already carries whatever endpoint the article resolved
    // to (direct api.minimax.io, or the Cloudflare gateway) — a MiniMax-cast
    // role reads through it instead of a bare provider that would bypass
    // that resolution. Per-role rate nudges are dropped on this path: the
    // narrator's own synthesis settings apply.
    const backend = dubProviderFor({
      speaker: segment.speaker,
      provider: voice.provider,
      voice: voice.voice,
      narratorProvider: narrator.name,
    });
    if (backend === "narrator") {
      provider = narrator;
    } else {
      // Edge takes a rate knob — the Edge-style rate string maps straight
      // onto it ("+4%" → rate). One provider instance per rate.
      if (voice.rate !== undefined) {
        provider =
          edge.get(voice.rate) ?? new EdgeTTSProvider({ rate: voice.rate });
        edge.set(voice.rate, provider);
      } else {
        provider = edge.get("") ?? new EdgeTTSProvider();
        edge.set("", provider);
      }
    }
    // Edge now and then answers a perfectly good request with no audio
    // at all; the same text goes through on a retry.
    let result: TTSResult | undefined;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        result = await provider.synthesize({
          text: segment.text,
          voice: voice.voice,
          language,
        });
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 1200));
      }
    }
    if (result === undefined) throw new Error("voice-cast: synthesis failed");
    const file = path.join(dir, `seg-${n++}.mp3`);
    await writeFile(file, result.audio);
    return { file, durationSec: result.durationMs / 1000 };
  };
}
