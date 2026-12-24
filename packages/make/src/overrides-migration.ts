/**
 * The overrides migration (PR 08): rewrite a legacy overrides document
 * so its keys follow the SCENE, not the position.
 *
 * The legacy document is keyed by the storyboard's positional id
 * (`scene-01` is the first scene). After the author swapped two scenes
 * the first scene's duration and animation landed on the other scene.
 * The new key is the ARTICLE's scene id — the id that travels with the
 * scene's content.
 *
 * The migration resolves each legacy key by CONTENT: the storyboard
 * that was in place when the override was extracted still says what the
 * scene at that position said, and the article scene with the same
 * narration is the scene the override belongs to. A key whose scene
 * cannot be identified is NOT guessed — it keeps its legacy key (the old
 * read path still applies it) and is listed for human review.
 */

import { parse as parseYaml } from "yaml";
import { OVERRIDES_SCHEMA, type StoryboardOverrides } from "@video/media";
import type { ParsedArticle } from "@video/draft";
import { isLegacySceneKey } from "./storyboard-overrides.js";

export interface MigrationEntry {
  /** The legacy positional key. */
  from: string;
  /** The article's scene id the key moves to. */
  to: string;
  /** The fields the override carries. */
  fields: string[];
  /** True when the previous storyboard confirmed the scene's content. */
  verified: boolean;
}

export interface StoryboardMigrationPlan {
  /** The rewritten document. */
  doc: StoryboardOverrides;
  /** Every key that moved. */
  mapping: MigrationEntry[];
  /** Legacy keys whose owner could not be identified — human review. */
  unresolved: string[];
}

type SceneDoc = { scenes?: Record<string, unknown>[] };

function parseScenes(text: string | null): Record<string, unknown>[] {
  if (text === null || text.trim() === "") return [];
  try {
    const doc = parseYaml(text) as SceneDoc;
    return doc.scenes ?? [];
  } catch {
    return [];
  }
}

function narrationOf(scene: Record<string, unknown> | undefined): string {
  if (scene === undefined) return "";
  const narration = scene["narration"];
  if (narration === null || typeof narration !== "object") return "";
  const text = (narration as { text?: unknown }).text;
  return typeof text === "string" ? text.trim() : "";
}

/**
 * Plan the migration — read-only. Nothing is written; the caller
 * decides whether to apply.
 */
export function planOverridesMigration(opts: {
  article: ParsedArticle;
  existing: StoryboardOverrides | null;
  /** The storyboard that was in place when the overrides were written. */
  previousStoryboardText: string | null;
  /** The storyboard on disk now. */
  currentStoryboardText: string | null;
}): StoryboardMigrationPlan {
  const doc: StoryboardOverrides = {
    schema: OVERRIDES_SCHEMA,
    scenes: {},
  };
  const mapping: MigrationEntry[] = [];
  const unresolved: string[] = [];
  const existing = opts.existing;
  if (existing === null) return { doc, mapping, unresolved };
  const previous = parseScenes(opts.previousStoryboardText);
  const current = parseScenes(opts.currentStoryboardText);
  // The article scene whose narration says the same thing — that is the
  // scene a legacy positional key meant.
  const ownerByNarration = new Map<string, string>();
  for (const scene of opts.article.scenes) {
    ownerByNarration.set(scene.narration.trim(), scene.id);
  }
  // The storyboard's own scene id → the article's scene id. The
  // overrides are keyed by the article's id, so a reader that only has
  // the storyboard needs this map (PR 08).
  const sceneIds: Record<string, string> = {};
  current.forEach((scene, index) => {
    const storyboardId = scene["id"];
    if (typeof storyboardId !== "string") return;
    const owner =
      ownerByNarration.get(narrationOf(scene)) ??
      opts.article.scenes[index]?.id;
    if (owner !== undefined) sceneIds[storyboardId] = owner;
  });
  for (const [key, value] of Object.entries(existing.scenes)) {
    if (!isLegacySceneKey(key)) {
      doc.scenes[key] = value;
      continue;
    }
    const index = Number(key.slice("scene-".length)) - 1;
    const prevScene = previous[index];
    const narration = narrationOf(prevScene ?? current[index]);
    const owner =
      narration === "" ? undefined : ownerByNarration.get(narration);
    if (owner === undefined) {
      // The content does not name the scene (the storyboard may still
      // hold a placeholder). The position is the only evidence left —
      // migrate it, but say that a human must confirm it.
      const positional = opts.article.scenes[index]?.id;
      if (positional === undefined) {
        // Nothing to migrate onto — keep the legacy key (the old read
        // path still applies it) and say so.
        unresolved.push(key);
        doc.scenes[key] = value;
        continue;
      }
      unresolved.push(key);
      doc.scenes[positional] = value;
      mapping.push({
        from: key,
        to: positional,
        fields: Object.keys(value),
        verified: false,
      });
      continue;
    }
    doc.scenes[owner] = value;
    mapping.push({
      from: key,
      to: owner,
      fields: Object.keys(value),
      verified: prevScene !== undefined,
    });
  }
  if (Object.keys(sceneIds).length > 0) doc.sceneIds = sceneIds;
  return { doc, mapping, unresolved };
}
