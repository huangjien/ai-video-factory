import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ChatMessage, Provider } from "@video/llm";
import { loadPrompt } from "@video/prompts";
import { extractBrief } from "./image-prompt.js";

/**
 * Beat planning for scene clips — the multi-segment counterpart of
 * `clip-prompt.ts`.
 *
 * A scene's AI clip is not one generation: segments longer than ~9s
 * drift toward photoreal (2026-12-03 probe matrix, see
 * `VideoRequest.firstFrameImageUrl` in @video/media-generators). So a
 * scene of N seconds becomes ceil(N/6) short clips, each re-anchored to
 * the same keyframe, each animating ONE beat. `planSceneBeats` asks the
 * text provider for those beat lines (`prompts/draft-clip-beats.md`),
 * cached on a content hash so re-runs are free.
 *
 * Cache layout:
 *   <projectRoot>/assets/images/.clip-beats-cache/<hash>.json
 *                  {beats, model, generatedAt}
 */

/** One clip covers ~6s (the image-to-video sweet spot; H3 accepts 4-15).
 *  A 33s scene becomes 6 beats, a 16s scene 3. */
export const SECONDS_PER_BEAT = 6;

/** Hard cap per scene — bounds the spend of a 44s scene. */
export const MAX_BEATS_PER_SCENE = 8;

const SYSTEM_PROMPT = loadPrompt("draft-clip-beats");

/** Bumped when the beat-planner prompt or parsing changes contract. */
export const BEATS_PROMPT_REVISION = "1";

export interface SceneBeatsInput {
  /** The finished frame's six-line brief (`scene_N.prompt.txt`). */
  brief: string;
  /** Planned scene length in seconds — the beats must cover it. */
  durationSec: number;
  narration?: string | undefined;
}

export interface SceneBeats {
  beats: string[];
  model: string;
  cacheHit: boolean;
}

export function beatCountFor(durationSec: number): number {
  const seconds =
    Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  if (seconds === 0) return 3;
  return Math.max(
    3,
    Math.min(MAX_BEATS_PER_SCENE, Math.ceil(seconds / SECONDS_PER_BEAT)),
  );
}

export function buildBeatsMessages(input: SceneBeatsInput): ChatMessage[] {
  const count = beatCountFor(input.durationSec);
  const user = [
    `Scene length: ${Math.round(input.durationSec)}s — plan exactly ${count} beats.`,
    input.narration && input.narration.trim() !== ""
      ? `Narration (context for what the action means): ${input.narration.slice(0, 300)}`
      : null,
    "The scene's brief:",
    input.brief.trim(),
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: user },
  ];
}

function parseBeats(content: string, expected: number): string[] {
  const text = extractBrief(content);
  const beats = text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").trim())
    .filter((line) => line.length > 0);
  // Clamp: too few beats under-covers the scene; too many overspends.
  if (beats.length < expected) return [];
  return beats.slice(0, expected);
}

/** Plan the beats for one scene. Cached on a content hash (brief +
 * duration + template revision). Throws when the planner returns fewer
 * usable beats than the scene needs — the caller falls back to
 * repeating the brief's own action. */
export async function planSceneBeats(
  input: SceneBeatsInput,
  provider: Provider,
  projectRoot: string,
): Promise<SceneBeats> {
  const expected = beatCountFor(input.durationSec);
  const cacheKey = createHash("sha256");
  cacheKey.update(input.brief.trim());
  cacheKey.update("|");
  cacheKey.update(String(expected));
  cacheKey.update("|");
  cacheKey.update(input.narration?.slice(0, 300) ?? "");
  cacheKey.update("|");
  cacheKey.update(BEATS_PROMPT_REVISION);
  const key = cacheKey.digest("hex").slice(0, 16);
  const cachePath = path.join(
    projectRoot,
    "assets",
    "images",
    ".clip-beats-cache",
    `${key}.json`,
  );
  if (existsSync(cachePath)) {
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed = JSON.parse(raw) as { beats?: unknown; model?: string };
      if (
        Array.isArray(parsed.beats) &&
        parsed.beats.length > 0 &&
        parsed.beats.every((b) => typeof b === "string" && b.trim() !== "")
      ) {
        return {
          beats: parsed.beats as string[],
          model: typeof parsed.model === "string" ? parsed.model : "unknown",
          cacheHit: true,
        };
      }
    } catch {
      // fall through to re-planning
    }
  }

  const res = await provider.chat({
    messages: buildBeatsMessages(input),
    temperature: 0.4,
  });
  const beats = parseBeats(res.content, expected);
  if (beats.length === 0) {
    throw new Error("beat planning returned no usable beats");
  }
  const model = "planned-via-llm";
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(
    cachePath,
    JSON.stringify({ beats, model, generatedAt: new Date().toISOString() }),
    "utf8",
  );
  return { beats, model, cacheHit: false };
}
