import type { Command } from "commander";
import {
  articleMarkdownDurationSec,
  forecastLine,
} from "./completion-forecast-line.js";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { safeGitHead, initState, writeProjectState } from "@video/workflow";
import {
  availableGenerators,
  chatProviderFor,
  chatProviderHasKey,
  isPaidProvider,
  fetchMiniMaxQuota,
  GLMProvider,
  judgePickForName,
  loadDraftAllowPaid,
  loadDraftAuthorChain,
  loadDraftJudgeChain,
  loadDraftJudgeDrainedModel,
  loadProviderConfig,
  mediaRouting,
  modelLabel,
  pickGenerator,
  pickJudgeProvider,
  providerForRole,
  type GeneratorName,
  type JudgePick,
  type Provider,
  type ProviderConfig,
  type ProviderTelemetry,
} from "@video/llm";
import { MiniMaxWebSearch, ResearchError, callResearch } from "@video/research";
import { audienceForLane, laneOf } from "./channel-analytics-analysis.js";
import {
  applyRevisionToMarkdown,
  articleMdToRawArticle,
  articleToStoryboardYaml,
  callDraft,
  DEFAULT_MIN_SCORE,
  parseArticleWithRecovery,
  planReviewRevision,
  renderArticleReviewYaml,
  resolveImageStyle,
  resolveVisualMode,
  frontmatterHasKey as frontmatterHasKeyMd,
  readFrontmatterKey,
  runScoredDraft,
  type ParsedArticle,
  type RawArticle,
  type ReviseFinding,
} from "@video/draft";
import {
  callAudioPlan,
  renderAudioConfig,
  type AudioConfig,
} from "@video/audio-plan";
import { DEFAULT_THEME_NAME } from "@video/theme";
import { TITLE_STYLES } from "@video/video-components";
import { resolveProjectDir } from "./project-path.js";
import { loadReviewPackage } from "./review-command.js";
import { withProgress } from "./ui.js";
import { printCreditsFor } from "./credits-display.js";
import {
  maybeAgentAsk,
  resolveAskTrigger,
  detectAgentEnv,
  type AskCtx,
} from "./agent-ask.js";
import {
  voiceboxStatus,
  parseTtsChoice,
  isEdgeVoiceId,
  edgeSystemVoice,
  minimaxSystemVoice,
  geminiSystemVoice,
} from "@video/tts";

export interface DraftOptions {
  topic?: string;
  cwd?: string;
  /** Revise an existing project from its `video review` report instead
   *  of drafting a new article. The article on disk is the seed: it is
   *  judged, the review's findings are applied surgically, and the
   *  quality loop continues from there. */
  fromReview?: string;
  /** Generator provider. "auto" (the default) picks at random from the
   *  pool — openai | gemini | glm, whichever hold a key (owner call
   *  2026-11-21). */
  model?: "auto" | "minimax" | "glm" | "openai" | "gemini";
  /** Judge provider for the article review loop (2026-10-26 cross-model
   *  design). Default: minimax when its key is set AND the Token Plan
   *  holds quota, else the review role (glm), flipped off the generator
   *  when they collide — see `resolveJudgePick`. 2026-12-28 owner rule:
   *  a drained Token Plan (either window at 0%) seats glm on the
   *  `draft.judge_drained_model` id instead of 429-ing the run
   *  unreviewed. An explicit value always wins. */
  judgeModel?: "minimax" | "glm";
  lang?: "zh-CN" | "en-US";
  duration?: number;
  audience?: string;
  /** Improvement #4: editing-depth / tone knobs (2026-11) — forwarded
   *  verbatim into the drafter prompt when set; absent = byte-identical
   *  prompt to before (same discipline as channelProfile). */
  editingDepth?: "light" | "medium" | "deep";
  tone?: "professional" | "conversational" | "academic" | "narrative";
  /** Path to a file containing pre-existing content to revise. */
  from?: string;
  /** Path to a text/markdown file holding the user's raw idea — the LLM
   *  polishes it into the article but must not change its opinions. */
  ideaFile?: string;
  noWeb?: boolean;
  /** Skip the merged audio-plan step (article.md only). */
  noAudioPlan?: boolean;
  /** v0.7 (video-ask/1): BGM track tag stamped into a freshly written
   *  audio-config.yaml (`none` → bgm: null). Only the bgm key is
   *  overridden — voice and SFX stay as the audio-plan LLM chose. An
   *  existing audio-config.yaml wins (hand edits are a human
   *  checkpoint): the answer is not applied and a warning is printed. */
  bgm?: string;
  /** v0.4 (T8): override the storyboard visual theme. Stamped into the
   *  article frontmatter so articleToStoryboardYaml emits
   *  `style.theme: <theme>` instead of the hardcoded "dark-tech". */
  style?: string;
  /** v0.6: image-style preset for generated scene visuals — written into the
   *  article.md frontmatter (`image_style:`) so `video make` picks it
   *  up. See image-styles.yaml for the presets. Also a
   *  video-ask/1 knob (v0.7): passing it explicitly marks the
   *  image_style question as specified for the agent-ask gate
   *  (docs/v0.7-agent-ask-protocol-plan.md §5–§6). */
  imageStyle?: string;
  /** Visual mode — "image" makes every scene a generated illustration
   *  (the drafter writes no component keywords); "components" is the
   *  default mixed register. Stamped into article.md frontmatter so the
   *  choice survives re-drafts and l10n copies. */
  visualMode?: "image" | "components";
  /** Scene-image provider — written into the article.md frontmatter
   *  (`image_provider:`) so `video make` picks it up. minimax (default)
   *  | mock | none. Also a video-ask/1 knob: passing it explicitly marks
   *  the image_provider question as specified. */
  imageProvider?: string;
  /** CS-01: channel grammar profile stamped into article.md frontmatter
   *  (`channel_profile:`) and carried to storyboard `style.channel_profile`
   *  → VDSL → RenderPlan.style. Distinct from `imageStyle`, which is the
   *  per-film art style. */
  channelProfile?: string;
  /** The title card's artistic treatment — "kai" (horizontal brush 楷
   *  face) or "brush" (vertical running-brush column). Stamped into
   *  article.md frontmatter (`title_style:`) so `video make` picks it
   *  up; the faces are vendored in the workspace's `assets/fonts/`. */
  titleStyle?: string;
  /** 2026-11-20: video format — the single frame-dims source. Stamped
   *  into article.md frontmatter (`format:`) so the storyboard compiler,
   *  image prompts and the requested image raster all derive from it.
   *  landscape (default) = 1920×1080; vertical = 1080×1920. */
  format?: "landscape" | "vertical";
  /** Narration backend — written into article.md frontmatter
   *  (`tts_provider:` + `voice:`) so `video make` picks it up.
   *  minimax-system | voicebox:<profile> | f5tts | edge. Also a
   *  video-ask/1 knob (conditional: only offered when the local
   *  voicebox server answers with cloned profiles). Unspecified
   *  drafts default to minimax-system (speech-2.8-hd) unless a
   *  carried `tts_provider` or a hand-pinned Edge voice says
   *  otherwise — see resolveNarrationConfig. */
  tts?: string;
  /** v0.7 (video-ask/1): force the agent-ask gate — emit the
   *  video-ask/1 question envelope and exit 2 even when no agent
   *  harness is detected. See docs/v0.7-agent-ask-protocol-plan.md §4. */
  ask?: boolean;
  /** v0.7 (video-ask/1): never ask — accept silent defaults even under
   *  an agent harness. Beats --ask and VIDEO_ASK (spec §4 precedence). */
  noAsk?: boolean;
  /** v0.4 (T1): when true, the auto-generated storyboard omits the
   *  `captions: { source: narration }` block (render-time caption
   *  overlay is skipped). */
  noCaptions?: boolean;
  /** Quality gate (2026-10-03, refined 2026-11): after each draft, an LLM
   *  judge rates the article across 8 dimensions × 24 indicators on the
   *  `general_article_v1` profile. Below `minScore` (or when a Critical
   *  finding sits in `risk_flags`) the draft is regenerated with the
   *  judge's feedback, up to `maxAttempts` drafts total; the
   *  best-scoring candidate wins. Disable with --no-review. */
  noReview?: boolean;
  /** Acceptance bar of the article review loop, of 100. Default 70
   *  (C grade on the framework's bands). A Critical finding always
   *  blocks regardless of this number. */
  minScore?: number;
  /** Total draft attempts in the review loop (not extra retries). Default 3. */
  maxAttempts?: number;
  /** How many independent judgments to average per draft. Default 2.
   *
   *  The judge's noise on one draft is ±2.5 points (measured), and the
   *  90-point bar sits inside that band — so a single judgment cannot
   *  tell "this draft improved" from "the dice moved". Two samples
   *  cost ~28 s and ~5k tokens. */
  judgeSamples?: number;
  /** Parallel best-of-N candidates per review round (default 1 = serial).
   *  N > 1 spends N× draft+judge tokens per round and caps wall time at
   *  one round's generation. */
  candidates?: number;
}

