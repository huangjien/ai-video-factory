import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ChatMessage, Provider } from "@video/llm";
import { loadPrompt } from "@video/prompts";
import { extractBrief } from "./image-prompt.js";

/**
 * Image-to-video (clip) prompt expansion — the footage counterpart of
 * `image-prompt.ts`.
 *
 * The per-scene clip prompt describes only what MOVES from a scene's
 * finished keyframe: the keyframe is generated first and sent to a video
 * model as the first frame, so the clip prompt anchors to that frame's own
 * prompt (`scene_N.prompt.txt`) instead of re-inventing the subject.
 *
 * `expandSceneClipPrompt` rewrites the scene facts into the fixed six-line
 * clip structure — subject, timed action, scene & light, camera, style,
 * negative (see `prompts/draft-clip-prompt.md`). It is a cheap LLM call,
 * cached on a content hash so re-runs are free, and written to an
 * auditable sidecar.
 *
 * Cache layout:
 *   <projectRoot>/assets/images/.clip-prompt-cache/<hash>.json
 *                  {prompt, model, generatedAt}
 *   <projectRoot>/assets/images/scene_<N>.clip.prompt.txt
 */

/** Ceiling on the WHOLE clip prompt. The consumer is an external
 * image-to-video model whose prompt fields commonly accept ~1000+
 * characters; 1200 keeps the six labelled lines complete while leaving
 * headroom under every provider seen so far. */
const MAX_CLIP_PROMPT_CHARS = 1200;

/** Bumped whenever the clip prompt template or this module's assembly
 * changes in a way that should invalidate cached clip prompts on disk.
 * v1 — initial six-line structure (subject / timed action / scene & light /
 * camera / style / negative), first frame treated as fixed. */
export const CLIP_PROMPT_REVISION = "1";

/** Clip length used when the scene has no planned duration (no synced
 * storyboard yet). Image-to-video providers default to ~5s clips. */
const DEFAULT_CLIP_SECONDS = 5;

/** Body lives in `packages/prompts/prompts/draft-clip-prompt.md` — edit it
 * there. */
const SYSTEM_PROMPT = loadPrompt("draft-clip-prompt");

export interface ClipPromptSceneInput {
  id: string;
  visual: string;
  caption?: string | undefined;
  narration?: string | undefined;
}

export interface ClipPromptOptions {
  /** Planned length of the scene's clip in seconds. The action timeline
   * must fill exactly this long, so it is part of the cache key. */
  durationSec: number;
  /** The finished still frame's own prompt (the `scene_N.prompt.txt`
   * content). The clip prompt's subject, style and light are anchored to
   * it, so it is part of the cache key: a regenerated frame invalidates
   * the clip prompt. */
  framePrompt: string;
}

function clipSeconds(durationSec: number): number {
  return Number.isFinite(durationSec) && durationSec > 0
    ? Math.max(1, Math.round(durationSec))
    : DEFAULT_CLIP_SECONDS;
}

export function buildClipPromptMessages(
  scene: ClipPromptSceneInput,
  opts: ClipPromptOptions,
): ChatMessage[] {
  const seconds = clipSeconds(opts.durationSec);
  const user = [
    `Scene ID: ${scene.id}`,
    `Clip length: ${seconds}s`,
    scene.caption !== undefined && scene.caption.trim() !== ""
      ? `Caption (on-screen text — it must stay readable and still): ${scene.caption}`
      : null,
    scene.visual.trim() !== "" ? `Visual direction: ${scene.visual}` : null,
    scene.narration !== undefined && scene.narration.trim() !== ""
      ? `Narration: ${scene.narration.slice(0, 200)}`
      : null,
    "The finished frame's prompt (this frame is already generated and is the FIXED first frame):",
    opts.framePrompt.trim(),
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: user },
  ];
}

export interface ExpandedClipPrompt {
  prompt: string;
  model: string;
  cacheHit: boolean;
}

