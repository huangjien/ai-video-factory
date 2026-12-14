import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export const OVERRIDES_SCHEMA = "storyboard-overrides/2";

export interface StoryboardOverrides {
  schema: string;
  /** The storyboard's own scene id → the ARTICLE's scene id.
   *
   *  The overrides are keyed by the article's scene id: that id travels
   *  with the scene's content when the author reorders scenes, while
   *  the storyboard's ids are positional (`scene-01` is the first
   *  scene) and follow the POSITION (PR 08). This map is how a reader
   *  that only knows the storyboard finds the right entry. */
  sceneIds?: Record<string, string>;
  scenes: Record<string, Record<string, unknown>>;
}

/** The override entry of a storyboard scene — by the article's scene id
 *  when the document says which one that is, else by the storyboard's
 *  own id (documents written before PR 08). */
export function overrideForScene(
  overrides: StoryboardOverrides | null,
  storyboardSceneId: string,
): Record<string, unknown> | undefined {
  if (overrides === null) return undefined;
  const articleId = overrides.sceneIds?.[storyboardSceneId];
  if (articleId !== undefined) {
    const entry = overrides.scenes[articleId];
    if (entry !== undefined) return entry;
  }
  return overrides.scenes[storyboardSceneId];
}

export function overridesPath(projectRoot: string): string {
  return path.join(projectRoot, "storyboard", "overrides.yaml");
}

function resolvedDurationsPath(projectRoot: string): string {
  return path.join(projectRoot, "storyboard", ".resolved-durations.json");
}

export async function writeResolvedDurations(
  projectRoot: string,
  durations: Record<string, number>,
): Promise<void> {
  await writeFile(
    resolvedDurationsPath(projectRoot),
    JSON.stringify(durations),
    "utf8",
  );
}

export async function readResolvedDurations(
  projectRoot: string,
): Promise<Record<string, number>> {
  try {
    const stored: unknown = JSON.parse(
      await readFile(resolvedDurationsPath(projectRoot), "utf8"),
    );
    return Object.fromEntries(
      Object.entries(stored ?? {}).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

export function loadStoryboardOverrides(
  projectRoot: string,
): StoryboardOverrides | null {
  try {
    const text = readFileSync(overridesPath(projectRoot), "utf8");
    const doc = parseYaml(text) as Partial<StoryboardOverrides> | null;
    if (
      !doc?.scenes ||
      typeof doc.scenes !== "object" ||
      Array.isArray(doc.scenes)
    )
      return null;
    return {
      schema: typeof doc.schema === "string" ? doc.schema : OVERRIDES_SCHEMA,
      ...(doc.sceneIds !== null &&
      typeof doc.sceneIds === "object" &&
      !Array.isArray(doc.sceneIds)
        ? { sceneIds: doc.sceneIds as Record<string, string> }
        : {}),
      scenes: doc.scenes,
    };
  } catch {
    return null;
  }
}