export function providerInstance(name: string): Provider {
  return chatProviderFor(name);
}

/** One run record per model call.
 *
 * The draft stage used to write NO run record at all: a 94-minute draft
 * (2026-11-13 — ten model calls) left nothing behind but the article, so
 * the time could only be reconstructed from file mtimes, and every
 * `duration_ms` in the project read 0.
 *
 * Each record says what the call cost (tokens) and what it did on the
 * wire (`telemetry`): `headers_timeout_retries > 0` means the request
 * was issued, thrown away by the client, and re-issued — the failure
 * mode that used to double every long call.
 */
async function writeModelRun(
  projectRoot: string,
  args: {
    stage: "draft" | "draft-judge" | "draft-research" | "draft-audio-plan";
    provider: string;
    usage: { input: number; output: number };
    durationMs?: number;
    claim?: string;
    telemetry?: ProviderTelemetry | undefined;
    error?: string | undefined;
  },
): Promise<void> {
  const { formatRunId, writeRun } = await import("@video/workflow");
  const rate = args.provider === "glm" ? 0.0008 : 0.001;
  await writeRun(projectRoot, {
    run_id: formatRunId(args.stage),
    stage: args.stage,
    status: args.error === undefined ? "succeeded" : "failed",
    actor: "agent",
    tool:
      args.stage === "draft"
        ? "video-draft"
        : args.stage === "draft-judge"
          ? "video-draft-judge"
          : args.stage === "draft-research"
            ? "video-draft-research"
            : "video-draft-audio-plan",
    input_commit: safeGitHead(projectRoot),
    input_files: [],
    output_files:
      args.stage === "draft"
        ? ["article.md"]
        : args.stage === "draft-audio-plan"
          ? ["audio-config.yaml"]
          : [],
    created_at: new Date().toISOString(),
    duration_ms: args.durationMs ?? args.telemetry?.durationMs ?? 0,
    ...(args.claim !== undefined ? { claim: args.claim } : {}),
    provider: args.provider,
    model: modelLabel("chat", args.provider),
    tokens: args.usage,
    estimated_cost_usd:
      (args.usage.input / 1000) * rate + (args.usage.output / 1000) * rate,
    ...(args.telemetry !== undefined
      ? {
          telemetry: {
            requests: args.telemetry.requests,
            streams: args.telemetry.streams,
            headers_timeout_retries: args.telemetry.headersTimeoutRetries,
            reasoning_tokens: args.telemetry.reasoningTokens,
          },
        }
      : {}),
    ...(args.error !== undefined ? { error: args.error } : {}),
  });
}

/** Insert `key: value` into the article's frontmatter block (replace in
 *  place when the key exists). No-op when there is no frontmatter. */
export function stampFrontmatterKey(
  markdown: string,
  key: string,
  value: string,
): string {
  if (!markdown.startsWith("---")) return markdown;
  const end = markdown.indexOf("\n---", 3);
  if (end === -1) return markdown;
  const head = markdown.slice(0, end);
  const rest = markdown.slice(end);
  const re = new RegExp(`^${key}:.*$`, "m");
  if (re.test(head)) return head.replace(re, `${key}: ${value}`) + rest;
  return `${head}\n${key}: ${value}${rest}`;
}

/** True when the article's frontmatter already declares `key`. Default
 *  stamps check this so an explicit flag, a carried key, or a hand-set
 *  value always wins over the baked default. */
export function frontmatterHasKey(markdown: string, key: string): boolean {
  // Format primitives live in @video/draft's article-md module.
  return frontmatterHasKeyMd(markdown, key);
}

/** The article's frontmatter value for `key`, or undefined. */
export function frontmatterValue(
  markdown: string,
  key: string,
): string | undefined {
  // Format primitives live in @video/draft's article-md module.
  return readFrontmatterKey(markdown, key);
}

/** Frontmatter keys the drafter owns: they describe THIS run and must always
 *  reflect the new draft, never be carried over from the old one. */
const DRAFT_OWNED_FRONTMATTER = [
  "project",
  "language",
  "duration_target_sec",
  "voice",
] as const;

/**
 * Carry forward durable config keys from the previous article into the new
 * one (v0.10).
 *
 * `renderArticleMd` builds a fresh four-key frontmatter on every run, and
 * `runDraft` writes it over the existing file without reading it first. So any
 * key a human set by hand — `setting:` above all — silently vanished on the
 * next `video draft`, along with `image_style` / `image_provider` whenever
 * their flags were omitted. An era fix that does not survive a re-draft is not
 * a fix.
 *
 * Only keys absent from `next` are copied; an explicit value always wins, and
 * `stampFrontmatterKey` still overrides afterwards.
 */
export function preserveFrontmatterKeys(
  next: string,
  prev: string | null,
): string {
  if (prev === null) return next;
  if (!prev.startsWith("---") || !next.startsWith("---")) return next;
  const prevEnd = prev.indexOf("\n---", 3);
  const nextEnd = next.indexOf("\n---", 3);
  if (prevEnd === -1 || nextEnd === -1) return next;
  const prevHead = prev.slice(0, prevEnd);
  const nextHead = next.slice(0, nextEnd);

  const present = new Set(
    nextHead
      .split("\n")
      .map((line) => /^([A-Za-z_][A-Za-z0-9_]*):/.exec(line)?.[1])
      .filter((k): k is string => k !== undefined),
  );
  const carried = prevHead
    .split("\n")
    .filter((line) => {
      const key = /^([A-Za-z_][A-Za-z0-9_]*):/.exec(line)?.[1];
      if (key === undefined) return false;
      if (present.has(key)) return false;
      return !(DRAFT_OWNED_FRONTMATTER as readonly string[]).includes(key);
    })
    .map((line) => line.trimEnd());
  if (carried.length === 0) return next;
  return `${nextHead}\n${carried.join("\n")}${next.slice(nextEnd)}`;
}

/** The voice id that goes with a narration backend.
 *
 * The backend and the voice are ONE decision: a voice id only means
 * something to the backend that owns it, so an Edge id under a MiniMax
 * provider (or the reverse) fails at synthesis, not at config time.
 *
 * Precedence:
 *   1. `--tts <choice>` — the explicit answer always wins.
 *   2. A carried `tts_provider` — a previous article's backend is
 *      durable project config and outranks the default.
 *   3. An Edge voice id — it implies the Edge backend, so a human who
 *      pinned `zh-CN-XiaoxiaoNeural` keeps that voice (and gets the
 *      backend that can speak it).
 *   4. The default: MiniMax speech-2.8-hd with the system narrator.
 */
export function resolveNarrationConfig(input: {
  ttsChoice?: string | undefined;
  language: string;
  /** The provider carried forward from the previous article, if any. */
  carriedProvider?: string | undefined;
  /** The voice the drafter wrote into the new article. */
  draftVoice?: string | undefined;
}): { provider: string; voice: string } {
  const voiceFor = (provider: string): string => {
    const draft = input.draftVoice;
    if (provider === "edge") {
      return draft !== undefined && isEdgeVoiceId(draft)
        ? draft
        : edgeSystemVoice(input.language);
    }
    if (provider === "minimax" || provider === "cloudflare-minimax") {
      return draft !== undefined && !isEdgeVoiceId(draft)
        ? draft
        : minimaxSystemVoice(input.language);
    }
    if (provider === "gemini") {
      // The drafter writes the MiniMax default voice into every fresh
      // article; replace that (or an Edge id) with Gemini's narrator, but
      // keep a Gemini voice the previous article already pinned.
      const foreign =
        draft === undefined ||
        isEdgeVoiceId(draft) ||
        draft === minimaxSystemVoice("zh-CN") ||
        draft === minimaxSystemVoice("en-US");
      return foreign ? geminiSystemVoice(input.language) : draft;
    }
    // voicebox takes a PROFILE NAME and f5tts ignores the id entirely —
    // neither can be defaulted, so whatever the draft carries stands.
    return draft ?? "";
  };

  if (input.ttsChoice !== undefined) {
    const { ttsProvider, voice } = parseTtsChoice(
      input.ttsChoice,
      input.language,
    );
    return {
      provider: ttsProvider,
      voice: voice !== undefined ? voice : voiceFor(ttsProvider),
    };
  }
  if (input.carriedProvider !== undefined) {
    return {
      provider: input.carriedProvider,
      voice: voiceFor(input.carriedProvider),
    };
  }
  if (input.draftVoice !== undefined && isEdgeVoiceId(input.draftVoice)) {
    return { provider: "edge", voice: input.draftVoice };
  }
  const provider = mediaRouting("draft_narration");
  const voice =
    provider === "minimax"
      ? minimaxSystemVoice(input.language)
      : voiceFor(provider);
  return { provider, voice };
}

