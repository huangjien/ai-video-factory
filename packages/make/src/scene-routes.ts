import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  isKnownImageProvider,
  type ImageProviderName,
} from "./image-provider.js";

/**
 * The project's per-scene model pins — `assets/images/scene-routes.yaml`.
 *
 * A hybrid film owns two models, so a shot can be moved to the key model
 * and stay there. The review loop writes the pin when the reviewer
 * rejects a shot (the cheap model already had its chance); an author can
 * edit or delete the file by hand.
 *
 * It is a separate file on purpose: `article.md` carries the STORY, and
 * the review loop must not rewrite the manuscript to record a routing
 * decision. The article's own per-scene `image_provider:` pin wins over
 * this file — the manuscript is the stronger statement.
 */

const SCHEMA = "scene-routes/1";

export function sceneRoutesPath(projectRoot: string): string {
  return path.join(projectRoot, "assets", "images", "scene-routes.yaml");
}

/** The pinned scenes — scene number → model. Empty when the file is
 *  absent or unreadable. */
export function readSceneRoutes(
  projectRoot: string,
): Map<number, ImageProviderName> {
  const out = new Map<number, ImageProviderName>();
  const file = sceneRoutesPath(projectRoot);
  if (!existsSync(file)) return out;
  try {
    const parsed = parseYaml(readFileSync(file, "utf8")) as {
      scenes?: Record<string, unknown>;
    } | null;
    for (const [key, value] of Object.entries(parsed?.scenes ?? {})) {
      const n = Number.parseInt(key.replace(/^scene[_-]/, ""), 10);
      if (!Number.isInteger(n)) continue;
      if (typeof value !== "string" || !isKnownImageProvider(value)) continue;
      if (value === "hybrid" || value === "none") continue;
      out.set(n, value);
    }
  } catch {
    /* unreadable pin file → no pins */
  }
  return out;
}

/** Pin one scene's model. Other pins are kept. */
export function writeSceneRoute(
  projectRoot: string,
  sceneNumber: number,
  provider: ImageProviderName,
): void {
  if (provider === "hybrid" || provider === "none")
    throw new Error(
      `scene-routes: ${provider} is not a model — name minimax, minimax-h3, cloudflare-minimax-h3 or openai`,
    );
  const file = sceneRoutesPath(projectRoot);
  const current = readSceneRoutes(projectRoot);
  current.set(sceneNumber, provider);
  const scenes = [...current.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([n, model]) => `  scene_${n}: ${model}`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    [`schema: ${SCHEMA}`, "scenes:", ...scenes, ""].join("\n"),
    "utf8",
  );
}
