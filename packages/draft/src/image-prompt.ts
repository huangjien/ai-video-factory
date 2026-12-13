import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { chatWithFallback, type ChatMessage, type Provider } from "@video/llm";
import { loadPrompt } from "@video/prompts";
import {
  DEFAULT_IMAGE_STYLE,
  stylePromptSuffix,
  styleSystemBlock,
  resolveImageStyle,
  type ImageStyle,
} from "./image-style.js";
import {
  identityDigest,
  resolveSceneIdentities,
  type SceneIdentity,
} from "./scene-identity.js";

/**
 * v0.4 (T3) — image-prompt expansion for the MiniMax image provider.
 *
 * The article's `visual:` field is a concise seed for generated images.
 * For image generation (`image-01`), expand it with subject + environment
 * + lighting + composition + style.
 *
 * `expandScenePrompt` rewrites the visual line into one paragraph that
 * follows a fixed structure — subject, scene, composition, lighting,
 * style, constraints (see `prompts/draft-image-prompt.md`). It's a cheap
 * LLM call (≤MAX_BRIEF_CHARS, temperature 0.4) cached on a content hash so
 * re-runs are free.
 *
 * Cache layout:
 *   <projectRoot>/assets/images/.prompt-cache/<hash>.json
 *                  {prompt, model, generatedAt}
 *   <projectRoot>/assets/images/scene_<N>.prompt.txt
 */

/** Hard ceiling on the WHOLE prompt, brief + style suffix.
 *
 *  The provider enforces this, not us: `MiniMaxImageProvider` rejects a
 *  prompt over 1500 characters rather than spending a request on a 400. The
 *  budget used to cover only the brief, on the reasoning that the suffix is
 *  fixed and therefore not the expander's problem — which is exactly how
 *  `isometric` (a long suffix) pushed three skills-first scenes to 1561-1613
 *  characters and silently dropped them from the render. Budget against the
 *  provider's limit and slice the brief to whatever is left over. */
const MAX_PROMPT_CHARS = 1500;

/** Ceiling for the LLM-authored part alone, used when the suffix is short
 *  enough that the provider limit is not the binding constraint. The fixed
 *  structure needs room for six parts; 400 clipped mid-sentence and left the
 *  constraints — the overlay zone and the exclusions — unwritten. The prompt
 *  asks for 500-1000 characters, so this only bites on a runaway response. */
const MAX_BRIEF_CHARS = 1400;

/** Bumped whenever the expander prompt, this module's instruction text, or
 *  the stripping rules change in a way that should invalidate briefs already
 *  on disk. Two caches depend on it: the brief cache below, and the scene
 *  image cache in @video/make — a brief written by an older expander no
 *  longer describes the image that was generated from it.
 *  v2 — fixed the structure prompt; strips reasoning blocks before slicing. */
// v4 — six labelled output lines (Subject/Scene/Composition/Lighting/Style/
// Constraints) + materials guidance. v3 was the era anchoring; briefs written
// as a single paragraph must not survive the format change.
// v6 — flat-vector contract merge: "simple silhouettes" + "no 3D rendering,
// no glossy surfaces" in the suffix, and the flat-shadow nuance in the system
// block. The suffix is stored inside every cached brief, so a preset change
// must invalidate the cache the same way an expander change does.
// v7 — visual direction is now a vivid art-direction line (~80-220 chars),
// not a thin category hint. Briefs written from sparse directions need to be
// re-expanded under the new contract so the still matches the article.
// v8 — the no-text rule now draws the line at READABILITY, not at the
// presence of marks: illegible page texture and unreadable seals pass, a
// viewer-readable sign or title does not. The rule text is injected into
// the expander's system message, so briefs written under the old wording
// would keep asking for the old thing.
// v12 — whiteboard preset rewritten: one focal diagram per frame, accent
// discipline (blue only on the narration's element), connector grammar,
// anti-thin-ink wording. Same failure the suffix-storage rule covers: a
// preset change must invalidate the brief cache.
// v13 — whiteboard preset states its palette lock again. The v12 rewrite
// folded the palette into the accent bullet and dropped the literal
// "Locked palette:" contract the prompts contract test enforces on every
// preset; the colors are unchanged (same three hex values, same
// reuse-in-every-scene rule), but the preset text feeds the expander's
// system message, so the brief cache must invalidate as it does for any
// other preset edit.
export const IMAGE_PROMPT_REVISION = "13";

