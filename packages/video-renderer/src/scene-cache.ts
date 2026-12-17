import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extractSceneFragment, hashSceneFragment } from "@video/workflow";
import { sha256Hex } from "@video/shared";
import path from "node:path";

/**
 * The scene-mp4 cache contract in one module: sidecar schema, file naming,
 * content digests, and the single freshness comparison.
 *
 * Two callers with different knowledge share it:
 *  - the renderer (write side) — computes its terms from the COMPILED
 *    render plan and records them in the sidecar;
 *  - `video make --dry-run` (read side) — computes the subset it can
 *    derive offline from storyboard.yaml and asks the SAME comparison,
 *    so a new freshness term can no longer be patched into one side and
 *    forgotten in the other (the "lying dry-run" incident class,
 *    2026-10-17 captions and 2026-10-24 image bytes).
 */

export interface SceneCacheMeta {
  sceneHash: string;
  /** Hash of project-level render inputs (style.theme + project geometry).
   * Absent on sidecars written before this field existed — treated as a
   * mismatch so legacy caches invalidate exactly once. */
  projectHash?: string;
  /** Hash of the scene's COMPILED caption lines. The storyboard fragment
   * cannot see wrapText output: a change to @video/media's wrapText or the
   * compile-time caption width alters the burned-in lines while every
   * fragment hash stays identical. Absent on legacy sidecars — mismatch. */
  captionsHash?: string;
  /** `RENDERER_REVISION` that produced these pixels. Explicit rather than
   * folded into `projectHash` so `video make --dry-run` can check it with a
   * string compare — the dry-run has no compiled renderPlan and must not
   * reconstruct one just to answer "will this re-render?". */
  rendererRevision?: string;
  /** sha256 (first 16 hex) of the scene image's CONTENT (ImageBackground
   * scenes only). Absent on sidecars written before this field existed —
   * treated as a mismatch on image scenes so legacy caches invalidate
   * exactly once (2026-10-24: same-prompt image regeneration changed
   * bytes without moving the fragment hash, replaying old renders). */
  imageHash?: string;
  /** sha256 (first 16 hex) of the Pillow text-overlay PNG composited onto
   * the scene (ImageBackground scenes with `textOverlaySrc`). The overlay
   * is a RENDER input — it is composited into the frame — so a regenerated
   * banner must invalidate the cached scene mp4 (2026-10-24: the zh
   * banners were re-rendered with a CJK font while the scene mp4s kept
   * the tofu boxes baked in). Absent on legacy sidecars — mismatch. */
  overlayHash?: string;
  /** sha256 (first 16 hex) of the scene's public-domain clip
   * (`assets/video/scene_N.mp4`, rendered as `VideoBackground`). The clip
   * is a RENDER input — placing or replacing it changes the pixels while
   * every other term stays identical, so it must invalidate the cached
   * scene mp4 (2026-11-21). Absent on sidecars written before this field
   * existed — treated as a mismatch when the scene now has a clip. */
  clipHash?: string;
  audioPath?: string;
  audioMtimeMs?: number;
  renderedAt: string;
}

/**
 * Identity of the renderer build, recorded in every scene cache sidecar.
 *
 * The cache decides freshness from the storyboard fragment, the project
 * inputs, and the audio. None of those move when the RENDERER changes —
 * editing a component's colour, type size, or layout leaves all three
 * identical, so every cached scene mp4 is replayed with the old pixels.
 * That is not hypothetical: changing the caption treatment on 2026-10-17
 * left all 59 cached scene mp4s across the four shipped projects matching,
 * i.e. the change was invisible in any re-render.
 *
 * Bump this whenever a change under `video-renderer/src` or
 * `video-components/src` alters what a frame looks like. It does NOT need
 * bumping for refactors with identical output — an unnecessary bump
 * re-renders every scene, which is expensive.
 *
 * Frame-affecting inputs also live OUTSIDE those two directories: the
 * compiled caption lines come from @video/media's `wrapText` and the vdsl
 * compiler (compile.ts). Caption-content changes are covered by the
 * sidecar's `captionsHash`, but a wrapText/compile change that alters
 * frames in other ways (timing, geometry) still requires a revision bump.
 *
 * Same contract as `IMAGE_PROMPT_REVISION` in @video/draft, and deliberately
 * manual: hashing the source tree would re-render on every comment edit.
 */
