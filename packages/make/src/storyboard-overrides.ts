/**
 * Storyboard overrides (PR 08): the file that separates HUMAN author
 * inputs from the GENERATED timeline.
 *
 * `storyboard/overrides.yaml` is keyed by the ARTICLE's scene id — the
 * id that travels with the scene's content when the author reorders
 * scenes — and holds the fields a human may set by hand: timeline
 * duration, motion plan (animations/transition), layout props
 * (kenBurnsScale, fit), and footage bindings (a clip path under
 * assets/video or assets/ai-video). Everything else in storyboard.yaml
 * is derived from article.md + resolved media and regenerates freely.
 *
 * Ownership table (the one place it is written down):
 *   HUMAN (override-able)     duration, animations, transition,
 *                             visual.props.kenBurnsScale / .fit,
 *                             visual.props.src when it is a footage clip
 *   GENERATED (regenerate)    component, captions, narration,
 *                             visual.props.textOverlaySrc,
 *                             visual.props.src (image bindings)
 *
 * A hand-edit to a generated field is still EXTRACTED (backed up, listed
 * in the sync notes) rather than silently dropped — the sync may be
 * wrong about ownership, and a human picked that field deliberately.
 * Schema was touched only after the caller inventory (plan §PR 08).
 *
 * The KEY changed with PR 08: the document used to be keyed by the
 * storyboard's own positional id (`scene-01` is the first scene), so an
 * override followed the POSITION. After the author swapped two scenes
 * the first scene's duration and animation landed on the other scene
 * (measured on 《仙人掌》: 13.28 s and `title-entrance` moved to
 * scene_2). The article's scene id travels with the content, so it is
 * the key now. Old documents keep working through the legacy read path
 * (`video storyboard migrate` rewrites them).
 */

import { OVERRIDES_SCHEMA, type StoryboardOverrides } from "@video/media";
import { stringify as yamlStringify } from "yaml";

/** Is this visual.props.src a FOOTAGE binding (human-owned) rather than a
 *  resolved image (generated)? Footage lives under assets/video or
 *  assets/ai-video — the same convention sceneClipPath uses. */
export function isFootageSrc(src: unknown): boolean {
  return (
    typeof src === "string" &&
    (src.includes("/assets/video/") ||
      src.includes("/assets/ai-video/") ||
      src.startsWith("assets/video/") ||
      src.startsWith("assets/ai-video/"))
  );
}

/** The legacy positional key of a scene index — the key the overrides
 *  document used before PR 08 (`scene-01` is the first scene). */
export function legacySceneKey(index: number): string {
  return `scene-${String(index + 1).padStart(2, "0")}`;
}

/** Is this key one of the legacy positional keys? */
export function isLegacySceneKey(key: string): boolean {
  return /^scene-\d+$/.test(key);
}

/** The narration text of a storyboard scene, trimmed — the content a
 *  scene keeps when the author reorders the scenes around it. */
function narrationOf(scene: Record<string, unknown>): string {
  const narration = scene["narration"];
  if (narration === null || typeof narration !== "object") return "";
  const text = (narration as { text?: unknown }).text;
  return typeof text === "string" ? text.trim() : "";
}

/**
 * Which derived scene a hand-edited scene belongs to.
 *
 * The derived document comes from the article, so a derived scene's
 * narration identifies the article scene it came from. Matching on the
 * CONTENT (not the position) is what keeps an override with its scene
 * when the author swaps two scenes.
 */
function matchDerivedIndex(
  prev: Record<string, unknown>,
  derived: readonly Record<string, unknown>[],
  fallback: number,
): number {
  const text = narrationOf(prev);
  if (text === "") return fallback;
  for (let i = 0; i < derived.length; i++) {
    if (narrationOf(derived[i]!) === text) return i;
  }
  return fallback;
}

/**
 * Diff a hand-edited storyboard against the fresh derivation, per scene
 * ID, over the HUMAN-owned fields. Returns the overrides document to
 * write plus the per-field trail for the sync notes. Fields the
 * derivation also produces are NOT extracted (they regenerate); a field
 * that differs AND already has an override is a CONFLICT — the override
 * wins and the trail says so.
 *
 * The document is keyed by the ARTICLE's scene id (`articleIds[derived
 * index]`) — the id that travels with the scene when the author
 * reorders scenes. `articleIds` empty ⇒ the legacy positional keys.
 */
