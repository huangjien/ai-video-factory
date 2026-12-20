import type { ImageProviderName } from "./index.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { parseArticleWithRecovery } from "@video/draft";
import {
  readSceneCacheMeta,
  sceneCacheFile,
  sceneCacheIsFresh,
  sceneRenderTerms,
  scenesDirFor,
} from "@video/video-renderer";
import {
  readImageCacheSidecar,
  storyboardSceneComponents,
  visualsGateState,
} from "./visual-cache.js";
import {
  effectiveTtsVoice,
  judgeTtsSceneCache,
  ttsCacheProviderName,
  ttsScenesFromArticle,
} from "./tts-cache.js";
import { resolveImageProvider } from "./index.js";
import {
  mixTailCacheSpec,
  tailCacheHit,
  tailCacheKey,
} from "./render-cache.js";
import { planImageScenes } from "./image-plan.js";

/**
 * Read-only impact report for `video make --dry-run` (v0.8 plan G2).
 *
 * Computes — without constructing a provider or writing a byte — exactly
 * what a make would spend: which scene images regenerate (G1 cache keys),
 * which narration WAVs re-synthesize (TTS cache keys), which scene MP4s
 * re-render (scene-cache sidecars), whether the visuals approval gate
 * (G4) would block, and whether article content drifted past the
 * id-keyed storyboard sync.
 *
 * All file reads are guarded: a missing artifact reports as "will
 * generate/render", never throws.
 */

export interface ImpactOptions {
  voiceCast?: "auto" | "on" | "off";
  imageProvider?: ImageProviderName;
  fake?: boolean;
}

export interface MakeImpact {
  storySegments?: number;
  /** 1-based scene numbers whose image will (re)generate. */
  imageGenerate: number[];
  imageRegenerate: number[]; // existing jpg, stale key
  imageAdopt: number[]; // legacy jpg, no sidecar → kept
  imageCached: number[];
  /** Which image model serves which scene — the hybrid route splits the
   *  film, and the table says so before the spend. */
  imageProviders: { provider: string; scenes: number[] }[];
  /** Scene ids whose narration WAV will (re)synthesize. */
  ttsSynthesize: string[];
  ttsResynth: string[];
  ttsCached: string[];
  /** Key matches but the sidecar predates the byte-size trust check —
   *  execution re-synthesizes these once; the table cannot promise. */
  ttsUndetermined: string[];
  /** Tail-cache verdict for the mix step: true = inputs changed, the
   *  next build re-mixes. Judged by the same spec the step consumes. */
  mixRemix: boolean;
  /** Scene ids the renderer will re-render (fragment hash vs sidecar). */
  scenesRender: string[];
  scenesCached: string[];
  /** G4 gate: absent ⇒ gate off; otherwise its state + stale scenes. */
  visualsGate:
    | { required: false }
    | {
        required: true;
        state: "ok" | "missing-checkpoint" | "stale";
        staleScenes: number[];
      };
  /** Article narration that no longer matches the on-disk storyboard
   *  (id-keyed sync keeps the old text — surfaced, not silently fixed). */
  storyboardDrift: string[];
  warnings: string[];
}

