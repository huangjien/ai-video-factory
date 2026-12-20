import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { IMAGE_PROMPT_REVISION } from "@video/draft";
import type { ImageProviderName } from "./index.js";

/**
 * Storyboard scene order + component map (shared by generateSceneVisuals
 * and the read-only impact report — one source, no drift).
 *
 * `selfRendered` = scenes whose component draws its own visuals, i.e. every
 * component EXCEPT the two that consume assets/images/scene_N.jpg:
 * `AnimatedIllustration` (the generator switches it to ImageBackground once
 * an image exists) and `ImageBackground` (already bound to its image — a
 * changed `visual:` must be able to regenerate it; v0.8 G1).
 */
export function storyboardSceneComponents(projectRoot: string): {
  ids: string[];
  components: Map<number, string>;
} {
  const ids: string[] = [];
  const components = new Map<number, string>();
  try {
    const parsed = parseYaml(
      readFileSync(
        path.join(projectRoot, "storyboard", "storyboard.yaml"),
        "utf8",
      ),
    ) as { scenes?: { id?: string; visual?: { component?: string } }[] };
    for (const s of parsed.scenes ?? []) {
      const m = s.id?.match(/scene[-_]?(\d+)/);
      if (!m) continue;
      const n = parseInt(m[1]!, 10);
      ids.push(s.id ?? "");
      components.set(n, s.visual?.component ?? "");
    }
  } catch {
    /* unreadable storyboard → treat as empty */
  }
  return { ids, components };
}

export function selfRenderedSceneNumbers(projectRoot: string): Set<number> {
  const { components } = storyboardSceneComponents(projectRoot);
  const out = new Set<number>();
  for (const [n, component] of components) {
    if (
      component === "AnimatedIllustration" ||
      component === "ImageBackground" ||
      // The title card draws the scene's art behind its type, so it
      // consumes a generated picture like the image components do.
      component === "Title"
    ) {
      continue;
    }
    out.add(n);
  }
  return out;
}

/**
 * Visual asset caching + review state (v0.8 visual-guardrails plan, G1/G4).
 *
 * G1: image cache is content-keyed — a sidecar `scene_N.cache.json` next to
 * each `scene_N.jpg` records the inputs that produced the image. A changed
 * `visual:` line, image-style flip, or provider change produces a different
 * key ⇒ the stale jpg is deleted and regenerated.
 * Before v0.8 the cache keyed on file EXISTENCE ONLY, so an edited visual
 * direction never regenerated its image (ground truth, 2026-10-16).
 *
 * Legacy migration: an existing jpg with NO sidecar is adopted (sidecar
 * written with the current key, image kept) — upgrading must not trigger a
 * full paid re-generation of untouched scenes.
 */

export interface ImageCacheKeyInput {
  sceneNumber: number;
  /** Raw `visual:` direction text from article.md. */
  visual: string;
  imageStyle: string | undefined;
  provider: string;
  /** Digest of active human-review prompt rules ("" when none). A new
   *  lesson changes this, so the scenes it could improve regenerate
   *  instead of silently keeping pre-lesson art. */
  learnedDigest: string;
  /** Revision of the image-brief expander that produced the prompt this
   *  image was generated from (`IMAGE_PROMPT_REVISION` in @video/draft).
   *  A brief reworded after the fact no longer describes the image that
   *  came from it, so the image is stale on the same terms a changed
   *  `visual:` line is. */
  promptRevision: string;
  /** Digest of this scene's bake.json spec ("" when none). Baked text lives
   *  INSIDE the jpg, so an edited title must invalidate the cached image —
   *  otherwise the old typography ships forever behind a "fresh" key. */
  bakeDigest: string;
  /** Digest of the historical picture used for this scene ("" when none).
   *  A borrowed picture is an INPUT to the image, exactly like the visual
   *  line: a different picture means a different image, so it belongs in
   *  the key. The value comes from the recorded source sidecar, so the
   *  impact table can compute the key offline. */
  sourceDigest: string;
  castDigest?: string;
  width: number;
  height: number;
}

export function imageCacheKey(input: ImageCacheKeyInput): string {
  // Keyed on INPUTS, not the LLM-expanded prompt: expansion is itself
  // content-cached on disk, so same inputs ⇒ same expansion ⇒ same image
  // intent. This keeps the key computable before any provider is built
  // (dry-run / impact table need it offline).
  const stable = JSON.stringify([
    input.sceneNumber,
    input.visual.trim(),
    input.imageStyle ?? null,
    input.provider,
    input.learnedDigest,
    input.promptRevision,
    input.bakeDigest,
    input.width,
    input.height,
    // The borrowed picture is appended ONLY when there is one. A scene
    // with no picture must keep the key it had before the feature
    // existed, or every existing image would be regenerated (and
    // re-bought) the first time a project runs with retrieval on.
    ...(input.sourceDigest === "" ? [] : [input.sourceDigest]),
    ...(input.castDigest ? [{ cast: input.castDigest }] : []),
  ]);
  return "sha256:" + createHash("sha256").update(stable).digest("hex");
}

