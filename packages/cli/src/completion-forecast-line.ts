import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { parseArticleWithRecovery } from "@video/draft";
import { formatCompletionForecast } from "@video/shared";

function scenesTotalSec(scenes: unknown): number | null {
  if (!Array.isArray(scenes)) return null;
  let total = 0;
  let seen = false;
  for (const scene of scenes) {
    const duration = (scene as { duration?: unknown } | null)?.duration;
    if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
      total += duration;
      seen = true;
    }
  }
  return seen && total > 0 ? total : null;
}

/** Planned duration of a draft attempt (sum of scene durations in its
 *  markdown). Null when the markdown cannot be parsed or has no scenes. */
export function articleMarkdownDurationSec(markdown: string): number | null {
  try {
    const { article } = parseArticleWithRecovery(markdown);
    return scenesTotalSec(article.scenes);
  } catch {
    return null;
  }
}

/** Planned duration from the storyboard on disk. */
export function storyboardDurationSec(projectRoot: string): number | null {
  try {
    const text = readFileSync(
      path.join(projectRoot, "storyboard", "storyboard.yaml"),
      "utf8",
    );
    const parsed = parseYaml(text) as { scenes?: unknown };
    return scenesTotalSec(parsed.scenes);
  } catch {
    return null;
  }
}

/** Film duration for a project: storyboard.yaml first (after make it
 *  carries the TTS-synced scene lengths the rendered film has), then
 *  article.md's planned scene durations. Null when neither yields. */
export function projectDurationSec(projectRoot: string): number | null {
  const fromStoryboard = storyboardDurationSec(projectRoot);
  if (fromStoryboard !== null) return fromStoryboard;
  try {
    return articleMarkdownDurationSec(
      readFileSync(path.join(projectRoot, "article.md"), "utf8"),
    );
  } catch {
    return null;
  }
}

/** The shared one-line completion forecast (2026-12-24 视频号 curve),
 *  prefixed for gate/final output. Null when the duration is unusable. */
export function forecastLine(durationSec: number | null): string | null {
  if (durationSec === null) return null;
  const line = formatCompletionForecast(durationSec);
  return line === null ? null : `forecast: ${line}`;
}