function readTextSafe(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

export async function computeMakeImpact(
  projectRoot: string,
  opts: ImpactOptions = {},
): Promise<MakeImpact> {
  const warnings: string[] = [];
  const articlePath = path.join(projectRoot, "article.md");
  const articleMd = readTextSafe(articlePath);
  if (articleMd === null) {
    throw new Error(`impact: article.md not found at ${articlePath}`);
  }
  const article = parseArticleWithRecovery(articleMd).article;

  // ── Images (G1 keys) ─────────────────────────────────────────────────
  const imageGenerate: number[] = [];
  const imageRegenerate: number[] = [];
  const imageAdopt: number[] = [];
  const imageCached: number[] = [];
  const provider = resolveImageProvider(
    opts.fake,
    opts.imageProvider,
    article.frontmatter.image_provider,
  );
  // The ONE image plan (PR 05): key assembly, sidecar comparison and the
  // legacy-adoption guard live in one place — the dry-run table, the
  // visuals gate and the generation step read the same verdicts.
  const imagePlan = planImageScenes({ projectRoot, article, provider });
  const providerScenes = new Map<string, number[]>();
  for (const entry of imagePlan) {
    const list = providerScenes.get(entry.provider) ?? [];
    list.push(entry.sceneNumber);
    providerScenes.set(entry.provider, list);
  }
  const imageProviders = [...providerScenes.entries()].map(
    ([name, scenes]) => ({ provider: name, scenes }),
  );
  for (const entry of imagePlan) {
    if (entry.verdict === "generate") imageGenerate.push(entry.sceneNumber);
    else if (entry.verdict === "regenerate")
      imageRegenerate.push(entry.sceneNumber);
    else if (entry.verdict === "adopt") imageAdopt.push(entry.sceneNumber);
    else imageCached.push(entry.sceneNumber);
  }
  // The scenes whose picture bytes will CHANGE (created or replaced).
  const pictureChangeNumbers = new Set<number>([
    ...imageGenerate,
    ...imageRegenerate,
  ]);

  // ── TTS (content-keyed cache sidecars) ───────────────────────────────
  const ttsSynthesize: string[] = [];
  const ttsResynth: string[] = [];
  const ttsCached: string[] = [];
  const ttsUndetermined: string[] = [];
  const audioDir = path.join(projectRoot, "assets", "audio");
  const audioCfgText = readTextSafe(
    path.join(projectRoot, "audio-config.yaml"),
  );
  let pauseSec: number | undefined;
  let pronunciations: string[] | undefined;
  let substitutions: string[] | undefined;
  if (audioCfgText !== null) {
    try {
      const cfg = parseYaml(audioCfgText) as {
        pause_between_sentences_sec?: number;
        pronunciations?: string[];
        tts_text_substitutions?: string[];
      };
      pauseSec = cfg.pause_between_sentences_sec;
      pronunciations = Array.isArray(cfg.pronunciations)
        ? cfg.pronunciations.filter(
            (line): line is string =>
              typeof line === "string" && line.includes(" -> "),
          )
        : undefined;
      substitutions = Array.isArray(cfg.tts_text_substitutions)
        ? cfg.tts_text_substitutions.filter(
            (line): line is string =>
              typeof line === "string" && line.includes(" -> "),
          )
        : undefined;
    } catch {
      warnings.push("audio-config.yaml unreadable — TTS impact approximate");
    }
  }
  // Voice resolution mirrors runTts: frontmatter wins, else the language
  // default for the resolved backend. Under --fake the run synthesizes in
  // the fake namespace, so the table judges under the same name.
  const effectiveVoice = effectiveTtsVoice(
    article.frontmatter.voice,
    article.frontmatter.language,
    opts.fake === true ? "fake" : article.frontmatter.tts_provider,
  );
  // --fake runs synthesize under the "fake" provider namespace — the
  // table must key its judgment there too, or it reports re-synthesis
  // for scenes the run cached (the old divergence PR 04 removed).
  const effectiveTtsProvider =
    opts.fake === true
      ? "fake"
      : ttsCacheProviderName(article.frontmatter.tts_provider);
  // The ONE cache judgment (PR 04) — same key derivation, sidecar
  // comparison and byte-size trust the synthesis run uses. The table
  // feeds its best static resolution of provider/voice; when the runtime
  // degradation chain picks a different backend, the keys differ and the
  // table over-reports re-synthesis (documented, safe direction).
  // The verdict per scene, in the ARTICLE's order — the render plan needs
  // it: a scene whose narration will be re-synthesized gets new audio
  // bytes, so its cached frame no longer matches the film (PR 06).
  const ttsVerdictByIndex: string[] = [];
  let storySegments = 0;
  for (const scene of ttsScenesFromArticle(article, opts.voiceCast !== "off")) {
    const judgment = judgeTtsSceneCache({
      scene,
      voice: effectiveVoice,
      providerName: effectiveTtsProvider,
      language: article.frontmatter.language,
      pauseSec,
      voiceboxSpeed:
        typeof article.frontmatter.tts_speed === "number"
          ? article.frontmatter.tts_speed
          : undefined,
      voiceboxSentencePauseSec:
        typeof article.frontmatter.tts_sentence_pause_sec === "number"
          ? article.frontmatter.tts_sentence_pause_sec
          : undefined,
      ...(pronunciations !== undefined && pronunciations.length > 0
        ? { pronunciations }
        : {}),
      ...(substitutions !== undefined && substitutions.length > 0
        ? { substitutions }
        : {}),
      audioDir,
    });
    ttsVerdictByIndex.push(judgment.verdict);
    if (judgment.verdict !== "cached")
      storySegments += scene.lines?.length ?? 0;
    if (judgment.verdict === "cached") ttsCached.push(judgment.sceneId);
    else if (judgment.verdict === "synthesize")
      ttsSynthesize.push(judgment.sceneId);
    else if (judgment.verdict === "resynth") ttsResynth.push(judgment.sceneId);
    else ttsUndetermined.push(judgment.sceneId);
  }

  // ── Scene renders (fragment hash vs renderer cache sidecar) ─────────
  const scenesRender: string[] = [];
  const scenesCached: string[] = [];
  const storyboardText = readTextSafe(
    path.join(projectRoot, "storyboard", "storyboard.yaml"),
  );
  if (storyboardText === null) {
    scenesRender.push("(no storyboard — will derive from article.md)");
  } else {
    // Sidecars are named from the STORYBOARD's own scene ids and order
    // (renderer: `<index>-<slug>.mp4.json`, e.g. 00-scene-01.mp4.json) —
    // article ids may be unpadded (scene_1) and would never match.
    const sb = storyboardSceneComponents(projectRoot);
    // P1 parity: the renderer's freshness includes the scene image's
    // content digest; the dry-run applies the same term (shared helper)
    // so a regenerated jpg is reported as "will render", never "cached".
    const imageSrcs = new Map<string, string>();
    const overlaySrcs = new Map<string, string>();
    const components = new Map<string, string>();
    try {
      const sbDoc = parseYaml(storyboardText) as {
        scenes?: Array<{
          id?: string;
          visual?: {
            component?: string;
            props?: { src?: unknown; textOverlaySrc?: unknown };
          };
        }>;
      };
      for (const s of sbDoc.scenes ?? []) {
        const src = s.visual?.props?.src;
        if (s.id && typeof s.visual?.component === "string") {
          components.set(s.id, s.visual.component);
        }
        if (
          s.id &&
          s.visual?.component === "ImageBackground" &&
          typeof src === "string"
        ) {
          imageSrcs.set(s.id, src);
        }
        const overlay = (
          s.visual?.props as { textOverlaySrc?: unknown } | undefined
        )?.textOverlaySrc;
        if (s.id && typeof overlay === "string") {
          overlaySrcs.set(s.id, overlay);
        }
      }
    } catch {
      /* unparseable storyboard → image term unresolved → scenes render */
    }
    article.scenes.forEach((scene, i) => {
      const sbId = sb.ids[i];
      if (sbId === undefined) {
        scenesRender.push(scene.id);
        return;
      }
      const sidecar = readSceneCacheMeta(
        sceneCacheFile(scenesDirFor(projectRoot, false), i, sbId),
      );
      // PR 06: the terms come from the ONE builder the renderer uses
      // (sceneRenderTerms). The dry-run's inputs are the offline SUBSET:
      // fragment hash, renderer revision, image/overlay/clip content
      // digests. The compiled-plan terms (projectHash, captions, audio)
      // are omitted, so the table can only under-predict work — but
      // every term it DOES pass runs through the same sceneCacheIsFresh,
      // and the clip path comes from sceneClipPath's convention instead
      // of a regex guess.
      const overlaySrc = overlaySrcs.get(sbId) ?? null;
      const src = imageSrcs.get(sbId) ?? null;
      const component = components.get(sbId);
      const terms = sceneRenderTerms({
        projectRoot,
        storyboardText,
        sceneIndex: i,
        sceneId: sbId,
        imageSrc: src,
        overlaySrc,
        ...(component === undefined ? {} : { component }),
      });
      const fresh =
        src !== null && terms.imageHash == null
          ? false // image declared but unreadable — never report "cached"
          : sceneCacheIsFresh(sidecar, terms);
      // PR 06: the table must not UNDER-predict. Two inputs change the
      // pixels WITHOUT touching the sidecar's terms: a narration that
      // will be re-synthesized (new audio bytes) and a picture that will
      // be regenerated (new image bytes). Both make the cached frame
      // wrong, so the scene will render.
      const narrationChanges =
        ttsVerdictByIndex[i] !== undefined &&
        ttsVerdictByIndex[i] !== "cached";
      const pictureChanges = pictureChangeNumbers.has(i + 1);
      if (fresh && !narrationChanges && !pictureChanges)
        scenesCached.push(scene.id);
      else scenesRender.push(scene.id);
    });
  }

  // ── Mix (tail cache — the same spec the mix step consumes) ──────────
  const mixSpec = mixTailCacheSpec(projectRoot);
  const mixKey = await tailCacheKey(await mixSpec.inputs());
  const mixCached = await tailCacheHit(
    mixSpec.anchor,
    mixSpec.requires,
    mixKey,
  );
  // PR 06: the mix reads the rendered preview and the narration audio.
  // When a scene re-renders or a narration re-synthesizes, the mix's
  // inputs change AFTER this table reads them — so the table must not
  // promise a cached mix the run will replace.
  const mixRemix =
    !mixCached ||
    scenesRender.length > 0 ||
    ttsVerdictByIndex.some((v) => v !== "cached");

  // ── Visuals gate (G4) — visualsGateState is the single source of truth
  // (the make-time gate reads the same function). The gate is judged
  // against the picture set the run WILL produce: an approved picture
  // that is about to be replaced makes the approval stale BEFORE the
  // spend, not after (PR 05).
  const requiresGate = article.frontmatter["require_visual_approval"] === true;
  let visualsGate: MakeImpact["visualsGate"] = { required: false };
  if (requiresGate) {
    const g = visualsGateState(projectRoot, {
      pending: imageRegenerate,
    });
    visualsGate = { required: true, ...g };
  }

  // ── Storyboard drift (id-keyed sync limitation, plan §9) ─────────────
  const storyboardDrift: string[] = [];
  if (storyboardText !== null) {
    try {
      const parsed = parseYaml(storyboardText) as {
        scenes?: { id?: string; narration?: { text?: string } }[];
      };
      // Storyboard ids are zero-padded (scene-01) while article ids may
      // not be (scene_1) — key both sides by the scene NUMBER.
      const byNum = new Map<number, string>();
      for (const s of parsed.scenes ?? []) {
        const m = s.id?.match(/scene[-_]?(\d+)/);
        if (m) byNum.set(parseInt(m[1]!, 10), s.narration?.text ?? "");
      }
      article.scenes.forEach((scene, i) => {
        const onDisk = byNum.get(i + 1);
        if (onDisk !== undefined && onDisk.trim() !== scene.narration.trim()) {
          storyboardDrift.push(scene.id);
        }
      });
    } catch {
      /* unreadable storyboard — drift check skipped */
    }
  }

  return {
    ...(article.frontmatter.story && opts.voiceCast !== "off"
      ? { storySegments }
      : {}),
    imageGenerate,
    imageRegenerate,
    imageAdopt,
    imageCached,
    imageProviders,
    ttsSynthesize,
    ttsResynth,
    ttsCached,
    ttsUndetermined,
    mixRemix,
    scenesRender,
    scenesCached,
    visualsGate,
    storyboardDrift,
    warnings,
  };
}

/** Human-readable rendering of an impact report (used by make --dry-run). */
export function formatImpact(impact: MakeImpact): string[] {
  const lines: string[] = [];
  const img =
    impact.imageGenerate.length === 0 &&
    impact.imageRegenerate.length === 0 &&
    impact.imageAdopt.length === 0
      ? `images: all ${impact.imageCached.length} cached`
      : `images: ${impact.imageGenerate.length} generate, ` +
        `${impact.imageRegenerate.length} regenerate (stale), ` +
        `${impact.imageAdopt.length} adopt (legacy), ` +
        `${impact.imageCached.length} cached`;
  lines.push(img);
  if (impact.imageRegenerate.length > 0)
    lines.push(
      `  regenerate: ${impact.imageRegenerate.map((n) => `scene_${n}`).join(", ")}`,
    );
  if (impact.imageGenerate.length > 0)
    lines.push(
      `  generate: ${impact.imageGenerate.map((n) => `scene_${n}`).join(", ")}`,
    );
  if (impact.imageProviders.length > 1) {
    lines.push(
      "  by provider: " +
        impact.imageProviders
          .map(
            (g) =>
              `${g.provider} → ${g.scenes.map((n) => `scene_${n}`).join(", ")}`,
          )
          .join("; "),
    );
  }
  const tts =
    impact.ttsSynthesize.length === 0 &&
    impact.ttsResynth.length === 0 &&
    impact.ttsUndetermined.length === 0
      ? `tts: all ${impact.ttsCached.length} cached`
      : `tts: ${impact.ttsSynthesize.length} synthesize, ` +
        `${impact.ttsResynth.length} re-synth, ` +
        `${impact.ttsCached.length} cached` +
        (impact.ttsUndetermined.length > 0
          ? `, ${impact.ttsUndetermined.length} undetermined`
          : "");
  lines.push(tts);
  if (impact.storySegments !== undefined)
    lines.push(
      "story: " +
        impact.storySegments +
        " uncached speech segments, no scene prompt expansion or casting adviser",
    );
  lines.push(impact.mixRemix ? "mix: will re-mix" : "mix: cached");
  if (impact.ttsResynth.length > 0)
    lines.push(`  re-synth: ${impact.ttsResynth.join(", ")}`);
  const scenes =
    impact.scenesRender.length === 0
      ? `render: all ${impact.scenesCached.length} scenes cached`
      : `render: ${impact.scenesRender.length} scene(s) will render, ` +
        `${impact.scenesCached.length} cached`;
  lines.push(scenes);
  if (impact.scenesRender.length > 0)
    lines.push(`  render: ${impact.scenesRender.join(", ")}`);
  if (impact.visualsGate.required) {
    const g = impact.visualsGate;
    lines.push(
      `visuals gate: ${g.state}` +
        (g.state === "stale"
          ? ` — stale scenes: ${g.staleScenes.map((n) => `scene_${n}`).join(", ")}`
          : g.state === "missing-checkpoint"
            ? " — run `video visuals <project>` then `video approve visuals <project>`"
            : ""),
    );
  }
  if (impact.storyboardDrift.length > 0) {
    lines.push(
      `storyboard drift: ${impact.storyboardDrift.join(", ")} (article text changed; id-keyed sync keeps the old storyboard text — plan §9)`,
    );
  }
  for (const w of impact.warnings) lines.push(`  ! ${w}`);
  return lines;
}