// 21: the film tail — compile appends FILM_END_HOLD_SEC (1s hold on the
// frozen closing frame) + the fade length after the last scene, and Root
// draws that window as a still frame under the edge fade. Every closing
// scene's mp4 changes length and pixels.
// 22: the tail is judged on the scene's ABSOLUTE end (slice offset
// included), not the composition-local end. Rev 21's local comparison
// read the film remainder as every sliced scene's tail — drawEnd went
// ~-8200, scenes drew at opacity 0, and the 克什米尔 film rendered as
// blank theme fill. Every scene's mp4 changes.
export const RENDERER_REVISION = "22";
// 2: caption type + halo + no-plate overlay
// 3: the title card preserves inter-word spaces — each glyph is its own flex
// item, so a bare space collapsed to zero width and headlines rendered run-on.
// 4: ImageBackground's caption band now shares captionStyle.ts geometry
// (bottom offset, max-width, padding) with the CaptionsOverlay track and
// drops the title-face override — image-scene captions moved.
// 5: ImageBackground's veil is bottom-weighted (was a 0.45→0.65 full-frame
// wash, which cost a paper-white ground half its luma), the img no longer
// fades in, and `kenBurnsScale: 0` now freezes the opacity ramps too.
// 6: captions are timed cues — the overlay draws only the cue active at the
// current frame, so a scene's narration can no longer stack past two rows.
// 7: the per-scene corner watermark honours `brand.watermark: false`, so a
// project can drop the inherited mark without dropping the rest of the brand.
// 8: the film's head and tail fade through black (0.8s) — the opening no
// longer starts on a bare lit canvas with the voice already talking.
// 9: the edge fade covers the branding chrome too (the corner watermark
// sat above it), and the caption overlay no longer paints a cue before
// the scene's first cue starts (the lead-in beat).
// 10: the edge fade belongs to the FILM, not to every scene — a sliced
// per-scene render carried no film context, so every scene faded to
// black at its own edges.
// 11: caption precedence flipped — the narration cue track owns the
// bottom line whenever cues exist; ImageBackground's short `caption`
// label is now a no-track fallback instead of the winner. Image scenes
// burn the full narration (same cues as the exported SRT).
// 13: ImageBackground's Ken-Burns default is 0.12 (was 0.08) — the slow
// push-in now reads at arm's length instead of reading as a still frame.
// 17: VideoBackground draws the Pillow key-info banner, and the
// still→video swap keeps it — a video scene lost its title banner
// entirely (the swap dropped the prop), and the banner names the scene.
// 18: ImageBackground's Ken-Burns push now TRAVELS as well as zooms —
// the travel was `-k*60` px, so at k=0.12 the picture moved 7 px and
// read as a still frame; it is now a share of the frame (3% of the
// width at k=0.12), and a still (k=0) emits no transform at all.
// 19: image backgrounds use the 12% push when no scale was specified.
// 20: a one-frame film tail ends on black instead of calculating NaN.

/** Cache directory for a project — final renders in `scenes/`, draft-mode
 *  (960x540@15) renders in `scenes-draft/`. */
export function scenesDirFor(root: string, draft: boolean): string {
  return path.join(root, draft ? "scenes-draft" : "scenes");
}

/** Per-scene cache file name: index-prefixed (stable concat order) with a
 *  filesystem-safe slug of the scene id. The sidecar is `<this>.json`. */
export function sceneFileName(index: number, id: string): string {
  const slug = id.replace(/[^a-zA-Z0-9_-]+/g, "_") || "scene";
  return `${String(index).padStart(2, "0")}-${slug}.mp4`;
}

/** Full path of a scene's cache mp4 (sidecar: append `.json`). */
export function sceneCacheFile(
  scenesDir: string,
  index: number,
  id: string,
): string {
  return path.join(scenesDir, sceneFileName(index, id));
}

/** Freshness terms a caller can compute. The renderer passes every field;
 * `video make --dry-run` passes the subset derivable offline from
 * storyboard.yaml — omitted fields are SKIPPED, never guessed, so the
 * impact table can only under-predict work (the honest direction), while
 * every field it does pass is enforced with the renderer's exact rule. */
export interface SceneCacheTerms {
  /** Fragment hash; null when the fragment is unresolvable ⇒ never fresh. */
  sceneHash: string | null;
  /** Strict compare (legacy sidecars lacking it invalidate exactly once). */
  projectHash?: string;
  /** Defaults to the current `RENDERER_REVISION`. */
  rendererRevision?: string;
  /** null/undefined ⇒ term skipped. */
  captionsHash?: string | null;
  /** null/undefined ⇒ term skipped. */
  imageHash?: string | null;
  /** Pillow overlay PNG digest; null/undefined ⇒ term skipped. */
  overlayHash?: string | null;
  /** Public-domain clip digest; null/undefined ⇒ term skipped. */
  clipHash?: string | null;
  /** Omitted ⇒ audio terms skipped. */
  audio?: { path: string | null; mtimeMs: number };
}