export type AudioPlanStep =
  | {
      status: "written";
      config: AudioConfig;
      tokens: { input: number; output: number };
      /** Provider that served the plan call + what it did on the wire. */
      providerName: string;
      telemetry: ProviderTelemetry;
    }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

/** Merged audio-plan step of `video draft`: write audio-config.yaml from
 *  the freshly drafted article. Keeps an existing audio-config.yaml
 *  (hand edits are a human checkpoint — regenerate explicitly via
 *  `video audio-plan`); an LLM failure degrades to a hint instead of
 *  failing the draft, whose primary artifact is article.md. */
export async function writeAudioConfigIfAbsent(
  projectRoot: string,
  article: ParsedArticle,
  provider: Provider,
  fallback: Provider | null,
  opts: { skip?: boolean; bgm?: string; voice?: string } = {},
): Promise<AudioPlanStep> {
  const outPath = path.join(projectRoot, "audio-config.yaml");
  if (opts.skip) {
    return { status: "skipped", reason: "--no-audio-plan" };
  }
  if (existsSync(outPath)) {
    return { status: "skipped", reason: "exists" };
  }
  try {
    const { config, yaml, usage, providerName, telemetry } = await withProgress(
      "audio-plan",
      () =>
        callAudioPlan(
          { article, language: article.frontmatter.language },
          provider,
          fallback,
        ),
    );
    // The audio plan is a model call too — it belongs in the stage's
    // run records like every other one.
    await writeModelRun(projectRoot, {
      stage: "draft-audio-plan",
      provider: providerName,
      usage,
      telemetry,
    });
    // v0.7 (--bgm): stamp the answered tag over the audio-plan LLM's
    // pick for the `bgm:` key ONLY (voice and sfx stay LLM-chosen);
    // `none` → bgm: null. Re-rendered with the package's own
    // serializer so every other line (incl. fade keys) is untouched.
    let outYaml = yaml;
    let outConfig = config;
    if (opts.bgm !== undefined) {
      outConfig = { ...config, bgm: opts.bgm === "none" ? null : opts.bgm };
      outYaml = renderAudioConfig(outConfig);
    }
    // The voice is NOT the planner's to choose: the backend and the
    // voice id are one decision, and the backend is already settled in
    // article.md's frontmatter. Stamp the same id there so the two
    // files cannot disagree — a disagreement reads as "the plan says one
    // narrator, the article says another", and the make path follows
    // the article.
    if (opts.voice !== undefined) {
      outConfig = { ...outConfig, voice: opts.voice };
      outYaml = renderAudioConfig(outConfig);
    }
    await writeFile(outPath, outYaml, "utf8");
    return {
      status: "written",
      config: outConfig,
      tokens: usage,
      providerName,
      telemetry,
    };
  } catch (err) {
    return { status: "failed", error: (err as Error).message };
  }
}

/** The generator the pool draws, or null when the caller named one
 *  explicitly. "auto" (and an absent --model) asks for the pool; a
 *  named provider is honoured verbatim. */
export function resolvePoolPick(
  model: string | undefined,
  pool: readonly string[],
  rng: () => number = Math.random,
): string | null {
  if (model !== undefined && model !== "auto") return null;
  return pickGenerator(pool, rng);
}

/** The generator that writes the article (and the storyboard derived
 *  from it): the pool pick when there is one, the named provider when
 *  the caller named it, and the research role's primary otherwise.
 *
 *  2026-12-18 (Plan A+B): superseded by `selectDraftProviders`, which
 *  also picks the judge and the author's fallback from cost-ordered
 *  chains. Kept for callers that only need a name. */
export function resolveGeneratorName(
  model: string | undefined,
  poolPick: GeneratorName | null,
  cfg: ProviderConfig,
): string {
  if (poolPick !== null) return poolPick;
  if (model !== undefined && model !== "auto") return model;
  return providerForRole(cfg, "research");
}

/** The judge. An explicit --judge-model wins; otherwise MiniMax when it
 *  holds a key AND the Token Plan holds quota (owner call 2026-11-21:
 *  the grader stays fixed while the generators rotate; 2026-12-28 owner
 *  rule: a drained plan — either window at 0% — never judges); otherwise
 *  the review role, flipped off the generator when they collide. */
export function resolveJudgePick(opts: {
  judgeModel?: string | undefined;
  generator: string;
  cfg: ProviderConfig;
  minimaxCanJudge: boolean;
  /** Measured at run start — see `fetchMiniMaxQuota`. An unreadable
   *  probe is NOT drainage: minimax stays and a real 429 fails loudly
   *  per attempt. */
  minimaxDrained?: boolean;
}): JudgePick {
  if (opts.judgeModel !== undefined) {
    return judgePickForName(opts.judgeModel, opts.cfg);
  }
  if (
    opts.minimaxCanJudge &&
    opts.minimaxDrained !== true &&
    opts.generator !== "minimax"
  ) {
    return { name: "minimax", fallback: undefined, flipped: false };
  }
  const pick = pickJudgeProvider(opts.cfg, opts.generator);
  if (opts.minimaxDrained !== true) return pick;
  // Drained: minimax never judges and never serves as the judge's
  // fallback — a fallback into a drained plan just 429s the retry.
  // When the flip landed on minimax anyway (the generator sat in GLM's
  // seat), the review role's non-minimax slot takes it and the run
  // continues under the loud self-judge warning rather than 429-ing
  // unseen.
  const judge =
    pick.name === "minimax" && opts.cfg["review"].primary !== "minimax"
      ? opts.cfg["review"].primary
      : pick.name;
  return {
    name: judge,
    fallback:
      pick.fallback === "minimax" || pick.fallback === judge
        ? undefined
        : pick.fallback,
    flipped: pick.flipped,
  };
}

/** 2026-12-18 (Plan A+B): who writes the draft, who judges it, and what
 *  the writer falls back to.
 *
 *  - the AUTHOR is the pool pick (a different generator per film, so a
 *    different failure mode per film) when it is usable, else the first
 *    usable provider in the cost-ordered author chain;
 *  - the JUDGE is the first usable provider in the judge chain that is
 *    NOT the author — cross-model scoring is the point of a second seat;
 *  - the author's FALLBACK is the first usable provider in the author
 *    chain that is neither the author nor the judge: a fallback that
 *    landed on the judge would score the author's own words;
 *  - a pay-as-you-go provider is usable only when `draft.allow_paid`
 *    says so, so a run that cannot get a free tier stops with a message
 *    instead of spending.
 */
export interface DraftProviderSelection {
  author: string | null;
  judge: string | null;
  fallback: string | null;
  /** Why the run must not start (no author, or no second-family judge). */
  blocked: string | null;
}

