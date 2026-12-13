/**
 * Storyboard overrides (PR 08): the file that separates HUMAN author
 * inputs from the GENERATED timeline.
 *
 * `storyboard/overrides.yaml` is keyed by stable scene ID and holds the
 * fields a human may set by hand — timeline duration, motion plan
 * (animations/transition), layout props (kenBurnsScale, fit), and
 * footage bindings (a clip path under assets/video or assets/ai-video).
 * Everything else in storyboard.yaml is derived from article.md +
 * resolved media and regenerates freely.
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
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";

export const OVERRIDES_FILE = "overrides.yaml";
export const OVERRIDES_SCHEMA = "storyboard-overrides/1";

/** Scene-level fields a human may override. */
const SCENE_FIELDS = ["duration", "animations", "transition"] as const;
/** visual.props fields a human may override (footage src included). */
const PROP_FIELDS = ["kenBurnsScale", "fit"] as const;

export interface StoryboardOverrides {
  schema: string;
  scenes: Record<string, Record<string, unknown>>;
}

export function overridesPath(projectRoot: string): string {
  return path.join(projectRoot, "storyboard", OVERRIDES_FILE);
}

/** Load overrides.yaml; null when absent or unparseable. */
export function loadStoryboardOverrides(
  projectRoot: string,
): StoryboardOverrides | null {
  const file = overridesPath(projectRoot);
  if (!existsSync(file)) return null;
  try {
    const parsed = parseYaml(readFileSync(file, "utf8")) as {
      schema?: string;
      scenes?: Record<string, Record<string, unknown>>;
    };
    if (!parsed || typeof parsed !== "object" || !parsed.scenes) return null;
    return {
      schema:
        typeof parsed.schema === "string" ? parsed.schema : OVERRIDES_SCHEMA,
      scenes: parsed.scenes,
    };
  } catch {
    return null;
  }
}

/** Is this visual.props.src a FOOTAGE binding (human-owned) rather than a
 *  resolved image (generated)? Footage lives under assets/video or
 *  assets/ai-video — the same convention sceneClipPath uses. */
function isFootageSrc(src: unknown): boolean {
  return (
    typeof src === "string" &&
    (src.includes("/assets/video/") ||
      src.includes("/assets/ai-video/") ||
      src.startsWith("assets/video/") ||
      src.startsWith("assets/ai-video/"))
  );
}

/**
 * Diff a hand-edited storyboard against the fresh derivation, per scene
 * ID, over the HUMAN-owned fields. Returns the overrides document to
 * write plus the per-field trail for the sync notes. Fields the
 * derivation also produces are NOT extracted (they regenerate); a field
 * that differs AND already has an override is a CONFLICT — the override
 * wins and the trail says so.
 */
export function extractOverrides(
  prev: { scenes?: Array<Record<string, unknown>> },
  derived: { scenes?: Array<Record<string, unknown>> },
  existing: StoryboardOverrides | null,
): {
  doc: StoryboardOverrides;
  extracted: string[];
  conflicted: string[];
  changed: boolean;
} {
  const doc: StoryboardOverrides = {
    schema: OVERRIDES_SCHEMA,
    scenes: existing ? structuredClone(existing.scenes) : {},
  };
  const extracted: string[] = [];
  const conflicted: string[] = [];
  const derivedById = new Map<string, Record<string, unknown>>();
  for (const s of derived.scenes ?? []) {
    if (typeof s["id"] === "string") derivedById.set(s["id"] as string, s);
  }
  for (const scene of prev.scenes ?? []) {
    const id = scene["id"];
    if (typeof id !== "string") continue;
    const base = derivedById.get(id);
    if (base === undefined) continue; // scene the derivation dropped — leave to notes
    const into: Record<string, unknown> = doc.scenes[id] ?? {};

    // GENERATED scene fields — never extracted (they regenerate).
    const generatedScene = new Set(["id", "narration", "captions"]);
    for (const [field, prevV] of Object.entries(scene)) {
      if (field === "visual" || generatedScene.has(field)) continue;
      const derivedV = base[field];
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
        conflicted.push(`${id}.${field}`);
        continue; // the author's override wins
      }
      if (existingV === undefined) {
        into[field] = prevV;
        extracted.push(`${id}.${field}`);
      }
    }

    const prevProps: Record<string, unknown> | undefined = (
      scene["visual"] as { props?: Record<string, unknown> } | undefined
    )?.props;
    const baseProps: Record<string, unknown> | undefined = (
      base["visual"] as { props?: Record<string, unknown> } | undefined
    )?.props;
    if (prevProps && baseProps) {
      const intoProps: Record<string, unknown> = ((into["visual"] as
        { props?: Record<string, unknown> } | undefined) ?? {}) as Record<
        string,
        unknown
      >;
      // GENERATED visual props — never extracted. `text` is the title
      // text (from the caption), `props` guards against nesting churn.
      const generatedProps = new Set([
        "src",
        "textOverlaySrc",
        "text",
        "props",
      ]);
      for (const [field, prevV] of Object.entries(prevProps)) {
        if (generatedProps.has(field)) continue;
        const derivedV = baseProps[field];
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
          conflicted.push(`${id}.visual.props.${field}`);
          continue;
        }
        if (existingV === undefined) {
          intoProps[field] = prevV;
          extracted.push(`${id}.visual.props.${field}`);
        }
      }
      for (const field of PROP_FIELDS) {
        const prevV = prevProps[field];
        const derivedV = baseProps[field];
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
          conflicted.push(`${id}.visual.props.${field}`);
          continue;
        }
        if (existingV === undefined) {
          intoProps[field] = prevV;
          extracted.push(`${id}.visual.props.${field}`);
        }
      }
      // Footage binding: a clip src is human-owned even though image src
      // is generated — the clip was placed by hand or by footage planning.
      const prevSrc = prevProps["src"];
      const baseSrc = baseProps["src"];
      if (
        typeof prevSrc === "string" &&
        isFootageSrc(prevSrc) &&
        JSON.stringify(prevSrc) !== JSON.stringify(baseSrc)
      ) {
        const existingSrc = intoProps["src"];
        if (existingSrc === undefined) {
          intoProps["src"] = prevSrc;
          extracted.push(`${id}.visual.props.src (footage)`);
        } else if (JSON.stringify(existingSrc) !== JSON.stringify(prevSrc)) {
          conflicted.push(`${id}.visual.props.src (footage)`);
        }
      }
      if (Object.keys(intoProps).length > 0)
        into["visual"] = { props: intoProps };
    }

    if (Object.keys(into).length > 0) doc.scenes[id] = into;
  }
  return { doc, extracted, conflicted, changed: extracted.length > 0 };
}

/** Deep-merge overrides onto the derived document, per scene ID. Unknown
 *  override fields are applied verbatim — never silently dropped. */
export function applyOverrides(
  derived: { scenes?: Array<Record<string, unknown>> },
  overrides: StoryboardOverrides,
): number {
  let applied = 0;
  for (const scene of derived.scenes ?? []) {
    const id = scene["id"];
    if (typeof id !== "string") continue;
    const o = overrides.scenes[id];
    if (o === undefined) continue;
    for (const [k, v] of Object.entries(o)) {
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
  }
  return applied;
}

/** Serialize overrides for writing. */
export function serializeOverrides(doc: StoryboardOverrides): string {
  return yamlStringify(doc);
}