/** Cache freshness: the scene fragment, the narration audio, AND every
 *  project-level render input (theme, fps/width/height) must match. A
 *  style.theme flip leaves all fragment hashes identical — without the
 *  projectHash term it silently reused the old-theme MP4s. Optional terms
 *  (captionsHash, imageHash, overlayHash, audio) are skipped when the caller omits
 *  them, never silently satisfied. */
export function sceneCacheIsFresh(
  meta: SceneCacheMeta | null,
  terms: SceneCacheTerms,
): boolean {
  return (
    meta !== null &&
    terms.sceneHash !== null &&
    meta.sceneHash === terms.sceneHash &&
    // Absent on sidecars written before the field existed — a mismatch,
    // so pre-existing caches invalidate exactly once.
    (terms.projectHash === undefined ||
      meta.projectHash === terms.projectHash) &&
    meta.rendererRevision === (terms.rendererRevision ?? RENDERER_REVISION) &&
    (terms.captionsHash == null || meta.captionsHash === terms.captionsHash) &&
    (terms.imageHash == null || meta.imageHash === terms.imageHash) &&
    (terms.overlayHash == null || meta.overlayHash === terms.overlayHash) &&
    (terms.clipHash == null || meta.clipHash === terms.clipHash) &&
    (terms.audio === undefined ||
      ((meta.audioPath ?? null) === terms.audio.path &&
        Math.abs((meta.audioMtimeMs ?? 0) - terms.audio.mtimeMs) < 1))
  );
}

/** Content digest of a scene image, in the sidecar convention shared with
 * bake-text.ts (`sha256:` + first 16 hex of sha256). Accepts a file path OR
 * a `data:` URI — the compiled render plan embeds scene images as base64
 * data URIs (Remotion bundling), while the dry-run only ever sees the file
 * path; hashing the DECODED bytes keeps both sides identical. Null when
 * the file is missing/unreadable — the freshness term is then skipped
 * rather than falsely stale (a missing jpg fails the render on its own). */
/**
 * Is this cached scene USABLE? The sidecar says the INPUTS are unchanged;
 * the file says whether the pixels are still there.
 *
 * A sidecar without its mp4 — a disk cleaned of renders, a truncated
 * copy, a deleted cache — must not count as fresh: the concat step
 * would then fail on a missing file (measured 2026-11-18, the first
 * re-render after `scripts/clean-projects.py` removed the renders and
 * kept the sidecars).
 */
export function sceneCacheUsable(
  file: string,
  meta: SceneCacheMeta | null,
  terms: SceneCacheTerms,
): boolean {
  return existsSync(file) && sceneCacheIsFresh(meta, terms);
}

/** The scene's clip path by the video-sources naming convention
 *  (`assets/video/scene_N.mp4`) or its AI-generated counterpart
 *  (`assets/ai-video/scene_N.mp4`); null when absent. Shared by the renderer,
 *  footage validation, and the scene cache. */
export function sceneClipPath(
  projectRoot: string,
  sceneId: string,
  index: number,
): string | null {
  const idNum = sceneId.match(/scene[-_]?(\d+)/)?.[1];
  const n = String(idNum ? parseInt(idNum, 10) : index + 1);
  for (const dir of ["video", "ai-video"]) {
    const file = path.join(projectRoot, "assets", dir, `scene_${n}.mp4`);
    if (existsSync(file)) return file;
  }
  return null;
}

export function sceneImageDigest(src: string): string | null {
  try {
    const data =
      src.startsWith("data:") && src.includes(";base64,")
        ? Buffer.from(src.slice(src.indexOf(";base64,") + 8), "base64")
        : readFileSync(src);
    const hex = sha256Hex(data);
    return `sha256:${hex.slice(0, 16)}`;
  } catch {
    return null;
  }
}

/** Read a scene's sidecar; null when absent/corrupt (⇒ not fresh). */
export function readSceneCacheMeta(file: string): SceneCacheMeta | null {
  try {
    return JSON.parse(readFileSync(`${file}.json`, "utf8")) as SceneCacheMeta;
  } catch {
    return null;
  }
}

export function writeSceneCacheMeta(file: string, meta: SceneCacheMeta): void {
  writeFileSync(`${file}.json`, JSON.stringify(meta, null, 2), "utf8");
}