export function selectDraftProviders(opts: {
  /** The pool members that hold a key. */
  pool: readonly string[];
  /** The random pick out of the pool (null when the caller pinned a model). */
  poolPick: string | null;
  /** An explicit --model: an intentional choice spends, paid gate aside. */
  pinned?: string | undefined;
  /** An explicit --judge-model: it wins outright and never flips. */
  pinnedJudge?: string | undefined;
  authorChain: readonly string[];
  judgeChain: readonly string[];
  allowPaid: boolean;
  hasKey: (name: string) => boolean;
}): DraftProviderSelection {
  /** The paid gate: a pay-as-you-go provider is never picked while the
   *  gate is shut, keyed or not. */
  const allowed = (name: string): boolean =>
    opts.allowPaid || !isPaidProvider(name);
  const keyed = (name: string): boolean => opts.hasKey(name);
  /** Keyed first, then unkeyed: a provider without a key fails loudly
   *  with its own error, which beats a vague "nothing available". */
  const pick = (
    chain: readonly string[],
    skip: readonly string[],
  ): string | null =>
    chain.find(
      (name) => allowed(name) && keyed(name) && !skip.includes(name),
    ) ??
    chain.find((name) => allowed(name) && !skip.includes(name)) ??
    null;

  const pinned = opts.pinned;
  const author =
    pinned !== undefined
      ? pinned
      : opts.poolPick !== null && allowed(opts.poolPick)
        ? opts.poolPick
        : pick(opts.authorChain, []);
  if (author === null) {
    return {
      author: null,
      judge: null,
      fallback: null,
      blocked:
        "no draft provider available — every tier in draft.author_chain is " +
        "either keyless or pay-as-you-go (set draft.allow_paid: true to spend)",
    };
  }
  const judge =
    opts.pinnedJudge !== undefined
      ? opts.pinnedJudge
      : pick(opts.judgeChain, [author]);
  if (judge === null) {
    return {
      author,
      judge: null,
      fallback: null,
      blocked:
        `no judge provider other than ${author} is available — self-judged ` +
        "scores are refused (set draft.allow_paid: true to spend, or wait for a tier)",
    };
  }
  const fallback = pick(opts.authorChain, [author, judge]);
  return { author, judge, fallback, blocked: null };
}

