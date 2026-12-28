import path from "node:path";
import { mediaRouting } from "@video/llm";

/**
 * The image provider's resolution and the workspace root — in their own
 * module so the image plan (which judges every scene's picture) does
 * not have to import the whole make pipeline.
 */

export const IMAGE_PROVIDER_VALUES = [
  "minimax",
  "minimax-h3",
  "cloudflare-minimax-h3",
  "cloudflare-muse",
  "openai",
  "hybrid",
  "mock",
  "none",
] as const;

export type ImageProviderName = (typeof IMAGE_PROVIDER_VALUES)[number];

/** Type guard — `article.md` is human-edited, so a frontmatter
 *  `image_provider:` may hold anything. Narrows without a cast. */
export function isKnownImageProvider(
  value: string | undefined,
): value is ImageProviderName {
  return (
    value !== undefined &&
    (IMAGE_PROVIDER_VALUES as readonly string[]).includes(value)
  );
}

/**
 * True when the effective provider was deliberately chosen for this
 * film — the CLI flag or the article frontmatter — rather than falling
 * out of the global routing default. A deliberately chosen model is a
 * style commitment: the scene-image chain becomes chain-of-one (no
 * silent cross-model fallback), because two image models never render
 * one art style the same way (2026-12-15 马车夫的座位: one film's frames
 * came back from minimax-h3 AND cloudflare-minimax-h3 and adjacent
 * scenes stopped matching).
 */
export function imageProviderIsPinned(
  fake: boolean | undefined,
  explicit: ImageProviderName | undefined,
  articleDefault?: string,
): boolean {
  if (explicit !== undefined) return true;
  if (fake) return false;
  return isKnownImageProvider(articleDefault);
}

/**
 * The hybrid route's two halves: `base` draws the ordinary shots
 * (landscape, close-up, single character) and `key` draws the hard ones
 * (two characters in one frame, an author-marked key shot, a shot the
 * reviewer rejected). One policy, three readers — the generation step,
 * the dry-run impact table and the review sheet — so they never
 * disagree about which model serves a scene.
 */
export interface HybridImagePolicy {
  base: ImageProviderName;
  key: ImageProviderName;
}

export const DEFAULT_HYBRID_POLICY: HybridImagePolicy = {
  base: "minimax",
  key: "openai",
};

/** The hybrid policy from `routing.scene_image.hybrid` (llm.yaml).
 *  Falls back to the default pair when the config has none. */
export function hybridImagePolicy(): HybridImagePolicy {
  try {
    const hybrid = mediaRouting("scene_image").hybrid;
    if (hybrid === undefined) return DEFAULT_HYBRID_POLICY;
    return { base: hybrid.base, key: hybrid.key };
  } catch {
    return DEFAULT_HYBRID_POLICY;
  }
}

/**
 * The `--image-provider` default in one place — `video make`,
 * `video visuals`, and the read-only `video make --dry-run` impact table
 * must agree or the impact table predicts spend the render never makes.
 *
 * Precedence: explicit flag > `--fake` (⇒ "none") > the project's
 * `article.md` frontmatter `image_provider:` > the global default.
 *
 * `--fake` resolves to "none" rather than "mock": mock placeholders are
 * 64×36, and switching scenes to `ImageBackground` left long videos with
 * blank frames after the title card (v0.3.6).
 */
export function resolveImageProvider(
  fake: boolean | undefined,
  explicit: ImageProviderName | undefined,
  articleDefault?: string,
): ImageProviderName {
  if (explicit !== undefined) {
    if (!isKnownImageProvider(explicit))
      throw new Error(
        `Disabled image provider: ${explicit}. Use minimax, minimax-h3, cloudflare-minimax-h3, cloudflare-muse, mock or none.`,
      );
    return explicit;
  }
  if (fake) return "none";
  // `article.md` is the source of truth for durable project config: a
  // `video draft --image-provider` answer is stamped into the frontmatter
  // and read back here. Unknown values fall through to the default.
  if (isKnownImageProvider(articleDefault)) return articleDefault;
  return mediaRouting("scene_image").default;
}

/**
 * The workspace root of a project — the dir that CONTAINS `projects/`.
 * Depth-tolerant on purpose: derived workdirs (projects/<id>/l10n/<lang>/
 * — see `video translate`) must resolve to the same workspace root as
 * their canonical project, or shared inputs (learn lessons, brand.yaml,
 * BGM library) silently vanish and cache keys shift.
 */
export function workspaceRootFor(projectRoot: string): string | null {
  let dir = path.dirname(projectRoot);
  for (let hops = 0; hops < 8 && dir !== path.dirname(dir); hops++) {
    if (path.basename(dir) === "projects") return path.dirname(dir);
    dir = path.dirname(dir);
  }
  return null;
}
