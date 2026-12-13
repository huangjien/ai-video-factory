import type { ImageProviderName } from "./index.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { bakeDigestFor, loadBakeManifestSync } from "@video/media-generators";
import { readSceneSource } from "@video/image-sources";
import { parse as parseYaml } from "yaml";
import { extractSceneFragment, hashSceneFragment } from "@video/workflow";
import {
  parseArticleWithRecovery,
  resolveImageStyle,
  IMAGE_PROMPT_REVISION,
} from "@video/draft";
import { loadLessonStore, promptRules, rulesDigest } from "@video/learn";
import {
  readSceneCacheMeta,
  sceneCacheFile,
  sceneCacheIsFresh,
  sceneImageDigest,
  scenesDirFor,
  RENDERER_REVISION,
} from "@video/video-renderer";
import {
  judgeImageSceneCache,
  readImageCacheSidecar,
  requestedImageSize,
  selfRenderedSceneNumbers,
  storyboardSceneComponents,
  visualsGateState,
} from "./visual-cache.js";
import {
  effectiveTtsVoice,
  judgeTtsSceneCache,
  ttsCacheProviderName,
  ttsScenesFromArticle,
} from "./tts-cache.js";
import { resolveImageProvider, workspaceRootFor } from "./index.js";
import { resolveSceneCast } from "./scene-cast.js";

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
  imageProvider?: ImageProviderName;
  fake?: boolean;
}