export async function runDraft(opts: DraftOptions): Promise<number> {
  // Validate input flags before project lookup so the user sees the
  // most useful error first (no point telling them the project is
  // missing when their flags are already wrong).
  if (opts.ideaFile !== undefined && opts.from !== undefined) {
    console.error(`--file and --from are mutually exclusive:`);
    console.error(
      `  --file <path>  your raw idea (polished, opinions preserved)`,
    );
    console.error(`  --from <path>  an existing article to revise`);
    return 1;
  }
  let fromContent: string | undefined;
  if (opts.from) {
    const fromPath = path.resolve(opts.from);
    if (!existsSync(fromPath)) {
      console.error(`--from file not found: ${fromPath}`);
      return 1;
    }
    fromContent = await readFile(fromPath, "utf8");
  }
  let ideaSeed: string | undefined;
  if (opts.ideaFile) {
    const ideaPath = path.resolve(opts.ideaFile);
    if (!existsSync(ideaPath)) {
      console.error(`--file not found: ${ideaPath}`);
      return 1;
    }
    ideaSeed = await readFile(ideaPath, "utf8");
    if (ideaSeed.trim().length === 0) {
      console.error(`--file is empty: ${ideaPath}`);
      return 1;
    }
  }

  // v0.7 (video-ask/1): the ask gate sits before provider config /
  // project resolution / web search, so the exit-2 path constructs no
  // provider and writes no file (spec §4). null = run normally.
  // The tts question is conditional on a healthy local voicebox — probe
  // here (the ask module stays I/O-free). Humans never pay the probe:
  // it only runs when the gate could actually ask.
  //
  // The seed mode skips the gate: the project's own frontmatter IS the
  // answer (language, duration, voice, backend, image style) — asking
  // again would invite the agent to overwrite the human's config with
  // defaults.
  let askCtx: AskCtx | undefined;
  const askTrigger =
    opts.fromReview !== undefined
      ? { mode: "off" as const }
      : resolveAskTrigger(opts);
  if (
    askTrigger.mode !== "off" &&
    (askTrigger.mode === "force" || detectAgentEnv())
  ) {
    const status = await voiceboxStatus();
    if (status.healthy && status.profiles.length > 0) {
      askCtx = { voiceboxProfiles: status.profiles };
    }
  }
  const askExit =
    opts.fromReview !== undefined
      ? null
      : await maybeAgentAsk(opts, process.argv, askCtx);
  if (askExit !== null) {
    // No process.exitCode here: callers get the code from the return
    // value (the commander action assigns it; a sticky write here would
    // leak the exit code into unrelated library callers' processes).
    return askExit;
  }
  // `--from-review <project>`: the project to revise is given
  // explicitly, and its article.md + review report become the loop's
  // seed. Without it the topic names the project, as before.
  let seed:
    | {
        markdown: string;
        raw: RawArticle;
        findings: ReviseFinding[];
      }
    | undefined;
  let topic = opts.topic;
  let resolvedProject: ReturnType<typeof resolveProjectDir>;
  if (opts.fromReview !== undefined) {
    resolvedProject = resolveProjectDir(opts.fromReview, opts.cwd);
    if (!resolvedProject.ok) {
      console.error(resolvedProject.message);
      return 1;
    }
    const root = resolvedProject.root;
    const articleFile = path.join(root, "article.md");
    if (!existsSync(articleFile)) {
      console.error(`missing ${articleFile} — run \`video draft\` first`);
      return 1;
    }
    let review;
    try {
      review = await loadReviewPackage(root);
    } catch (err) {
      console.error(`✗ ${(err as Error).message}`);
      return 1;
    }
    const articleMd = await readFile(articleFile, "utf8");
    let parsedArticle;
    try {
      parsedArticle = parseArticleWithRecovery(articleMd).article;
    } catch (err) {
      console.error(`✗ article.md is malformed: ${(err as Error).message}`);
      return 1;
    }
    const base = articleMdToRawArticle(parsedArticle);
    const plan = planReviewRevision(review, base);
    if (plan.findings.length === 0) {
      console.error("✗ no review finding maps to a passage in article.md");
      for (const s of plan.skipped) {
        console.error(`  - ${s.source}: ${s.reason}`);
      }
      return 1;
    }
    seed = { markdown: articleMd, raw: base, findings: plan.findings };
    // The project names itself: the article's title, else its slug.
    topic = parsedArticle.title ?? parsedArticle.frontmatter.project;
    console.log(
      `▷ revising ${opts.fromReview} from its review — ${plan.findings.length} finding(s), ${plan.skipped.length} skipped`,
    );
  } else {
    if (topic === undefined || topic.trim() === "") {
      console.error("✗ a topic is required (or use --from-review <project>)");
      return 1;
    }
    resolvedProject = resolveProjectDir(topic, opts.cwd);
    if (!resolvedProject.ok) {
      console.error(resolvedProject.message);
      console.error(
        `hint: scaffold it with \`video new <topic>\` first, then re-run`,
      );
      return 1;
    }
  }
  const projectRoot = resolvedProject.root;

  const cfg = loadProviderConfig();
  const pool = availableGenerators();
  const poolPick = resolvePoolPick(opts.model, pool);
  // 2026-12-18 (Plan A+B): the author, the judge and the author's
  // fallback each come from a COST-ORDERED chain (flat plan → weekly
  // plan → pay-as-you-go), the judge never shares a provider with the
  // author, and a paid provider is only reachable when
  // `draft.allow_paid` says so. A run that cannot get a free tier stops
  // with a message instead of spending.
  const selection = selectDraftProviders({
    pool,
    poolPick,
    ...(opts.model !== undefined && opts.model !== "auto"
      ? { pinned: opts.model }
      : {}),
    ...(opts.judgeModel !== undefined ? { pinnedJudge: opts.judgeModel } : {}),
    authorChain: loadDraftAuthorChain(),
    judgeChain: loadDraftJudgeChain(),
    allowPaid: loadDraftAllowPaid(),
    hasKey: chatProviderHasKey,
  });
  if (selection.blocked !== null) {
    console.error(`✗ ${selection.blocked}`);
    return 1;
  }
  const chosenName = selection.author as string;
  const provider = providerInstance(chosenName);
  // The author's fallback: a provider that is neither the author nor the
  // judge, so a fallback can never score the author's own words.
  const fallback = selection.fallback
    ? providerInstance(selection.fallback)
    : null;
  const fallbackName = selection.fallback;
  // 2026-10-26 cross-model judging: the judge must grade with a different
  // provider than the generator. An explicit --judge-model override wins
  // and never flips.
  const judgeName = selection.judge as string;
  const minimaxCanJudge = (process.env["MINIMAX_API_KEY"] ?? "").trim() !== "";
  // 2026-12-28 owner rule: judge on quota, not on hope. A drained Token
  // Plan 429s the judge mid-run and ships the draft unreviewed (measured
  // 2026-12-28: exactly that on a 0% 5h window). An unreadable probe is
  // not drainage — minimax stays, the attempt reports 429s itself.
  let minimaxDrained = false;
  if (minimaxCanJudge) {
    try {
      const quota = await fetchMiniMaxQuota();
      minimaxDrained =
        quota.intervalRemaining <= 0 || quota.weeklyRemaining <= 0;
    } catch {
      /* unreadable ≠ drained */
    }
  }
  const judgePick = resolveJudgePick({
    ...(opts.judgeModel !== undefined ? { judgeModel: opts.judgeModel } : {}),
    generator: chosenName,
    cfg,
    minimaxCanJudge,
    minimaxDrained,
  });
  if (judgePick.flipped) {
    console.error(
      `  ! judge flipped to ${judgePick.name} — ${chosenName} generated the draft; scoring must be cross-model`,
    );
  }
  if (judgePick.name === chosenName) {
    console.error(
      `  ! WARNING: judge = generator = ${chosenName} — self-judged scores (fix review: in llm config or pass --judge-model)`,
    );
  }
  let judgeProvider = providerInstance(judgePick.name);
  const drainedJudgeModel = loadDraftJudgeDrainedModel();
  if (
    minimaxDrained &&
    judgePick.name === "glm" &&
    drainedJudgeModel !== undefined
  ) {
    judgeProvider = new GLMProvider({ defaultModel: drainedJudgeModel });
  }
  if (minimaxDrained) {
    console.log(
      `  ! minimax Token Plan drained — judge: ${judgePick.name}` +
        (judgePick.name === "glm" && drainedJudgeModel !== undefined
          ? ` (${drainedJudgeModel})`
          : ""),
    );
  }
  // 2026-12-18 (Plan B): the judge's fallback must NOT be the author.
  // The review role's fallback is MiniMax, and MiniMax is often the
  // author — a judge that falls back to the author grades its own
  // words. With no other family left the judge call simply fails, and
  // the draft ships unreviewed (loud) instead of self-scored (quiet).
  const judgeFallback =
    judgePick.fallback !== undefined && judgePick.fallback !== chosenName
      ? providerInstance(judgePick.fallback)
      : null;
  if (judgePick.fallback !== undefined && judgePick.fallback === chosenName) {
    console.error(
      `  ! judge fallback ${judgePick.fallback} is the generator — dropped; a failed judge means an unreviewed draft, not a self-scored one`,
    );
  }
  console.log(
    `  generator: ${chosenName} (pool: ${pool.join(", ") || "empty"}) · judge: ${judgePick.name}` +
      ` · fallback: ${fallbackName ?? "none"}` +
      (loadDraftAllowPaid() ? "" : " · paid: blocked"),
  );
  // 2026-12-19 (credits design §3 #2): the remaining balance of the
  // providers in play, right under the selection line. Display only —
  // a probe that fails is skipped silently and never blocks the draft.
  await printCreditsFor([
    chosenName,
    judgePick.name,
    ...(fallbackName !== null ? [fallbackName] : []),
  ]);
  const language = opts.lang ?? "zh-CN";
  const duration = opts.duration ?? 360;
  // No explicit --audience: name the audience the topic's catalogue lane
  // already watches (audienceForLane(laneOf(topic))). The old blanket
  // "developers" default bent non-technical subjects toward software
  // framing (2026-12-08 史料还是想象 regression).
  const audience =
    opts.audience ?? audienceForLane(laneOf(topic)) ?? "developers";

  let webContext: { url: string; title: string; snippet: string }[] | undefined;
  // The seed mode skips the topic search: the article already exists,
  // and searching for its title buys nothing. The fact-check research
  // (inside the loop) does its own search per claim.
  if (!opts.noWeb && opts.fromReview === undefined) {
    try {
      webContext = await withProgress("web search", () =>
        new MiniMaxWebSearch().search(topic),
      );
    } catch {
      webContext = undefined;
    }
  }

  const draftInput = {
    topic,
    audience,
    language,
    duration,
    ...(opts.visualMode !== undefined
      ? { visualMode: resolveVisualMode(opts.visualMode) }
      : {}),
    ...(opts.editingDepth !== undefined
      ? { editingDepth: opts.editingDepth }
      : {}),
    ...(opts.tone !== undefined ? { tone: opts.tone } : {}),
    ...(fromContent !== undefined ? { fromContent } : {}),
    ...(ideaSeed !== undefined ? { ideaSeed } : {}),
    ...(webContext && webContext.length > 0 ? { webContext } : {}),
    ...(opts.channelProfile !== undefined
      ? { channelProfile: opts.channelProfile }
      : {}),
  };

  let markdown: string;
  let usage: { input: number; output: number };
  let servedBy: string;
  let judgeModelName: string | null = null;
  let judgeSpend: { input: number; output: number } | null = null;
  if (opts.noReview === true) {
    const initial = { provider, fallback };
    const draft = await withProgress(
      `drafting article (${initial.provider.name})`,
      () => callDraft(draftInput, initial.provider, initial.fallback),
    );
    markdown = draft.markdown;
    usage = draft.usage;
    servedBy = draft.providerName;
    await writeModelRun(projectRoot, {
      stage: "draft",
      provider: draft.providerName,
      usage: draft.usage,
      ...(draft.telemetry !== undefined ? { telemetry: draft.telemetry } : {}),
    });
  } else {
    const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
    // The seed mode's budget is smaller on purpose: the user asked for
    // the REVIEW's findings to be applied, not for a fresh optimization
    // run against the 90 bar — every extra attempt is ~15 min of
    // revision+judge over a whole article. Two = the seed's judge call
    // plus one revision that applies the findings. Raise it explicitly
    // with --max-attempts when the loop should keep refining.
    const maxAttempts =
      opts.maxAttempts ?? (opts.fromReview !== undefined ? 2 : 8);
    const result = await withProgress(
      `drafting article (${chosenName}, judged by ${judgePick.name})`,
      async () => {
        return await runScoredDraft(draftInput, provider, fallback, {
          minScore,
          maxAttempts,
          // Average the judge's noise: the product path asks for two
          // independent judgments per draft (the CLI's default). The
          // judge's spread on one draft is ±2.5 points and the bar sits
          // inside that band.
          judgeSamples: opts.judgeSamples ?? 2,
          ...(opts.candidates !== undefined
            ? { candidates: opts.candidates }
            : {}),
          ...(seed !== undefined ? { seed, noRegenerate: true } : {}),
          judgeProvider,
          judgeFallback,
          // Improvement #3: FACT_* findings are fact-checked before the
          // surgical reviser touches them — it gets verified notes (or
          // softens the claim) instead of inventing sources. Reuses the
          // research provider pair and the same web-search backend the
          // drafting step uses; a failure degrades to no notes inside the
          // loop, never an abort.
          research: async (claims) => {
            const claim = claims[0] ?? "";
            // One record per fact-check call. It is the loop's most
            // expensive side call (measured 3.5–4 minutes each) and,
            // before 2026-11-25, the only one that left no trace: the
            // time between a judgment and the next attempt was a gap
            // nobody could attribute. The record is never allowed to
            // change the outcome — a failure to write it is dropped.
            const startedAt = Date.now();
            try {
              const out = await callResearch(
                { topic: claim, audience, language, duration },
                provider,
                {
                  web: opts.noWeb === true ? null : new MiniMaxWebSearch(),
                  webQuery: claim,
                },
                fallback,
              );
              await writeModelRun(projectRoot, {
                stage: "draft-research",
                provider: out.providerName,
                usage: out.usage,
                claim,
                durationMs: Date.now() - startedAt,
                telemetry: out.telemetry,
              }).catch(() => {});
              return out.output.claims.map((c) => ({
                claim: c.claim,
                verdict:
                  c.status === "fact"
                    ? ("supported" as const)
                    : ("unclear" as const),
                notes: c.note ?? "",
              }));
            } catch (err) {
              await writeModelRun(projectRoot, {
                stage: "draft-research",
                provider:
                  err instanceof ResearchError
                    ? err.providerName
                    : provider.name,
                claim,
                durationMs: Date.now() - startedAt,
                usage: { input: 0, output: 0 },
                error: (err as Error).message,
              }).catch(() => {});
              throw err;
            }
          },
          onAttempt: async (a, total) => {
            // One run record per model call: the generation and the
            // judge are separate calls with separate providers, separate
            // token bills and separate durations. The seed attempt made
            // no generation call — it is an article that already
            // existed — so only its judge call is recorded.
            if (a.mode !== "seed") {
              await writeModelRun(projectRoot, {
                stage: "draft",
                provider: a.providerName,
                usage: a.usage,
                ...(a.telemetry !== undefined
                  ? { telemetry: a.telemetry }
                  : {}),
              });
            }
            const judge = a.score?.judge;
            if (judge !== undefined) {
              await writeModelRun(projectRoot, {
                stage: "draft-judge",
                provider: judge.providerName,
                usage: judge.usage,
                ...(judge.telemetry !== undefined
                  ? { telemetry: judge.telemetry }
                  : {}),
              });
            }
            if (a.score) {
              const s = a.score;
              const mode =
                a.mode === "revise"
                  ? " [revise]"
                  : a.mode === "regenerate"
                    ? " [regenerate]"
                    : a.mode === "seed"
                      ? " [seed]"
                      : "";
              const verdict = a.passing
                ? "✓ above bar"
                : a.attempt < total
                  ? `→ below ${minScore}, improving`
                  : `→ still below ${minScore} after ${total} attempts`;
              const blockers = s.raw.risk_flags.filter(
                (r) => r.severity === "Critical",
              );
              const blockerNote =
                blockers.length > 0
                  ? ` [blocker: ${blockers.map((r) => r.code).join(", ")}]`
                  : "";
              console.log(
                `  review ${a.attempt}/${total}${mode}: overall=${s.computed.overall_score} grade=${s.computed.grade} coverage=${s.computed.coverage}% → ${s.total}/100${blockerNote}  ${verdict}`,
              );
              const attemptForecast = forecastLine(
                articleMarkdownDurationSec(a.markdown) ?? duration,
              );
              if (attemptForecast !== null) {
                console.log(`    ${attemptForecast}`);
              }
            } else {
              console.error(
                `  ! article judge failed (attempt ${a.attempt}): ${(a.scoreError ?? "").slice(0, 140)}`,
              );
              console.error("  (keeping this draft unreviewed)");
            }
          },
        });
      },
    );
    markdown = result.markdown;
    usage = result.usage;
    servedBy = result.providerName;
    judgeModelName = result.judgeProviderName;
    judgeSpend = result.judgeUsage;
    if (result.regenerated && result.score) {
      console.log(
        `  kept attempt ${result.attempts.findIndex((a) => a.markdown === result.markdown) + 1} — best of ${result.attempts.length}`,
      );
    }
    if (!result.passing && result.score) {
      console.error(
        `  ! best draft scored ${result.score.total}/100 grade ${result.score.computed.grade} (bar: ${minScore}) — edit article.md or raise --max-attempts / lower --min-score`,
      );
    }
    const reviewPath = path.join(projectRoot, "article-review.yaml");
    await writeFile(
      reviewPath,
      renderArticleReviewYaml(result, {
        project: path.basename(projectRoot),
        threshold: minScore,
        language,
      }),
      "utf8",
    );
    console.log(`✓ article review → ${reviewPath}`);

    // In the seed mode the loop's markdown is a RE-RENDER of the
    // structured article (the renderer owns the shape, the file owns the
    // content). Re-rendering would drop the project's frontmatter keys
    // and the scene keys the drafter never emits — so the revision is
    // applied to the ORIGINAL text instead, and only the passages that
    // changed are written.
    if (seed !== undefined) {
      const winner = result.attempts.find(
        (a) => a.markdown === result.markdown,
      );
      if (
        winner?.raw !== undefined &&
        (winner.mode === "seed" || winner.mode === "revise")
      ) {
        const patched = applyRevisionToMarkdown(
          seed.markdown,
          seed.raw,
          winner.raw,
        );
        markdown = patched.markdown;
        console.log(
          `  applied the review to the article — ${patched.changed.length} passage(s) changed`,
        );
      }
    }
  }

  const articlePath = path.join(projectRoot, "article.md");
  await mkdir(path.dirname(articlePath), { recursive: true });
  // Every flow leaves a state.yaml (2026-12-08): the draft creates the
  // project itself, so it used to be the ONE flow that produced a tree
  // the state machine had never seen — `video status` fell back to the
  // derived view and `video final` failed in silence. The state is the
  // project's own; writing it here makes the two paths agree.
  if (!existsSync(path.join(projectRoot, "state.yaml"))) {
    await writeProjectState(projectRoot, initState(path.basename(projectRoot)));
  }
  // v0.10: read the outgoing article first so durable config a human set by
  // hand (notably `setting:`) survives this re-draft.
  let previousArticle: string | null = null;
  try {
    previousArticle = await readFile(articlePath, "utf8");
  } catch {
    previousArticle = null; // first draft for this project
  }
  markdown = preserveFrontmatterKeys(markdown, previousArticle);
  // v0.6: `--image-style` is written INTO article.md frontmatter — the
  // human-editable single source `video make` reads. (Unlike --style,
  // which only affects this run's storyboard write.)
  const imageStyle = resolveImageStyle(opts.imageStyle);
  let stamped = opts.imageStyle
    ? stampFrontmatterKey(markdown, "image_style", imageStyle)
    : markdown;
  // The visual mode is durable project config, like image_style: it
  // decides whether the drafter may name components at all.
  if (opts.visualMode !== undefined) {
    stamped = stampFrontmatterKey(
      stamped,
      "visual_mode",
      resolveVisualMode(opts.visualMode),
    );
  }
  // Same contract as image_style: the provider choice is durable project
  // config, so it belongs in article.md where `video make` reads it — not
  // in a one-shot draft flag.
  if (opts.imageProvider !== undefined) {
    stamped = stampFrontmatterKey(
      stamped,
      "image_provider",
      opts.imageProvider,
    );
  }
  // CS-01: same contract. channel_profile outlives image_style by design —
  // it is the cross-film channel grammar, so changing the art style must
  // not clear it.
  if (opts.channelProfile !== undefined) {
    stamped = stampFrontmatterKey(
      stamped,
      "channel_profile",
      opts.channelProfile,
    );
  }
  // The title card's treatment is durable per-film config, like the art
  // style: it is read by `video make` from the article, not by the
  // drafter.
  if (opts.titleStyle !== undefined) {
    stamped = stampFrontmatterKey(stamped, "title_style", opts.titleStyle);
  }
  // 2026-11-20: the frame-dims source is durable per-film config — the
  // storyboard compiler derives width/height from it, so it must be in
  // article.md where this run's storyboard derivation reads it.
  if (opts.format !== undefined) {
    stamped = stampFrontmatterKey(stamped, "format", opts.format);
  }
  // Same contract as image_provider: the narration backend is durable
  // project config (tts_provider + voice), and --tts / the video-ask
  // answer is the explicit value that always wins.
  //
  // The backend and the voice are resolved together (see
  // resolveNarrationConfig): a voice id only means something to the
  // backend that owns it, and the default is MiniMax speech-2.8-hd
  // unless a carried key, an explicit flag, or a hand-pinned Edge voice
  // says otherwise.
  // In the seed mode the project owns its narration config: the voice
  // and the backend are the human's choices (pinned in the article's
  // frontmatter), not the drafter's to re-derive. Re-stamping them
  // would swap a pinned Edge voice for the language default.
  const narration =
    opts.fromReview !== undefined
      ? {
          provider:
            frontmatterValue(stamped, "tts_provider") ??
            mediaRouting("draft_narration"),
          voice: frontmatterValue(stamped, "voice") ?? "",
        }
      : resolveNarrationConfig({
          ttsChoice: opts.tts,
          language,
          carriedProvider: frontmatterValue(stamped, "tts_provider"),
          draftVoice: frontmatterValue(stamped, "voice"),
        });
  if (opts.fromReview === undefined) {
    stamped = stampFrontmatterKey(stamped, "tts_provider", narration.provider);
    if (narration.voice !== "") {
      stamped = stampFrontmatterKey(stamped, "voice", narration.voice);
    }
  }
  await writeFile(articlePath, stamped, "utf8");

  let parsedArticle: ParsedArticle | null = null;
  try {
    // Parse the STAMPED article — the durable-config stamps (format,
    // image_style, visual_mode…) must reach this run's storyboard
    // derivation, or a `--format vertical` draft writes a 1920×1080
    // storyboard.yaml that approve/preview/shorts read until the next make.
    const { article, recoveredCount } = parseArticleWithRecovery(stamped);
    parsedArticle = article;
    if (recoveredCount > 0) {
      console.error(
        `  ! draft shipped ${recoveredCount} empty scene narrations — recovered from section bodies.`,
      );
      console.error(
        `  (edit the narrations in article.md, or re-run with --from to revise)`,
      );
    }
    const storyboardPath = path.join(
      projectRoot,
      "storyboard",
      "storyboard.yaml",
    );
    // v0.4 (T1 + T8): stamp CLI-supplied knobs onto the parsed article
    // before handing it to the storyboard mapper. We only mutate the
    // in-memory copy; the article.md on disk stays as the LLM wrote it
    // so the human-edit invariant (`article.md` is the canonical source)
    // is preserved.
    if (opts.style !== undefined || opts.noCaptions === true) {
      article.frontmatter = {
        ...article.frontmatter,
        ...(opts.style !== undefined ? { theme: opts.style } : {}),
        ...(opts.noCaptions === true ? { no_captions: true } : {}),
      };
    }
    await writeFile(storyboardPath, articleToStoryboardYaml(article), "utf8");
  } catch (err) {
    console.error(
      `  ! could not refresh storyboard.yaml from article.md: ${(err as Error).message}`,
    );
    console.error(
      "  (article.md was written; render will still use the existing storyboard.yaml)",
    );
  }

  console.log(`✓ drafted ${articlePath}`);
  console.log(`  model=${servedBy}  tokens=${usage.input}+${usage.output}`);
  if (judgeModelName !== null && judgeSpend !== null) {
    console.log(
      `  judge=${judgeModelName}  judge_tokens=${judgeSpend.input}+${judgeSpend.output}`,
    );
  }

  let audioPlanHint: string;
  if (parsedArticle === null) {
    audioPlanHint = `edit article.md and set audio options in audio-config.yaml`;
  } else {
    const step = await writeAudioConfigIfAbsent(
      projectRoot,
      parsedArticle,
      provider,
      fallback,
      {
        skip: opts.noAudioPlan === true,
        ...(opts.bgm !== undefined ? { bgm: opts.bgm } : {}),
        ...(narration.voice !== "" ? { voice: narration.voice } : {}),
      },
    );
    if (step.status === "written") {
      const sfxCount = Object.keys(step.config.sfx ?? {}).length;
      console.log(`✓ drafted ${path.join(projectRoot, "audio-config.yaml")}`);
      console.log(
        `  voice=${step.config.voice ?? "(default)"}  bgm=${step.config.bgm ?? "(none)"}  sfx=${sfxCount}  tokens=${step.tokens.input}+${step.tokens.output}`,
      );
      audioPlanHint = `edit article.md / audio-config.yaml, then \`video make ${topic}\``;
    } else if (step.status === "skipped" && step.reason === "exists") {
      console.log(
        `  audio-config.yaml exists — kept (hand edits win); edit audio-config.yaml to change the plan`,
      );
      // v0.7 (--bgm): the answer cannot be applied to a kept config —
      // say so instead of silently dropping it (spec §6, verbatim).
      if (opts.bgm !== undefined) {
        console.error(
          `bgm answer not applied — audio-config.yaml kept; edit audio-config.yaml to change the BGM`,
        );
      }
      audioPlanHint = `edit article.md / audio-config.yaml, then \`video make ${topic}\``;
    } else if (step.status === "skipped") {
      audioPlanHint = `edit article.md and set audio options in audio-config.yaml`;
    } else {
      console.error(`  ! audio-plan step failed: ${step.error.slice(0, 120)}`);
      console.error(
        `  (article.md was written; set audio options in audio-config.yaml)`,
      );
      audioPlanHint = `edit article.md and set audio options in audio-config.yaml`;
    }
  }
  const finalDuration =
    (parsedArticle !== null
      ? parsedArticle.scenes.reduce(
          (sum, scene) => sum + (scene.duration ?? 0),
          0,
        )
      : 0) || duration;
  const finalForecast = forecastLine(
    Number.isFinite(finalDuration) && finalDuration > 0 ? finalDuration : null,
  );
  if (finalForecast !== null) {
    console.log(`  ${finalForecast}`);
  }
  console.log(`  next: ${audioPlanHint}`);
  return 0;
}