export async function expandSceneClipPrompt(
  scene: ClipPromptSceneInput,
  provider: Provider,
  projectRoot: string,
  sceneNumber: number,
  opts: ClipPromptOptions,
): Promise<ExpandedClipPrompt> {
  const seconds = clipSeconds(opts.durationSec);
  const cacheKey = createHash("sha256");
  cacheKey.update(scene.visual ?? "");
  cacheKey.update("|");
  cacheKey.update(scene.caption ?? "");
  cacheKey.update("|");
  cacheKey.update((scene.narration ?? "").slice(0, 200));
  cacheKey.update("|");
  cacheKey.update(String(seconds));
  cacheKey.update("|");
  // The frame prompt is the anchor: a regenerated keyframe must invalidate
  // the clip prompt written against the old frame.
  cacheKey.update(opts.framePrompt.trim());
  cacheKey.update("|");
  cacheKey.update(CLIP_PROMPT_REVISION);
  const key = cacheKey.digest("hex").slice(0, 16);

  const cachePath = path.join(
    projectRoot,
    "assets",
    "images",
    ".clip-prompt-cache",
    `${key}.json`,
  );
  if (existsSync(cachePath)) {
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed = JSON.parse(raw) as { prompt?: string; model?: string };
      if (typeof parsed.prompt === "string" && parsed.prompt.length > 0) {
        return {
          prompt: parsed.prompt,
          model: typeof parsed.model === "string" ? parsed.model : "unknown",
          cacheHit: true,
        };
      }
    } catch {
      // fall through to re-expansion
    }
  }

  const messages = buildClipPromptMessages(scene, {
    ...opts,
    durationSec: seconds,
  });
  const res = await provider.chat({
    messages,
    temperature: 0.4,
    // Same switch as the image brief (packages/draft/src/image-prompt.ts):
    // the motion brief is written from given facts, it is not a plan the
    // model has to think out. MiniMax-M3 reasons before it writes, and
    // that reasoning is minutes per call that nobody reads.
    thinking: "disabled",
    maxTokens: 2_000,
    // Same bound as the image brief: the shared LLM timeout is 40 minutes,
    // and an unanswered expansion would stall the scene for all of it. The
    // caller falls back to the deterministic assembly on failure.
    timeoutMs: 120_000,
  });
  const prompt = extractBrief(res.content).slice(0, MAX_CLIP_PROMPT_CHARS);
  if (prompt.trim() === "") {
    // Same contract as the image brief: a truncated reasoning reply leaves
    // nothing usable behind, and a clip prompt with no motion description
    // would waste a video-generation spend. Refuse it; the caller falls
    // back to the deterministic assembly.
    throw new Error("clip prompt expansion returned no prompt");
  }
  const model = "expanded-via-llm";

  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(
    cachePath,
    JSON.stringify({ prompt, model, generatedAt: new Date().toISOString() }),
    "utf8",
  );
  await writeFile(
    path.join(
      projectRoot,
      "assets",
      "images",
      `scene_${sceneNumber}.clip.prompt.txt`,
    ),
    prompt,
    "utf8",
  );
  return { prompt, model, cacheHit: false };
}

/** Deterministic clip prompt for when the expansion provider is
 * unavailable or returned nothing usable. It carries the scene's own
 * visual direction, a conservative hold-the-pose timeline and the standard
 * negative line — enough for a usable clip, never contradicting the
 * frame. */
export function fallbackClipPrompt(
  visual: string,
  durationSec: number,
): string {
  const seconds = clipSeconds(durationSec);
  return [
    `Subject: ${visual.trim()}`,
    `Action: 0-${seconds}s: the subject holds the frame's pose with one small, readable gesture; the rest of the frame stays still.`,
    "Camera: fixed tripod, shallow depth of field, background stays soft.",
    "Negative: deformed limbs, distorted faces, extra fingers, flickering, warping, sudden cuts, blur, text, watermark, oversaturated color.",
  ].join("\n");
}