export interface MakeImpact {
  /** 1-based scene numbers whose image will (re)generate. */
  imageGenerate: number[];
  imageRegenerate: number[]; // existing jpg, stale key
  imageAdopt: number[]; // legacy jpg, no sidecar → kept
  imageCached: number[];
  /** Scene ids whose narration WAV will (re)synthesize. */
  ttsSynthesize: string[];
  ttsResynth: string[];
  ttsCached: string[];
  /** Key matches but the sidecar predates the byte-size trust check —
   *  execution re-synthesizes these once; the table cannot promise. */
  ttsUndetermined: string[];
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

export function computeMakeImpact(
  projectRoot: string,
  opts: ImpactOptions = {},
): MakeImpact {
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
  const imageDir = path.join(projectRoot, "assets", "images");
  const provider = resolveImageProvider(
    opts.fake,
    opts.imageProvider,
    article.frontmatter.image_provider,
  );
  if (provider !== "none") {
    const selfRendered = selfRenderedSceneNumbers(projectRoot);
    const reqSize = requestedImageSize(provider, article.frontmatter.format);
    const reqWidth = reqSize.width;
    const reqHeight = reqSize.height;
    const imageStyle = resolveImageStyle(article.frontmatter.image_style);
    // Same lookup as generateSceneVisuals, or the table predicts spend
    // the render never makes: shared resolver, shared root detection.
    const wsRoot = workspaceRootFor(projectRoot);
    const learnedDigest = rulesDigest(
      wsRoot === null
        ? ""
        : promptRules(loadLessonStore(wsRoot), "image-prompt"),
    );
    // Baked scene text is an image input here too: the impact table must
    // count an edited title as a regeneration, not a no-op.
    const bakeManifest = loadBakeManifestSync(
      path.join(projectRoot, "assets", "images"),
    );
    article.scenes.forEach((scene, i) => {
      const n = i + 1;
      const visual = scene.visual ?? "";
      if (!visual.trim() || selfRendered.has(n)) return;
      const cast = resolveSceneCast(projectRoot, article, i);
      // A borrowed historical picture is an image input, so the table must
      // read the digest the LAST run recorded — offline, from the source
      // sidecar, without re-running the retrieval.
      const sourceDigest =
        cast === null ? (readSceneSource(imageDir, n)?.digest ?? "") : "";
      // The ONE image judgment (PR 05) — key assembly, sidecar comparison
      // and the legacy-adoption guard (a sidecar-less jpg under a
      // text-baking scene is NOT adoptable) shared with the execution run.
      const judgment = judgeImageSceneCache({
        sceneNumber: n,
        visual,
        imageStyle,
        provider,
        learnedDigest,
        bakeDigest: bakeDigestFor(n, bakeManifest),
        sourceDigest,
        ...(cast === null ? {} : { castDigest: cast.digest }),
        width: reqWidth,
        height: reqHeight,
        imageDir,
      });
      if (judgment.verdict === "generate") imageGenerate.push(n);
      else if (judgment.verdict === "regenerate") imageRegenerate.push(n);
      else if (judgment.verdict === "adopt") imageAdopt.push(n);
      else imageCached.push(n);
    });
  }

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
  if (audioCfgText !== null) {
    try {
      const cfg = parseYaml(audioCfgText) as {
        pause_between_sentences_sec?: number;
      };
      pauseSec = cfg.pause_between_sentences_sec;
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
  for (const scene of ttsScenesFromArticle(article)) {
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
      audioDir,
    });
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
      const frag = extractSceneFragment(storyboardText, sbId);
      const sceneHash = frag === null ? null : hashSceneFragment(frag);
      // The dry-run's terms are the offline SUBSET of the renderer's:
      // fragment hash, renderer revision, image content digest. The terms
      // it cannot compute without compiling (projectHash, captions, audio)
      // are omitted, so the table can only under-predict work — but every
      // term it DOES pass runs through the same sceneCacheIsFresh the
      // renderer calls, so the two sides cannot drift apart again (the
      // "lying dry-run" class: 2026-10-17 captions, 2026-10-24 image
      // bytes — both needed hand parity patches before this).
      // The Pillow overlay PNG is a render input too — a regenerated
      // banner must predict "render", not "cached" (2026-10-24).
      const overlaySrc = overlaySrcs.get(sbId);
      const overlayDigest =
        overlaySrc === undefined
          ? null
          : sceneImageDigest(
              path.isAbsolute(overlaySrc)
                ? overlaySrc
                : path.join(projectRoot, overlaySrc),
            );
      const src = imageSrcs.get(sbId);
      const digest =
        src === undefined
          ? null
          : sceneImageDigest(
              path.isAbsolute(src) ? src : path.join(projectRoot, src),
            );
      // The clip's CONTENT is offline-derivable (file digest) — same
      // honesty rule as the image bytes (2026-11-21).
      const clipNum = sbId.match(/scene[-_]?(\d+)/)?.[1];
      const clipFile = clipNum
        ? path.join(
            projectRoot,
            "assets",
            "video",
            `scene_${parseInt(clipNum, 10)}.mp4`,
          )
        : null;
      const clipDigest =
        clipFile !== null && existsSync(clipFile)
          ? sceneImageDigest(clipFile)
          : null;
      const fresh =
        src !== undefined && digest === null
          ? false // image declared but unreadable — never report "cached"
          : sceneCacheIsFresh(sidecar, {
              sceneHash,
              rendererRevision: RENDERER_REVISION,
              ...(digest !== null ? { imageHash: digest } : {}),
              ...(overlayDigest !== null ? { overlayHash: overlayDigest } : {}),
              ...(clipDigest !== null ? { clipHash: clipDigest } : {}),
            });
      if (fresh) scenesCached.push(scene.id);
      else scenesRender.push(scene.id);
    });
  }

  // ── Visuals gate (G4) — visualsGateState is the single source of truth
  // (the make-time gate reads the same function).
  const requiresGate = article.frontmatter["require_visual_approval"] === true;
  let visualsGate: MakeImpact["visualsGate"] = { required: false };
  if (requiresGate) {
    const g = visualsGateState(projectRoot);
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
    imageGenerate,
    imageRegenerate,
    imageAdopt,
    imageCached,
    ttsSynthesize,
    ttsResynth,
    ttsCached,
    ttsUndetermined,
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