/** Commander's parse result for the `draft` options — the opts object
 *  handed to the action. Note commander never produces a `noAsk` key:
 *  `--no-ask` arrives folded into `ask: false`. */
export interface DraftCliOpts {
  cwd?: string;
  model?: "auto" | "minimax" | "glm" | "openai" | "gemini";
  judgeModel?: "minimax" | "glm";
  web?: boolean;
  lang?: "zh-CN" | "en-US";
  duration?: number;
  audience?: string;
  /** Improvement #4: editing-depth / tone knobs (2026-11). */
  editingDepth?: "light" | "medium" | "deep";
  tone?: "professional" | "conversational" | "academic" | "narrative";
  bgm?: string;
  from?: string;
  file?: string;
  /** Revise an existing project from its `video review` report. */
  fromReview?: string;
  /** Pick a backlog idea by id and draft it (design:
   *  docs/plans/2026-11-18-backlog-feature-design.md §Pick 流程).
   *  The entry's topic names the project; its long `content` reaches the
   *  drafter as ideaSeed context. Mutually exclusive with a topic
   *  argument, --from and --from-review. */
  fromBacklog?: string;
  /** Overrule the backlog pick guards (draft a `proposed` entry without
   *  approving it first — implicit approve on the way through). */
  force?: boolean;
  audioPlan?: boolean;
  imageStyle?: string;
  visualMode?: string;
  imageProvider?: string;
  channelProfile?: string;
  titleStyle?: string;
  format?: "landscape" | "vertical";
  tts?: string;
  style?: string;
  captions?: boolean;
  review?: boolean;
  minScore?: number;
  maxAttempts?: number;
  judgeSamples?: number;
  /** Parallel best-of-N candidates per review round. */
  candidates?: number;
  ask?: boolean;
}