/** Remove the reasoning scaffold that reasoning-enabled chat models emit
 *  ahead of their answer (`<think>…</think>`, an unterminated `<think>`,
 *  a stray `</think>`, and fenced wrappers).
 *
 *  This is not a cosmetic cleanup: without it the reasoning — not the
 *  scene — occupied the whole character budget, so the image model
 *  received truncated meta-commentary instead of the visual description.
 * Every brief written by the pre-v2 path was affected. */
export function extractBrief(content: string): string {
  let out = content;
  // Unterminated reasoning first: a budget-truncated response can leave a
  // `<think>` with no closing tag, in which case everything after it is
  // still reasoning and nothing is left but the throwaway.
  const lastOpen = out.lastIndexOf("<think>");
  if (lastOpen !== -1) {
    const close = out.indexOf("</think>", lastOpen);
    out = close === -1 ? "" : out.slice(close + "</think>".length);
  }
  out = out.replace(/<\/?think>/g, "");
  const fence = out.match(/```(?:[a-z]*)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) out = fence[1];
  return out
    .replace(
      /^\s*(?:here(?:'s| is)|the (?:image )?prompt(?: is)?|prompt)\s*[:—-]\s*/i,
      "",
    )
    .replace(/^\s*(?:\*\*)?(?:prompt|brief)(?:\*\*)?\s*[:—-]\s*/i, "")
    .trim();
}

export interface ScenePromptInput {
  id: string;
  visual: string;
  caption?: string | undefined;
  narration?: string | undefined;
  /** CS-12: characters on screen, cited by character-bible id and
   *  optional appearance variant. Their anchors are spliced into the
   *  brief so the same person reads the same across scenes. */
  characters?: { id: string; variant?: string | undefined }[] | undefined;
}

/** Everything the expander knows that is not per-scene: the style preset, the
 *  human-review lessons, and the setting (era + region + culture). */
export interface ScenePromptContext {
  style?: ImageStyle | undefined;
  learned?: string | undefined;
  /** Video format — flips the Frame line the image model reads. Absent =
   *  landscape (all pre-2026-11-20 callers). */
  format?: "landscape" | "vertical" | undefined;
  /** Declared era/region/culture for the whole video, from article.md
   *  frontmatter `setting:` — e.g. "Tang-dynasty China, 626 CE". Without it
   *  the expander only has the narration to guess from, which is how a Tang
   *  court scene ends up rendered in Western medieval armour. */
  setting?: string | undefined;
  /** CS-12: the 关键视觉锚点 for the characters this scene cites, already
   *  resolved against the 角色圣经 by `resolveSceneIdentities`.
   *
   *  The brief names the resolved identities, not the bible path: there is
   *  one way to say who is in the scene, so the anchors cannot be dropped
   *  on one path and kept on another. */
  identities?: readonly SceneIdentity[] | undefined;
  /** Characters the caller will APPEND to the assembled prompt after the
   *  brief (the reference-image cast block). The brief is trimmed to leave
   *  exactly this much room, so brief + style suffix + block stays inside
   *  the provider's ceiling. Budget input, never rendered into messages. */
  trailingBlockReserve?: number | undefined;
  /** A borrowed historical picture that is being sent to the image model
   *  as a reference. The brief names it, so the model borrows the
   *  likeness and the period detail while keeping the film's style. */
  referenceNote?: string | undefined;
}

/** What `expandScenePrompt` needs beyond the brief context: where the
 *  角色圣经 lives. It resolves the identities itself and hands them to the
 *  brief, so the cache key and the brief body come from one resolution. */
export interface ExpandSceneOptions extends ScenePromptContext {
  fallbackProvider?: Provider | undefined;
  /** CS-12: the character bible root. Null when the project is not under
   *  a workspace `projects/` dir, or no bible exists. */
  characterRoot?: string | null | undefined;
}

/** Body lives in `packages/prompts/prompts/draft-image-prompt.md` — edit it there. */
const SYSTEM_PROMPT = loadPrompt("draft-image-prompt");

/** The exact messages handed to the expander. Extracted from
 *  `expandScenePrompt` so it can be asserted directly in tests and driven by
 *  the prompt-eval harness without touching the filesystem or a provider. */
export function buildScenePromptMessages(
  scene: ScenePromptInput,
  context: ScenePromptContext = {},
): ChatMessage[] {
  const style =
    context.style !== undefined
      ? resolveImageStyle(context.style)
      : DEFAULT_IMAGE_STYLE;
  const learned = context.learned ?? "";
  const setting = context.setting?.trim() ?? "";

  const parts: string[] = [];
  parts.push(`Scene ID: ${scene.id}`);
  if (setting !== "") {
    // Placed above the visual direction on purpose: the visual line is a bare
    // category hint and reads as era-neutral, so the setting has to arrive
    // before the model decides what a "mounted courier" looks like.
    parts.push(
      `Setting (the whole video is set here — era, region and culture; every brief must stay inside it): ${setting}`,
    );
  }
  if (scene.caption) parts.push(`Caption (on-screen text): ${scene.caption}`);
  parts.push(`Visual direction: ${scene.visual}`);
  if (
    context.referenceNote !== undefined &&
    context.referenceNote.trim() !== ""
  ) {
    // The reference picture is attached to the request. The brief has to
    // say what it is FOR, or the model treats it as one more object in
    // the scene instead of as the likeness and period anchor it is.
    parts.push(
      `Reference picture (attached — use it for the subject's likeness, costume and period detail; keep the film's own style, do not copy the picture's medium or framing): ${context.referenceNote.trim()}`,
    );
  }
  // CS-12: the character bible's anchors, spliced in as text. The image
  // model takes NO reference image (MiniMax has no subject_reference), so
  // the anchors ARE the consistency mechanism — they must be in the brief
  // or the same person drifts between scenes.
  for (const identity of context.identities ?? []) {
    if (identity.anchorLines.length === 0) continue;
    const label = identity.variant === "" ? "base identity" : identity.variant;
    parts.push(
      `Character "${identity.name}" (${identity.id}, ${label}) — reproduce these identity anchors EXACTLY, and keep this the same person as in every other scene:`,
      ...identity.anchorLines.map((a) => `  - ${a}`),
    );
  }
  if (scene.narration) {
    parts.push(
      `Narration (the scene's content — DO NOT render any of its words): ${scene.narration.slice(0, 200)}`,
    );
  }
  parts.push(
    "",
    context.format === "vertical"
      ? "Frame: 9:16 vertical, 1080x1920, a still that will move under a slow zoom or pan and carry caption overlays in the lower third — compose tall: the subject stacks vertically and wide vistas crop to their center."
      : "Frame: 16:9 landscape, 1920x1080, a still that will move under a slow zoom or pan and carry caption overlays in the lower third.",
    "",
    "If the visual direction is a bare category or a narration fragment, invent the concrete subject, setting and action that make it visible. Write the brief in English, following the six parts in the system prompt, then output it alone.",
  );

  return [
    {
      role: "system",
      content: [
        SYSTEM_PROMPT,
        styleSystemBlock(style),
        // Human-review lessons. Empty in the common case; the block is
        // omitted entirely rather than added as blank lines.
        ...(learned.trim() === "" ? [] : [learned.trim()]),
      ].join("\n\n"),
    },
    { role: "user", content: parts.join("\n") },
  ];
}