export function extractOverrides(
  prev: { scenes?: Array<Record<string, unknown>> },
  derived: { scenes?: Array<Record<string, unknown>> },
  existing: StoryboardOverrides | null,
  resolvedDurations: Readonly<Record<string, number>>,
  articleIds: readonly string[] = [],
): {
  doc: StoryboardOverrides;
  extracted: string[];
  conflicted: string[];
  changed: boolean;
} {
  const extracted: string[] = [];
  const conflicted: string[] = [];
  const derivedScenes = derived.scenes ?? [];
  /** The override owner of a derived index — the article's scene id, or
   *  the legacy positional key when the article ids are unknown. */
  const ownerOf = (derivedIndex: number): string =>
    articleIds[derivedIndex] ?? legacySceneKey(derivedIndex);
  // The stored overrides, in the NEW key space. A legacy positional key
  // follows its scene by CONTENT: the hand-edited storyboard still says
  // which scene the author meant, and that is what the key must follow.
  // A legacy key whose scene matches nothing keeps its old key — the old
  // read path applies it positionally, and `video storyboard migrate`
  // lists it for human review.
  const stored = new Map<string, Record<string, unknown>>();
  for (const [key, value] of Object.entries(existing?.scenes ?? {})) {
    if (!isLegacySceneKey(key)) {
      stored.set(key, value);
      continue;
    }
    const index = Number(key.slice("scene-".length)) - 1;
    const prevScene = prev.scenes?.[index];
    const derivedIndex =
      prevScene === undefined
        ? index
        : matchDerivedIndex(prevScene, derivedScenes, index);
    stored.set(ownerOf(derivedIndex), value);
  }
  const doc: StoryboardOverrides = {
    schema: OVERRIDES_SCHEMA,
    scenes: Object.fromEntries(stored),
  };
  // The storyboard's own scene id → the article's scene id. The
  // overrides are keyed by the article's id, so a reader that only has
  // the storyboard needs this map to find the right entry (PR 08).
  const sceneIds: Record<string, string> = {};
  derivedScenes.forEach((scene, index) => {
    const storyboardId = scene["id"];
    const articleId = articleIds[index];
    if (typeof storyboardId === "string" && articleId !== undefined) {
      sceneIds[storyboardId] = articleId;
    }
  });
  if (Object.keys(sceneIds).length > 0) doc.sceneIds = sceneIds;
  (prev.scenes ?? []).forEach((scene, prevIndex) => {
    const id = scene["id"];
    if (typeof id !== "string") return;
    const derivedIndex = matchDerivedIndex(scene, derivedScenes, prevIndex);
    const base = derivedScenes[derivedIndex];
    if (base === undefined) return; // scene the derivation dropped — leave to notes
    const owner = ownerOf(derivedIndex);
    const into: Record<string, unknown> = doc.scenes[owner] ?? {};

    // GENERATED scene fields — never extracted (they regenerate).
    const generatedScene = new Set(["id", "narration", "captions"]);
    for (const [field, prevV] of Object.entries(scene)) {
      if (field === "visual" || generatedScene.has(field)) continue;
      const lastDuration =
        field === "duration" ? resolvedDurations[id] : undefined;
      const derivedV = lastDuration ?? base[field];
      if (
        prevV === undefined ||
        JSON.stringify(prevV) === JSON.stringify(derivedV)
      ) {
        continue;
      }
      const existingV = into[field];
      if (
        existingV !== undefined &&
        JSON.stringify(existingV) !== JSON.stringify(prevV)
      ) {
        // A rendered baseline proves the editor changed the duration after
        // the prior build, including when a legacy run captured measured audio.
        if (lastDuration !== undefined && typeof prevV === "number") {
          into[field] = prevV;
          extracted.push(`${owner}.${field}`);
          continue;
        }
        conflicted.push(`${owner}.${field}`);
        continue; // the author's override wins
      }
      if (existingV === undefined) {
        into[field] = prevV;
        extracted.push(`${owner}.${field}`);
      }
    }

    const prevProps: Record<string, unknown> | undefined = (
      scene["visual"] as { props?: Record<string, unknown> } | undefined
    )?.props;
    const baseProps: Record<string, unknown> | undefined = (
      base["visual"] as { props?: Record<string, unknown> } | undefined
    )?.props;
    if (prevProps) {
      const intoProps: Record<string, unknown> | undefined =
        (into["visual"] as { props?: Record<string, unknown> } | undefined)
          ?.props ?? {};
      // GENERATED visual props — never extracted. `text` is the title
      // text (from the caption), `bullets` is the title-card small line
      // mined from the narration by the derivation (2026-12-30: without
      // this entry, an upstream change to the bullets rule could never
      // reach an existing project — the stale value kept re-extracting
      // itself as a hand edit), `props` guards against nesting churn.
      const generatedProps = new Set([
        "src",
        "textOverlaySrc",
        "text",
        "bullets",
        "props",
      ]);
      for (const [field, prevV] of Object.entries(prevProps)) {
        if (generatedProps.has(field)) continue;
        const derivedV = baseProps?.[field];
        if (
          prevV === undefined ||
          JSON.stringify(prevV) === JSON.stringify(derivedV)
        ) {
          continue;
        }
        const existingV = intoProps[field];
        if (
          existingV !== undefined &&
          JSON.stringify(existingV) !== JSON.stringify(prevV)
        ) {
          conflicted.push(`${owner}.visual.props.${field}`);
          continue;
        }
        if (existingV === undefined) {
          intoProps[field] = prevV;
          extracted.push(`${owner}.visual.props.${field}`);
        }
      }
      // Footage binding: a clip src is human-owned even though image src
      // is generated — the clip was placed by hand or by footage planning.
      const prevSrc = prevProps["src"];
      const baseSrc = baseProps?.["src"];
      if (
        typeof prevSrc === "string" &&
        isFootageSrc(prevSrc) &&
        JSON.stringify(prevSrc) !== JSON.stringify(baseSrc)
      ) {
        const existingSrc = intoProps["src"];
        if (existingSrc === undefined) {
          intoProps["src"] = prevSrc;
          extracted.push(`${owner}.visual.props.src (footage)`);
        } else if (JSON.stringify(existingSrc) !== JSON.stringify(prevSrc)) {
          conflicted.push(`${owner}.visual.props.src (footage)`);
        }
      }
      if (Object.keys(intoProps).length > 0)
        into["visual"] = { props: intoProps };
    }

    if (Object.keys(into).length > 0) doc.scenes[owner] = into;
  });
  // The document changed when a field was extracted OR when the keys
  // changed (the legacy positional keys become the article's ids).
  const rekeyed =
    existing !== null &&
    Object.keys(existing.scenes).some((key) => doc.scenes[key] === undefined);
  return {
    doc,
    extracted,
    conflicted,
    changed: extracted.length > 0 || rekeyed,
  };
}