export interface SceneRenderTermInputs {
  projectRoot: string;
  /** The storyboard text — the fragment hash reads it. */
  storyboardText: string;
  /** 0-based scene index (file naming + clip fallback). */
  sceneIndex: number;
  /** The storyboard's own scene id. */
  sceneId: string;
  /** Resolved ImageBackground src (absolute or project-relative), or null. */
  imageSrc: string | null;
  /** Resolved Pillow overlay PNG src, or null. */
  overlaySrc: string | null;
  /** The scene's component — decides WHICH picture feeds the render.
   *  A Title card paints the scene's own picture even though no `src`
   *  prop names it, so the picture term needs the component to find it. */
  component?: string;
  /** The compiled render plan's terms — the dry-run omits these. */
  projectHash?: string;
  captionsHash?: string | null;
  audioPath?: string | null;
  audioMtimeMs?: number;
}

/**
 * The generated art for a scene, by the naming convention `video make`
 * writes (`assets/images/scene_N.jpg`). Null when the project has no
 * image for this scene — hand-authored projects legitimately have none.
 *
 * ONE definition: the renderer reads the title card's picture through
 * it, and the scene cache hashes the same file as a render input.
 */
export function scenePicturePath(
  projectRoot: string,
  sceneId: string,
  index: number,
): string | null {
  const idNum = sceneId.match(/scene[-_]?(\d+)/)?.[1];
  const n = String(idNum ? parseInt(idNum, 10) : index + 1);
  for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
    const file = path.join(
      projectRoot,
      "assets",
      "images",
      `scene_${n}${ext}`,
    );
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * Assemble the per-scene freshness terms — ONE definition of "which
 * files feed which term", shared by the renderer and the dry-run
 * impact table. Before this, the two sides maintained parallel
 * assemblies and drifted by hand (captions 2026-10-17, image bytes
 * 2026-10-24, clip paths until PR 06: the table guessed the clip file
 * with a regex while the renderer used sceneClipPath's two-directory
 * convention). Omitted terms stay skipped, never guessed.
 */
export function sceneRenderTerms(
  inputs: SceneRenderTermInputs,
): SceneCacheTerms {
  const frag = extractSceneFragment(inputs.storyboardText, inputs.sceneId);
  // Compiled plans embed scene images as data: URIs — they must reach
  // sceneImageDigest untouched (it hashes the decoded bytes); only file
  // paths get project-relative resolution.
  const resolve = (src: string): string =>
    src.startsWith("data:")
      ? src
      : path.isAbsolute(src)
        ? src
        : path.join(inputs.projectRoot, src);
  // WHICH picture feeds this scene's pixels:
  //  - ImageBackground: the `src` prop names it.
  //  - Title: the card paints the scene's own picture by the naming
  //    convention (`assets/images/scene_N.jpg`) — no prop names it, so
  //    the picture term had no file to hash and a regenerated title
  //    art replayed the OLD pixels from the cache (PR 03/PR 06).
  //  - anything else (VideoBackground): the still is not painted.
  const pictureSrc =
    inputs.component === "Title"
      ? (inputs.imageSrc ??
        scenePicturePath(
          inputs.projectRoot,
          inputs.sceneId,
          inputs.sceneIndex,
        ))
      : inputs.component === "VideoBackground"
        ? null // the still is not painted — the clip is
        : inputs.imageSrc;
  const imageHash =
    pictureSrc === null ? null : sceneImageDigest(resolve(pictureSrc));
  const overlayHash =
    inputs.overlaySrc === null
      ? null
      : sceneImageDigest(resolve(inputs.overlaySrc));
  const clipFile = sceneClipPath(
    inputs.projectRoot,
    inputs.sceneId,
    inputs.sceneIndex,
  );
  const clipHash = clipFile === null ? null : sceneImageDigest(clipFile);
  return {
    sceneHash: frag === null ? null : hashSceneFragment(frag),
    rendererRevision: RENDERER_REVISION,
    ...(inputs.projectHash !== undefined
      ? { projectHash: inputs.projectHash }
      : {}),
    ...(inputs.captionsHash !== undefined
      ? { captionsHash: inputs.captionsHash }
      : {}),
    ...(imageHash !== null ? { imageHash } : {}),
    ...(overlayHash !== null ? { overlayHash } : {}),
    ...(clipHash !== null ? { clipHash } : {}),
    ...(inputs.audioPath !== undefined
      ? { audio: { path: inputs.audioPath, mtimeMs: inputs.audioMtimeMs ?? 0 } }
      : {}),
  };
}