export interface ExpandedPrompt {
  prompt: string;
  model: string;
  cacheHit: boolean;
  providerName?: string;
}

/**
 * The pure half of the expander: build messages, call the provider, trim to the
 * brief budget, append the verbatim style contract. No filesystem, no cache —
 * which is what makes it drivable from the prompt-eval harness and directly
 * testable. `expandScenePrompt` is this plus cache and sidecar writes.
 */
export async function expandSceneBrief(
  scene: ScenePromptInput,
  provider: Provider,
  context: ScenePromptContext = {},
  fallbackProvider?: Provider,
): Promise<{ prompt: string; providerName: string }> {
  const style =
    context.style !== undefined
      ? resolveImageStyle(context.style)
      : DEFAULT_IMAGE_STYLE;
  const messages = buildScenePromptMessages(scene, context);
  // No hidden reasoning here — the facts are all in the prompt, and the
  // answer is a 500-1000 character brief, not a plan. MiniMax-M3 spends
  // its reasoning tokens before it writes anything: with thinking on,
  // one expansion ran past four minutes; the judge's identical switch
  // (packages/draft/src/article-review.ts) turned 161 s into 9.5 s with
  // the same verdict. The DRAFT keeps its reasoning because it has to
  // plan a scene budget — this one does not.
  const request = {
    messages,
    temperature: 0.4,
    thinking: "disabled" as const,
    // The brief is 500-1000 characters; the cap keeps a runaway answer
    // from burning minutes of generation before the brief is sliced to
    // its budget anyway.
    maxTokens: 2_000,
    // A bounded request: the shared LLM timeout is 40 minutes (a full
    // draft needs it), and an unanswered expansion would stall the whole
    // scene pool for that long. The caller falls back to the raw visual
    // line when the expansion fails.
    timeoutMs: 120_000,
  };
  const { response, provider: providerName } = fallbackProvider
    ? await chatWithFallback(provider, fallbackProvider, request)
    : { response: await provider.chat(request), provider: provider.name };
  // The verbatim style contract rides along even if the LLM drifts —
  // the image model always sees it. Trim the brief so the ASSEMBLED prompt
  // fits the provider's ceiling: a long style suffix must not push the total
  // past what the API accepts.
  const suffix = stylePromptSuffix(style);
  const briefBudget = Math.max(
    0,
    Math.min(
      MAX_BRIEF_CHARS,
      MAX_PROMPT_CHARS -
        suffix.length -
        1 -
        (context.trailingBlockReserve ?? 0),
    ),
  );
  const brief = extractBrief(response.content).slice(0, briefBudget);
  if (brief.trim() === "") {
    // The model answered with nothing usable — a truncated reasoning
    // reply leaves only the throwaway behind. An empty brief is not a
    // prompt: the image model would invent the scene from the style
    // contract alone (2026-12-02: four of fifteen O. Henry scenes came
    // back as invented parks). Refuse it, so the caller falls back to the
    // raw visual line instead of paying for a picture of nothing.
    throw new Error("image brief expansion returned no brief");
  }
  return {
    prompt: `${brief}\n${suffix}`,
    providerName,
  };
}