/** Map the commander parse result onto runDraft's DraftOptions (topic
 *  comes separately from the positional argument). Pure so the
 *  `--ask`/`--no-ask` folding is testable at parse level — before, the
 *  real CLI was the only place this mapping ran (spec §4 precedence,
 *  §8 rule 6). */
export function draftCliOptsToDraftOptions(
  opts: DraftCliOpts,
): Omit<DraftOptions, "topic"> {
  return {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.judgeModel !== undefined ? { judgeModel: opts.judgeModel } : {}),
    noWeb: opts.web === false,
    ...(opts.lang !== undefined ? { lang: opts.lang } : {}),
    ...(opts.duration !== undefined ? { duration: opts.duration } : {}),
    ...(opts.audience !== undefined ? { audience: opts.audience } : {}),
    ...(opts.editingDepth !== undefined
      ? { editingDepth: opts.editingDepth }
      : {}),
    ...(opts.tone !== undefined ? { tone: opts.tone } : {}),
    ...(opts.bgm !== undefined ? { bgm: opts.bgm } : {}),
    ...(opts.from !== undefined ? { from: opts.from } : {}),
    ...(opts.file !== undefined ? { ideaFile: opts.file } : {}),
    ...(opts.fromReview !== undefined ? { fromReview: opts.fromReview } : {}),
    noAudioPlan: opts.audioPlan === false,
    ...(opts.imageStyle !== undefined ? { imageStyle: opts.imageStyle } : {}),
    ...(opts.visualMode !== undefined
      ? { visualMode: resolveVisualMode(opts.visualMode) }
      : {}),
    ...(opts.imageProvider !== undefined
      ? { imageProvider: opts.imageProvider }
      : {}),
    ...(opts.channelProfile !== undefined
      ? { channelProfile: opts.channelProfile }
      : {}),
    ...(opts.titleStyle !== undefined ? { titleStyle: opts.titleStyle } : {}),
    ...(opts.format !== undefined ? { format: opts.format } : {}),
    ...(opts.tts !== undefined ? { tts: opts.tts } : {}),
    ...(opts.style !== undefined ? { style: opts.style } : {}),
    noCaptions: opts.captions === false,
    noReview: opts.review === false,
    ...(opts.minScore !== undefined ? { minScore: opts.minScore } : {}),
    ...(opts.maxAttempts !== undefined
      ? { maxAttempts: opts.maxAttempts }
      : {}),
    ...(opts.judgeSamples !== undefined
      ? { judgeSamples: opts.judgeSamples }
      : {}),
    // `--candidates` was registered but never mapped — the flag was
    // silently dropped and every long film ran the auto default (2
    // parallel candidates = 2× the generation spend).
    ...(opts.candidates !== undefined ? { candidates: opts.candidates } : {}),
    // commander folds `--ask`/`--no-ask` into a single `ask` boolean
    // (never a `noAsk` key): `false` means the user passed `--no-ask`
    // and must reach the gate as `noAsk` (spec §4 precedence — no-ask
    // beats --ask and VIDEO_ASK).
    ...(opts.ask === true ? { ask: true } : {}),
    ...(opts.ask === false ? { noAsk: true } : {}),
  };
}

