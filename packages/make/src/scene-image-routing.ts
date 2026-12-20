import type { ParsedArticle } from "@video/draft";
import {
  DEFAULT_HYBRID_POLICY,
  isKnownImageProvider,
  type HybridImagePolicy,
  type ImageProviderName,
} from "./image-provider.js";

/**
 * Which image model draws which scene (2026-12-20 hybrid route).
 *
 * One film used to need ONE image model: the style-drift gate refuses a
 * film whose frames came from two models, because two models interpret
 * one style contract differently. The hybrid route keeps that gate —
 * with the DECLARED pair allowed — and spends the expensive model only
 * where the cheap one is known to fail:
 *
 *  - two characters in one frame (MiniMax drops one of them),
 *  - an author-marked key shot (`key_shot: true` in the scene block),
 *  - a shot the reviewer rejected (the cheap model already tried).
 *
 * The rules live HERE, not in the caller: the generation step, the
 * dry-run impact table and the review sheet all read this module, so
 * they can never disagree about which model serves a scene.
 */

export type SceneImageRouteReason =
  /** One provider for the whole film (the non-hybrid default). */
  | "single"
  /** Hybrid: an ordinary shot. */
  | "base"
  /** Hybrid: two or more characters share the frame. */
  | "multi-character"
  /** Hybrid: the author marked this shot as a key shot. */
  | "key-shot"
  /** Hybrid: the base model cannot draw this film's style — the whole
   *  film falls back to the key model so it still looks like one film. */
  | "style-lock"
  /** A model was pinned for this scene (the article's own pin, or the
   *  project's scene-routes file). */
  | "override";

export interface SceneImageRoute {
  sceneNumber: number;
  provider: ImageProviderName;
  reason: SceneImageRouteReason;
}

/**
 * Which models can hold a style contract.
 *
 * MiniMax `image-01` draws clean flat/vector media natively and IGNORES a
 * style contract it does not share: with the `sketch` preset on, its 27
 * frames of 《黄狗回忆录》 came back as colour photoreal paintings while
 * the key model's 27 frames were graphite drawings — one film, two
 * media (2026-12-20). The h3 providers and OpenAI both honour the
 * presets (measured with `sketch`: an h3 frame and an OpenAI frame are
 * both drawings).
 *
 * "flat-vector" is image-01's own medium, so a film locked to it needs
 * no fallback.
 */
const STYLE_CAPABILITY: Record<string, "all" | "flat-only"> = {
  minimax: "flat-only",
  "minimax-h3": "all",
  "cloudflare-minimax-h3": "all",
  openai: "all",
  mock: "all",
  none: "all",
};

/** True when the provider can draw the film's style contract. */
export function providerHonorsStyle(
  provider: ImageProviderName,
  style: string | undefined,
): boolean {
  const capability = STYLE_CAPABILITY[provider] ?? "all";
  if (capability === "all") return true;
  return (style ?? "flat-vector") === "flat-vector";
}

/** How many characters the scene puts on screen. A story scene names
 *  its roles in `on_screen`; a character-bible scene names its cast in
 *  `characters`. The larger count wins — a scene can carry both. */
export function sceneCharacterCount(scene: {
  on_screen?: string[] | undefined;
  characters?: readonly unknown[] | undefined;
}): number {
  return Math.max(scene.on_screen?.length ?? 0, scene.characters?.length ?? 0);
}

/** The provider an author pinned on a single scene, or undefined.
 *  A typo must not silently fall back to the policy — it would draw the
 *  scene with the wrong model and cost the wrong money. */
export function sceneProviderOverride(scene: {
  [key: string]: unknown;
}): ImageProviderName | undefined {
  const raw = scene.image_provider;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string")
    throw new Error(`image_provider must be a provider name, got: ${raw}`);
  if (!isKnownImageProvider(raw))
    throw new Error(
      `unknown image_provider "${raw}" — use minimax, minimax-h3, cloudflare-minimax-h3, openai, mock or none`,
    );
  if (raw === "hybrid")
    throw new Error(
      'image_provider "hybrid" is a routing mode, not a model — name the model for this scene (minimax or openai)',
    );
  return raw;
}

/**
 * The provider of every scene, in scene order.
 *
 * `provider` is the film's resolved provider. Anything other than
 * "hybrid" gives every scene the same model (the historical behaviour,
 * cache keys unchanged). "hybrid" splits the film by the rules above.
 *
 * `overrides` are the project's own pins (`assets/images/scene-routes.yaml`
 * — the review loop records a rejected shot there). They lose to the
 * article's per-scene pin, which is the stronger statement.
 */
export function planSceneImageProviders(opts: {
  article: ParsedArticle;
  provider: ImageProviderName;
  policy?: HybridImagePolicy | undefined;
  overrides?: ReadonlyMap<number, ImageProviderName> | undefined;
  /** The film's style preset — a base model that cannot draw it sends
   *  the WHOLE film to the key model (one film, one media). */
  style?: string | undefined;
}): SceneImageRoute[] {
  const hybrid = opts.provider === "hybrid";
  const policy = hybrid ? (opts.policy ?? DEFAULT_HYBRID_POLICY) : null;
  const overrides = opts.overrides ?? new Map<number, ImageProviderName>();
  // The base model has to hold the film's style. image-01 cannot draw a
  // graphite film, so the base falls back to the key model for EVERY
  // scene: a film that reads as one film beats a cheap split.
  const styleLocked =
    policy !== null && !providerHonorsStyle(policy.base, opts.style);
  return opts.article.scenes.map((scene, i) => {
    const sceneNumber = i + 1;
    const override = sceneProviderOverride(scene);
    if (override !== undefined)
      return { sceneNumber, provider: override, reason: "override" };
    const pinned = overrides.get(sceneNumber);
    if (pinned !== undefined)
      return { sceneNumber, provider: pinned, reason: "override" };
    if (!policy)
      return { sceneNumber, provider: opts.provider, reason: "single" };
    if (styleLocked)
      return { sceneNumber, provider: policy.key, reason: "style-lock" };
    if (scene.key_shot === true)
      return { sceneNumber, provider: policy.key, reason: "key-shot" };
    if (sceneCharacterCount(scene) >= 2)
      return { sceneNumber, provider: policy.key, reason: "multi-character" };
    return { sceneNumber, provider: policy.base, reason: "base" };
  });
}

/** The scenes each provider serves — the review sheet and the impact
 *  table both show the split. */
export function groupRoutesByProvider(
  routes: readonly SceneImageRoute[],
): { provider: ImageProviderName; scenes: number[] }[] {
  const groups = new Map<ImageProviderName, number[]>();
  for (const route of routes) {
    const list = groups.get(route.provider) ?? [];
    list.push(route.sceneNumber);
    groups.set(route.provider, list);
  }
  return [...groups.entries()].map(([provider, scenes]) => ({
    provider,
    scenes,
  }));
}