export async function expandScenePrompt(
  scene: ScenePromptInput,
  provider: Provider,
  projectRoot: string,
  sceneNumber: number,
  opts: ExpandSceneOptions = {},
): Promise<ExpandedPrompt> {
  const style =
    opts.style !== undefined
      ? resolveImageStyle(opts.style)
      : DEFAULT_IMAGE_STYLE;
  const learned = opts.learned ?? "";
  // CS-12: resolve the 关键视觉锚点 ONCE. The cache key and the brief body
  // are then the same facts about who is in the scene. Before, the key
  // hashed the 角色圣经 while the brief silently dropped it, so a cached
  // brief could carry no anchors at all — the identity of the prompt and
  // the content of the prompt were derived separately.
  const identities =
    opts.identities ??
    resolveSceneIdentities(scene.characters, opts.characterRoot ?? null);
  const cacheKey = createHash("sha256");
  cacheKey.update(scene.visual ?? "");
  cacheKey.update("|");
  cacheKey.update(scene.caption ?? "");
  cacheKey.update("|");
  cacheKey.update((scene.narration ?? "").slice(0, 200));
  cacheKey.update("|");
  cacheKey.update(style);
  cacheKey.update("|");
  // Learned rules are part of the prompt contract, so they are part of
  // the identity of the prompt. Omitting this would let a prompt cached
  // before a lesson existed outlive every lesson ever recorded.
  cacheKey.update(learned);
  // Same for the declared setting: it changes what the brief is allowed to
  // say about era, dress and appearance, so a brief written under one
  // setting must never be reused under another.
  cacheKey.update("|");
  cacheKey.update(opts.setting ?? "");
  // CS-12: the character anchors are part of the brief's identity. A
  // cached brief written before an anchor changed (or before a variant
  // was picked) would silently keep the old face, so the anchors go
  // into the key — not just the character id.
  cacheKey.update("|");
  cacheKey.update(identityDigest(identities));
  if (opts.identities !== undefined) {
    cacheKey.update(
      JSON.stringify([
        identities.map((identity) => identity.name),
        opts.format,
      ]),
    );
  }
  // A reference picture changes what the brief may say about the subject,
  // so a brief written for one picture must not be served for another.
  cacheKey.update("|");
  cacheKey.update(opts.referenceNote ?? "");
  // Same argument for the expander itself: a reworded `draft-image-prompt.md`
  // must not keep serving briefs that were written by the previous wording.
  cacheKey.update("|");
  cacheKey.update(IMAGE_PROMPT_REVISION);
  // The reserved characters change how much of the brief can be cached.
  const reserve = opts.trailingBlockReserve ?? 0;
  if (reserve !== 0) {
    cacheKey.update("|reserve:");
    cacheKey.update(String(reserve));
  }
  const key = cacheKey.digest("hex").slice(0, 16);

  const cachePath = path.join(
    projectRoot,
    "assets",
    "images",
    ".prompt-cache",
    `${key}.json`,
  );
  if (existsSync(cachePath)) {
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed = JSON.parse(raw) as {
        prompt?: string;
        model?: string;
        providerName?: string;
      };
      if (typeof parsed.prompt === "string" && parsed.prompt.length > 0) {
        // A cached prompt that carries no brief is a failed expansion
        // that got written down; serving it would hand the image model
        // the style contract alone. Treat it as a miss and expand again.
        const hasBrief =
          parsed.prompt.trim() !== stylePromptSuffix(style).trim();
        if (hasBrief) {
          return {
            prompt: parsed.prompt,
            model: typeof parsed.model === "string" ? parsed.model : "unknown",
            ...(typeof parsed.providerName === "string"
              ? { providerName: parsed.providerName }
              : {}),
            cacheHit: true,
          };
        }
      }
    } catch {
      // fall through to re-expansion
    }
  }

  const { prompt, providerName } = await expandSceneBrief(
    scene,
    provider,
    {
      style,
      learned,
      setting: opts.setting,
      identities,
      ...(opts.identities !== undefined ? { format: opts.format } : {}),
      // 2026-12-12: the rebuild below used to drop these two. The dropped
      // reserve let the brief fill the whole 1500-char ceiling, so the
      // caller's cast block pushed every cast scene past the MiniMax cap
      // and the image call was rejected before it left the machine. The
      // dropped referenceNote kept the borrowed picture out of the brief
      // the model actually saw, while the cache key still hashed it.
      trailingBlockReserve: opts.trailingBlockReserve,
      referenceNote: opts.referenceNote,
    },
    opts.fallbackProvider,
  );
  const model = "expanded-via-llm";

  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(
    cachePath,
    JSON.stringify({
      prompt,
      model,
      providerName,
      generatedAt: new Date().toISOString(),
    }),
    "utf8",
  );
  await writeFile(
    path.join(
      projectRoot,
      "assets",
      "images",
      `scene_${sceneNumber}.prompt.txt`,
    ),
    prompt,
    "utf8",
  );
  return { prompt, model, providerName, cacheHit: false };
}