/** Requested image raster size for a provider — the cache-key term and the
 *  generate call must agree, so both derive it from here. Mock placeholders
 *  are intentionally tiny (64×36); hosted providers get full HD. Vertical
 *  (2026-11-20) flips to 1080×1920 — image providers snap to their native
 *  9:16 raster via the existing aspect_ratio machinery. */
export function requestedImageSize(
  provider: string,
  format: "landscape" | "vertical" = "landscape",
): {
  width: number;
  height: number;
} {
  if (provider === "mock") {
    return format === "vertical"
      ? { width: 36, height: 64 }
      : { width: 64, height: 36 };
  }
  return format === "vertical"
    ? { width: 1080, height: 1920 }
    : { width: 1920, height: 1080 };
}

export interface ImageCacheSidecar {
  cacheKey: string;
  createdAt: string;
  /** Which image model produced the jpg (style-drift guard input).
   *  Absent in sidecars written before 2026-12-15. */
  servedBy?: string;
}

export function imageCacheSidecarPath(jpgPath: string): string {
  return jpgPath.replace(/\.jpg$/i, "") + ".cache.json";
}

export function readImageCacheSidecar(
  jpgPath: string,
): ImageCacheSidecar | null {
  try {
    const raw = JSON.parse(
      readFileSync(imageCacheSidecarPath(jpgPath), "utf8"),
    ) as Partial<ImageCacheSidecar>;
    if (
      typeof raw.cacheKey === "string" &&
      raw.cacheKey.startsWith("sha256:")
    ) {
      return {
        cacheKey: raw.cacheKey,
        createdAt: raw.createdAt ?? "",
        ...(typeof raw.servedBy === "string" && raw.servedBy !== ""
          ? { servedBy: raw.servedBy }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeImageCacheSidecar(
  jpgPath: string,
  cacheKey: string,
  servedBy?: string,
): void {
  writeFileSync(
    imageCacheSidecarPath(jpgPath),
    JSON.stringify(
      {
        cacheKey,
        createdAt: new Date().toISOString(),
        ...(servedBy !== undefined ? { servedBy } : {}),
      },
      null,
      2,
    ),
    "utf8",
  );
}

/** sha256 of a file's bytes, or null when unreadable. */
export function fileSha256(filePath: string): string | null {
  try {
    return (
      "sha256:" +
      createHash("sha256").update(readFileSync(filePath)).digest("hex")
    );
  } catch {
    return null;
  }
}

// ─── Visuals approval checkpoint (G4) ────────────────────────────────────────

export interface VisualsCheckpointEntry {
  hash: string;
  cacheKey?: string;
  status?: "approved" | "rejected";
  reason?: string;
  rejectedAt?: string;
}

export interface VisualsCheckpoint {
  schema: "visuals-checkpoint/1";
  approvedAt: string;
  actor: "human";
  scenes: Record<string, VisualsCheckpointEntry>;
}

export function visualsCheckpointPath(projectRoot: string): string {
  return path.join(projectRoot, "checkpoints", "visuals.yaml");
}

/** Parse the on-disk checkpoint (yaml). Null when absent/unreadable. */
export function readVisualsCheckpoint(
  projectRoot: string,
): VisualsCheckpoint | null {
  try {
    const raw = parseYaml(
      readFileSync(visualsCheckpointPath(projectRoot), "utf8"),
    ) as Partial<VisualsCheckpoint>;
    if (raw === null || typeof raw !== "object" || raw.scenes === undefined) {
      return null;
    }
    return {
      schema: "visuals-checkpoint/1",
      approvedAt: raw.approvedAt ?? "",
      actor: "human",
      scenes: raw.scenes,
    };
  } catch {
    return null;
  }
}

/** jpg scene numbers present in assets/images (sorted ascending). */
export function imageSceneNumbers(projectRoot: string): number[] {
  const imageDir = path.join(projectRoot, "assets", "images");
  if (!existsSync(imageDir)) return [];
  const nums: number[] = [];
  for (const f of readdirSync(imageDir)) {
    const m = f.match(/^scene[_-](\d+)\.jpg$/);
    if (m) nums.push(parseInt(m[1]!, 10));
  }
  return nums.sort((a, b) => a - b);
}

/** Write the checkpoint recording the CURRENT image set (hash + cache key
 * per scene that has an image on disk). Used by `video approve visuals`. */
export function writeVisualsCheckpoint(projectRoot: string): VisualsCheckpoint {
  const imageDir = path.join(projectRoot, "assets", "images");
  const scenes: Record<string, VisualsCheckpointEntry> = {};
  for (const n of imageSceneNumbers(projectRoot)) {
    const jpg = path.join(imageDir, `scene_${n}.jpg`);
    const hash = fileSha256(jpg);
    if (hash === null) continue;
    const sidecar = readImageCacheSidecar(jpg);
    scenes[`scene_${n}`] = {
      hash,
      ...(sidecar ? { cacheKey: sidecar.cacheKey } : {}),
      status: "approved",
    };
  }
  const checkpoint: VisualsCheckpoint = {
    schema: "visuals-checkpoint/1",
    approvedAt: new Date().toISOString(),
    actor: "human",
    scenes,
  };
  mkdirSync(path.dirname(visualsCheckpointPath(projectRoot)), {
    recursive: true,
  });
  writeFileSync(
    visualsCheckpointPath(projectRoot),
    toVisualsCheckpointYaml(checkpoint),
    "utf8",
  );
  return checkpoint;
}

/** Mark a scene's checkpoint entry rejected (reason recorded). The next
 * `video visuals` run force-regenerates rejected scenes. Null when no
 * checkpoint exists yet. */
export function rejectVisualsScene(
  projectRoot: string,
  sceneNumber: number,
  reason: string,
): VisualsCheckpoint | null {
  const checkpoint = readVisualsCheckpoint(projectRoot);
  if (checkpoint === null) return null;
  const key = `scene_${sceneNumber}`;
  const current = checkpoint.scenes[key];
  const jpg = path.join(projectRoot, "assets", "images", `${key}.jpg`);
  const hash = fileSha256(jpg) ?? current?.hash ?? "";
  checkpoint.scenes[key] = {
    ...(current ?? {}),
    hash,
    status: "rejected",
    reason,
    rejectedAt: new Date().toISOString(),
  };
  mkdirSync(path.dirname(visualsCheckpointPath(projectRoot)), {
    recursive: true,
  });
  writeFileSync(
    visualsCheckpointPath(projectRoot),
    toVisualsCheckpointYaml(checkpoint),
    "utf8",
  );
  return checkpoint;
}

function toVisualsCheckpointYaml(cp: VisualsCheckpoint): string {
  const entries = Object.entries(cp.scenes)
    .sort(
      ([a], [b]) =>
        parseInt(a.slice("scene_".length), 10) -
        parseInt(b.slice("scene_".length), 10),
    )
    .map(([k, v]) => {
      const bits = [`hash: ${v.hash}`];
      if (v.cacheKey) bits.push(`cache_key: ${v.cacheKey}`);
      if (v.status) bits.push(`status: ${v.status}`);
      if (v.reason) bits.push(`reason: "${v.reason.replace(/"/g, "'")}"`);
      if (v.rejectedAt) bits.push(`rejected_at: "${v.rejectedAt}"`);
      return `  ${k}: { ${bits.join(", ")} }`;
    });
  return [
    `schema: ${cp.schema}`,
    `approved_at: "${cp.approvedAt}"`,
    `actor: ${cp.actor}`,
    `scenes:`,
    ...entries,
    "",
  ].join("\n");
}

/** G4 gate evaluation: compare the approved checkpoint against the image
 *  set the run WILL have. Only scenes WITH an image on disk participate
 *  (missing images are the generator's business, not the approval gate's).
 *
 *  `pending` lists the scenes whose picture the run will REPLACE — the
 *  approved picture is about to be swapped for a new one, so the approval
 *  no longer describes what the film will show. Judging the gate on the
 *  CURRENT files alone let the run replace an approved picture behind
 *  the gate's back (PR 05). */
export function visualsGateState(
  projectRoot: string,
  opts?: { pending?: readonly number[] },
): {
  state: "ok" | "missing-checkpoint" | "stale";
  staleScenes: number[];
} {
  const checkpoint = readVisualsCheckpoint(projectRoot);
  if (checkpoint === null) {
    return { state: "missing-checkpoint", staleScenes: [] };
  }
  const imageDir = path.join(projectRoot, "assets", "images");
  const onDisk = imageSceneNumbers(projectRoot);
  const stale: number[] = [];
  for (const n of onDisk) {
    const hash = fileSha256(path.join(imageDir, `scene_${n}.jpg`));
    const approved = checkpoint.scenes[`scene_${n}`];
    if (!approved || approved.hash !== hash || approved.status === "rejected") {
      stale.push(n);
    }
  }
  for (const n of opts?.pending ?? []) {
    // A scene whose picture is about to be replaced is stale even when
    // the file on disk still matches the receipt.
    if (!stale.includes(n) && onDisk.includes(n)) {
      stale.push(n);
    }
  }
  return {
    state: stale.length === 0 ? "ok" : "stale",
    staleScenes: stale.sort((a, b) => a - b),
  };
}

/** Per-scene image cache verdict — the ONE judgment both the dry-run
 *  impact table and generateSceneVisuals consume (PR 05). */
export type ImageCacheVerdict =
  | "cached" // sidecar key matches the current inputs
  | "generate" // no jpg on disk
  | "regenerate" // jpg exists but its identity is stale or untrusted
  | "adopt"; // legacy jpg without a sidecar — kept, key written, no spend

export interface ImageSceneJudgment {
  sceneNumber: number;
  verdict: ImageCacheVerdict;
  jpgPath: string;
  cacheKey: string;
  /** Why the verdict fell where it did ("no sidecar", "key mismatch"). */
  reason?: string;
  /** Which image model produced the cached jpg, when the sidecar
   *  recorded one. Undefined for legacy sidecars and fresh misses — the
   *  style-drift guard skips unknowns instead of failing them. */
  servedBy?: string;
}

export interface ImageCacheJudgeInput {
  /** Story drafts may be low-res contact-sheet crops. Never adopt those as masters. */
  allowAdopt?: boolean;
  sceneNumber: number;
  visual: string;
  imageStyle: string;
  provider: ImageProviderName;
  learnedDigest: string;
  bakeDigest: string;
  sourceDigest: string;
  castDigest?: string;
  width: number;
  height: number;
  imageDir: string;
}

/**
 * Judge one scene's image cache from current inputs — key assembly,
 * sidecar comparison, and the legacy-adoption guard live HERE and
 * nowhere else. The table used to miss the bake guard: a sidecar-less
 * image under a text-baking scene was reported adoptable while the run
 * regenerated it (its on-disk typography predates baking).
 *
 * Synchronous on purpose: the dry-run impact table is sync. Empty
 * visuals and self-rendered scenes are the CALLER's skip, not a verdict.
 */
export function judgeImageSceneCache(
  input: ImageCacheJudgeInput,
): ImageSceneJudgment {
  const jpgPath = path.join(input.imageDir, `scene_${input.sceneNumber}.jpg`);
  const cacheKey = imageCacheKey({
    sceneNumber: input.sceneNumber,
    visual: input.visual,
    imageStyle: input.imageStyle,
    provider: input.provider,
    learnedDigest: input.learnedDigest,
    promptRevision: IMAGE_PROMPT_REVISION,
    bakeDigest: input.bakeDigest,
    sourceDigest: input.sourceDigest,
    ...(input.castDigest === undefined ? {} : { castDigest: input.castDigest }),
    width: input.width,
    height: input.height,
  });
  if (!existsSync(jpgPath)) {
    return {
      sceneNumber: input.sceneNumber,
      verdict: "generate",
      jpgPath,
      cacheKey,
    };
  }
  const sidecar = readImageCacheSidecar(jpgPath);
  if (sidecar !== null && sidecar.cacheKey === cacheKey) {
    return {
      sceneNumber: input.sceneNumber,
      verdict: "cached",
      jpgPath,
      cacheKey,
      ...(sidecar.servedBy !== undefined ? { servedBy: sidecar.servedBy } : {}),
    };
  }
  if (sidecar === null) {
    // A sidecar-less legacy image cannot be adopted when this scene bakes
    // text: the jpg on disk predates baking and its typography is unknown.
    const adoptable =
      input.allowAdopt !== false &&
      input.castDigest === undefined &&
      input.bakeDigest === "";
    if (adoptable) {
      return {
        sceneNumber: input.sceneNumber,
        verdict: "adopt",
        jpgPath,
        cacheKey,
        reason: "legacy jpg, no sidecar",
      };
    }
    return {
      sceneNumber: input.sceneNumber,
      verdict: "regenerate",
      jpgPath,
      cacheKey,
      reason:
        input.allowAdopt === false
          ? "no sidecar for story image"
          : "no sidecar, scene bakes text",
    };
  }
  return {
    sceneNumber: input.sceneNumber,
    verdict: "regenerate",
    jpgPath,
    cacheKey,
    reason: "key mismatch (visual/style/size changed)",
  };
}