export function registerDraft(program: Command): void {
  program
    .command("draft")
    .argument(
      "[topic]",
      "topic — used as project slug (slugify the topic for the directory name). Omit it with --from-review: the project names itself",
    )
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--model <provider>",
      "generator: auto (default — OpenAI first for fresh drafts when available, then the configured pool pick) | openai | gemini | glm | minimax",
    )
    .option(
      "--judge-model <provider>",
      "judge provider: minimax|glm (default: minimax when its key is set, else the review role flipped off the generator)",
    )
    .option("--no-web", "disable MiniMax web search (use LLM knowledge only)")
    .option("--lang <lang>", "language: zh-CN|en-US (default zh-CN)")
    .option(
      "--tts <choice>",
      "narration backend stamped into article.md (default in llm.yaml routing.draft_narration): minimax-system | gemini | cloudflare-minimax | voicebox:<profile> | f5tts | edge (voice-ask knob; offered automatically when the local voicebox server is up)",
    )
    .option(
      "--duration <seconds>",
      "total duration target in seconds (default: 360)",
      (v) => parseInt(v, 10),
    )
    .option("--audience <text>", "target audience (default: developers)")
    .option(
      "--editing-depth <depth>",
      "how hard the drafter may edit: light|medium|deep (default: deep — the base prompt's editing rules; light = minimal-touch polishing)",
      (v: string) => {
        const allowed = ["light", "medium", "deep"];
        if (!allowed.includes(v)) {
          throw new Error(
            `--editing-depth must be ${allowed.join("|")}, got: ${v}`,
          );
        }
        return v as "light" | "medium" | "deep";
      },
    )
    .option(
      "--tone <tone>",
      "voice register: professional|conversational|academic|narrative (default: chosen from the topic and audience)",
      (v: string) => {
        const allowed = [
          "professional",
          "conversational",
          "academic",
          "narrative",
        ];
        if (!allowed.includes(v)) {
          throw new Error(`--tone must be ${allowed.join("|")}, got: ${v}`);
        }
        return v as
          "professional" | "conversational" | "academic" | "narrative";
      },
    )
    .option(
      "--visual-mode <mode>",
      "image = every scene becomes a generated illustration (no component keywords); components = the default mixed register",
    )
    .option(
      "--bgm <tag>",
      "BGM track tag from the library in assets/bgm/ (e.g. upbeat-your-love, light-gravity, classical-gymnopedie-no-3), or none for silence. Default: the audio planner picks from the catalogue. See assets/bgm/README.md",
    )
    .option(
      "--from <file>",
      "path to a file containing pre-existing content to revise",
    )
    .option(
      "--file <path>",
      "path to a text/markdown file holding your raw idea — polished into the article, opinions preserved",
    )
    .option(
      "--from-review <project>",
      "revise an existing project from its `video review` report: the article on disk is the seed, the review's findings are applied surgically, and the quality loop continues from there",
    )
    .option(
      "--from-backlog <id>",
      "pick a backlog idea by id and draft it: the entry's topic names the project, its `content` becomes drafting context, and success stamps the idea drafted with the project backlink (status lifecycle lives in backlog.yaml)",
    )
    .option(
      "--force",
      "with --from-backlog: draft a `proposed` (unapproved harvest) entry — an implicit approve on the way through",
    )
    .option(
      "--no-audio-plan",
      "skip the merged audio-plan step (write article.md only)",
    )
    .option(
      "--image-style <style>",
      "scene-image style preset (default: flat-vector). List presets with video prompts show image-styles.yaml",
    )
    .option(
      "--image-provider <provider>",
      "scene-image provider stamped into article.md: minimax | hybrid (base + key per scene) | mock | none (default in llm.yaml routing.scene_image)",
      (v) => {
        const allowed = ["minimax", "hybrid", "mock", "none"];
        if (!allowed.includes(v)) {
          throw new Error(
            `--image-provider must be ${allowed.join("|")}, got: ${v}`,
          );
        }
        return v;
      },
    )
    .option(
      "--channel-profile <name>",
      "v0.11: cross-video channel grammar profile stamped into article.md frontmatter and carried to the render plan (currently: chinese-storybook). Distinct from --image-style, which is the per-film art style.",
    )
    .option(
      "--format <format>",
      "video format the frame dims derive from: landscape (default, 1920x1080) | vertical (1080x1920, Shorts/抖音) — stamped into article.md frontmatter",
      (v) => {
        const allowed = ["landscape", "vertical"];
        if (!allowed.includes(v)) {
          throw new Error(`--format must be ${allowed.join("|")}, got: ${v}`);
        }
        return v as "landscape" | "vertical";
      },
    )
    .option(
      "--title-style <style>",
      `the opening title card's artistic treatment, stamped into article.md frontmatter: ${TITLE_STYLES.join(" | ")} (kai = horizontal brush face, brush = vertical column)`,
      (v) => {
        if (!TITLE_STYLES.includes(v as (typeof TITLE_STYLES)[number])) {
          throw new Error(
            `--title-style must be ${TITLE_STYLES.join("|")}, got: ${v}`,
          );
        }
        return v;
      },
    )
    .option(
      "--style <theme>",
      `v0.4: visual theme written into storyboard.style.theme (default: ${DEFAULT_THEME_NAME})`,
    )
    .option(
      "--no-captions",
      "v0.4: skip the caption overlay (no captions: block in the generated storyboard)",
    )
    .option(
      "--no-review",
      "skip the article quality gate (default: an LLM judge scores 8 dimensions × 24 indicators on a 0-100 weighted scale; drafts below the bar or with Critical risk flags are regenerated with the judge's feedback)",
    )
    .option(
      "--min-score <n>",
      "article quality bar on the 0-100 weighted score (default: 90 = grade A; Critical risk flags fail regardless of score)",
      (v) => parseInt(v, 10),
    )
    .option(
      "--max-attempts <n>",
      "total draft attempts in the quality loop (default: 8; the top-scoring candidate is kept regardless of passing)",
      (v) => parseInt(v, 10),
    )
    .option(
      "--judge-samples <n>",
      "independent judgments averaged per draft (default: 2; 1 = single judgment. The judge's noise on one draft is ±2.5 points, and the bar sits inside that band)",
      (v) => parseInt(v, 10),
    )
    .option(
      "--candidates <n>",
      "parallel best-of-N candidates per review round (default: 1 = serial; N>1 multiplies draft+judge token spend and caps wall time at one round)",
      (v) => parseInt(v, 10),
    )
    .option(
      "--ask",
      "v0.7: emit clarifying questions instead of silent defaults (auto-fires when an agent harness is detected)",
    )
    .option(
      "--no-ask",
      "v0.7: never ask questions — accept defaults even under an agent harness",
    )
    .action(async (topic: string | undefined, opts: DraftCliOpts) => {
      if (opts.fromBacklog !== undefined) {
        if (
          topic !== undefined ||
          opts.from !== undefined ||
          opts.fromReview !== undefined
        ) {
          console.error(
            "--from-backlog is mutually exclusive with a topic argument, --from and --from-review",
          );
          process.exitCode = 1;
          return;
        }
        // Static import is not possible here: backlog-draft wraps
        // runDraft from THIS module, so importing it back would close a
        // draft-command → backlog-draft → draft-command cycle.
        const { runDraftFromBacklog } = await import("./backlog-draft.js");
        const draftOpts = draftCliOptsToDraftOptions(opts);
        process.exitCode = await runDraftFromBacklog({
          id: opts.fromBacklog,
          ...(opts.force === true ? { force: true } : {}),
          ...(draftOpts.cwd !== undefined ? { cwd: draftOpts.cwd } : {}),
          draft: draftOpts,
        });
        return;
      }
      process.exitCode = await runDraft({
        ...(topic !== undefined ? { topic } : {}),
        ...draftCliOptsToDraftOptions(opts),
      });
    });
}