/** Deep-merge overrides onto the derived document, per scene ID. Unknown
 *  override fields are applied verbatim — never silently dropped.
 *
 *  The lookup follows the document's key space: the article's scene id
 *  first, then the legacy positional key (old projects still carry
 *  those, and they keep their old binding through the legacy read
 *  path until `video storyboard migrate` rewrites them). */
export function applyOverrides(
  derived: { scenes?: Array<Record<string, unknown>> },
  overrides: StoryboardOverrides,
  resolvedDurationIds: ReadonlySet<string> = new Set(),
  articleIds: readonly string[] = [],
): number {
  let applied = 0;
  (derived.scenes ?? []).forEach((scene, index) => {
    const id = scene["id"];
    if (typeof id !== "string") return;
    const articleId = articleIds[index];
    // The document's own map first (the article's id for this storyboard
    // scene), then the ids the caller knows, then the legacy positional
    // key (documents written before PR 08).
    const mappedId = overrides.sceneIds?.[id];
    const o =
      (mappedId === undefined ? undefined : overrides.scenes[mappedId]) ??
      (articleId === undefined ? undefined : overrides.scenes[articleId]) ??
      overrides.scenes[legacySceneKey(index)];
    if (o === undefined) return;
    for (const [k, v] of Object.entries(o)) {
      if (k === "duration" && resolvedDurationIds.has(id)) continue;
      if (k === "visual" && v && typeof v === "object") {
        const vp = (v as { props?: Record<string, unknown> }).props ?? {};
        const vis =
          (scene["visual"] as
            { props?: Record<string, unknown> } | undefined) ?? {};
        const props =
          (vis["props"] as Record<string, unknown> | undefined) ?? {};
        for (const [pk, pv] of Object.entries(vp)) {
          props[pk] = pv;
          applied += 1;
        }
        vis["props"] = props;
        scene["visual"] = vis;
        continue;
      }
      scene[k] = v;
      applied += 1;
    }
  });
  return applied;
}

/** Serialize overrides for writing. */
export function serializeOverrides(doc: StoryboardOverrides): string {
  return yamlStringify(doc);
}
