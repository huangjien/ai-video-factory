/**
 * Multi-language support: translate one project's article into a language
 * workdir that shares the canonical image set.
 *
 * Layout (Option A, l10n-workdir shape — decided 2026-10-26):
 *
 *   projects/<id>/
 *     article.md                 ← canonical language (source of truth)
 *     assets/images/             ← SHARED image store (G1 sidecars live here)
 *     l10n/<lang>/
 *       article.md               ← translated; `visual:` lines pinned
 *                                   byte-identical, so the image sidecar
 *                                   cache keys match the canonical ones and
 *                                   `video make` reuses every picture with
 *                                   zero image spend
 *       audio-config.yaml        ← per-language voice
 *       assets/images -> a COPY of the canonical assets/images
 *       state.yaml, storyboard/, assets/audio/, output/, ...
 *
 * The workdir is a full project root, so every existing verb
 * (make / preview / qa / youtube) works on it unchanged; the CLI only adds
 * an `l10n/<lang>` resolution hop (see cli/make-command.ts).
 *
 * Why pin `visual:` lines in code instead of trusting the LLM: the G1
 * sidecar key (`imageCacheKey`) hashes the article's `visual:` string.
 * A reworded line silently re-spends every scene image — the exact cost
 * this feature exists to avoid.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadPrompt, fillPrompt } from "@video/prompts";
import {
  CAPTION_BLOCK_MAX_LINES,
  CAPTION_LINE_UNITS,
  captionBlockLineCount,
} from "@video/media";
import {
  stripReasoning,
  isQuotaError,
  type ChatRequest,
  type ChatResponse,
  type Provider,
} from "@video/llm";
import { chunk } from "@video/shared";
import { parseDocument, isSeq, isMap } from "yaml";
import {
  articleToStoryboardYaml,
  parseArticleLenient,
  type ParsedArticle,
} from "./schemas.js";

// Loaded at import time — the prompt-registry coverage test asserts every
// .md on disk is in the loader cache after imports (orphan guard).
const TRANSLATE_ARTICLE_PROMPT = loadPrompt("translate-article");
const CONDENSE_NARRATION_PROMPT = loadPrompt("translate-condense");
const REWRITE_NARRATION_PROMPT = loadPrompt("translate-rewrite");
const ENGLISH_SPEECH_STYLE = loadPrompt("translate-style-en");
const CHINESE_SPEECH_STYLE = loadPrompt("translate-style-zh");

function targetSpeechStyle(lang: string): string {
  if (lang === "en-US") return ENGLISH_SPEECH_STYLE;
  if (lang === "zh-CN") return CHINESE_SPEECH_STYLE;
  return "";
}

/** The shape of every model call this file makes.
 *
 *  Translation is a TRANSFORMATION: the structure, the scene order and
 *  the field set all come from the source article, so there is nothing
 *  for the model to plan — and a reasoning model plans anyway, at a
 *  price. Measured on the 2026-11-27 article (24.8 KB, MiniMax-M3):
 *  thinking on cost 14,581 reasoning tokens and 181 s for one call and
 *  the whole translation ran 15+ minutes; thinking off cost zero
 *  reasoning tokens, 125.6 s for that call, and 92.1 s end to end.
 *  GLM-5.4 behaved the same way (76,817 reasoning tokens, 589.3 s
 *  against 42.8 s).
 *
 *  The two bounds are the guard rail: a call that ignores the switch
 *  and keeps thinking must fail in minutes, with the cap making that
 *  visible, rather than occupying the process for the package-wide
 *  40-minute ceiling. */
const TRANSLATE_CALL = {
  thinking: "disabled",
  timeoutMs: 240_000,
  maxTokens: 24_000,
} as const;

/** One model call, made through the translation's own bookkeeping. */
type TranslateChat = (
  stage: TranslateProgress["stage"],
  req: ChatRequest,
) => Promise<ChatResponse>;

/** One narration splice: the YAML range to replace and its new text. */
interface NarrationEdit {
  start: number;
  end: number;
  text: string;
}

/** The id shapes the rewrite passes ask about: the narration of a
 *  scene, and the prose items (a section body, the hook). */
const SCENE_ID_PATTERN = /scene[_-]?\w+/i;
const PROSE_ID_PATTERN = /(?:section[_-]?\d+|hook)/i;

/** The scene id as the response parsers key it: alphanumerics only,
 *  lowercased, so `scene-1` matches `scene_1`. */
function sceneKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

export interface TranslateArticleOptions {
  projectRoot: string;
  targetLang: string;
  provider: Provider;
  /** Voice id stamped into the translated audio-config (per language). */
  voice: string;
  /** One re-ask with the violation list when invariants fail (default 2). */
  maxAttempts?: number;
  /** Overwrite an existing translation. */
  force?: boolean;
  /** Second provider for when the first one's quota is exhausted. GLM's
   *  weekly/monthly plan returned "已达到每周/每月使用上限" and the whole
   *  translation died with it; the fallback keeps the run alive on the
   *  role's configured backup (config/llm.yaml roles.translate). */
  fallback?: Provider | undefined;
  /** Called before and after every model call. A translation can take
   *  minutes and used to print nothing until the very end, so a slow
   *  call looked exactly like a hung process. */
  onProgress?: ((event: TranslateProgress) => void) | undefined;
}

/** One model call, as the caller sees it. */
export interface TranslateProgress {
  /** 1-based index of this call within the translation. */
  call: number;
  /** What the call was for. */
  stage: "translate" | "condense" | "rewrite-narration" | "rewrite-prose";
  phase: "start" | "done";
  /** Wall-clock milliseconds, on the "done" phase only. */
  elapsedMs?: number | undefined;
  usage?: { input: number; output: number } | undefined;
  /** Reasoning tokens the model spent, when the provider reports them. */
  reasoningTokens?: number | undefined;
}

export interface TranslateArticleResult {
  l10nRoot: string;
  articlePath: string;
  warnings: string[];
  /** Tokens spent across every model call of this translation. */
  usage: { input: number; output: number };
  /** Reasoning tokens spent across every model call — 0 when the
   *  provider honours `thinking: "disabled"`. */
  reasoningTokens: number;
  /** How many model calls the translation made. */
  calls: number;
}

export class TranslateArticleError extends Error {
  readonly violations: string[];
  constructor(message: string, violations: string[] = []) {
    super(message);
    this.name = "TranslateArticleError";
    this.violations = violations;
  }
}

/** Frontmatter `language:` of the canonical article (best effort). */
export function canonicalLanguage(articleMd: string): string {
  const m = /^language:\s*(\S+)\s*$/m.exec(articleMd);
  return m?.[1] ?? "zh-CN";
}

function l10nRootFor(projectRoot: string, lang: string): string {
  return path.join(projectRoot, "l10n", lang);
}

export function l10nArticlePath(projectRoot: string, lang: string): string {
  return path.join(l10nRootFor(projectRoot, lang), "article.md");
}

/** Does a language workdir already exist for this project? */
export function hasL10n(projectRoot: string, lang: string): boolean {
  return existsSync(l10nArticlePath(projectRoot, lang));
}

/**
 * The caption source a translated article should use.
 *
 * Historically en-* articles were switched to the short `caption:`
 * label ("safe-area rule"): the English narration was long, the
 * safe-area check counted it against the SCENE rather than the cue,
 * and the render was refused.
 *
 * Both premises are gone. The safe-area check is per CUE, and the cue
 * builder splits a long narration into several two-line cues (it
 * stopped dropping their tails in 2026-11-15). And the label was
 * ALREADY on screen: the Pillow key-info banner bakes the same
 * `caption:` label into the top of the frame — so burning it again at
 * the bottom made the frame say the same thing twice and left the
 * viewer with no subtitle at all.
 *
 * So a translation burns the NARRATION, exactly like the source
 * language. Returns undefined for every language: the article's own
 * `captions_source` (if any) is preserved by the frontmatter rewrite.
 */
export function captionsSourceFor(_lang: string): "caption" | undefined {
  return undefined;
}

/** Rewrite frontmatter keys on the translated article text. When the voice
 *  is an Edge voice id (xx-XX-*Neural), stamp `tts_provider: edge` — the
 *  canonical article may carry `tts_provider: voicebox`, whose profiles are
 *  language-specific clones that cannot speak the target language. */
function rewriteFrontmatter(
  articleMd: string,
  lang: string,
  voice: string,
): string {
  let out = articleMd;
  const setKey = (key: string, value: string): void => {
    const re = new RegExp(`^${key}:\\s*.*$`, "m");
    if (re.test(out)) out = out.replace(re, `${key}: ${value}`);
    else out = out.replace(/^(language:.*$)/m, `$1\n${key}: ${value}`);
  };
  setKey("language", lang);
  setKey("voice", voice);
  if (/^[a-z]{2,3}-[A-Za-z]{2,4}-\w+Neural$/.test(voice)) {
    setKey("tts_provider", "edge");
  }
  // The visual-approval gate belongs to the CANONICAL film: its frames are
  // the ones a human approved. A translation is the same film with a new
  // narration language and the SAME images, so it must not inherit a gate
  // that no one was ever asked to clear for it (2026-12-18: 《山市》).
  out = out.replace(/^require_visual_approval:.*\n/m, "");
  const captions = captionsSourceFor(lang);
  if (captions) setKey("captions_source", captions);
  return out;
}

/** The first fenced YAML block after the `## Scenes` heading, with its
 *  offset in the markdown. */
function findScenesYamlBlock(
  md: string,
): { yaml: string; start: number } | null {
  const m = /##\s*Scenes[\s\S]*?```(?:yaml)?\s*\n([\s\S]*?)\n```/.exec(md);
  if (!m || m.index === undefined || m[1] === undefined) return null;
  const rel = m[0].lastIndexOf(m[1]);
  return { yaml: m[1], start: m.index + rel };
}

/** Byte-pin every canonical `visual:` value into the translated text,
 *  matched by scene id so scene order cannot silently drift.
 *
 *  The value is replaced by YAML SOURCE RANGE, not by line: a long visual
 *  line comes back from the model as a wrapped multi-line plain scalar,
 *  and a line-based replace rewrites only the first physical line — the
 *  continuation lines survive, the pinned text parses back to a DIFFERENT
 *  visual, and the structure check rejects a perfectly good translation.
 *  A model that drops the `visual:` key outright is repaired the same way
 *  (the key is re-inserted after the scene's `id:` line). */
/** Repair plain YAML scalars the model emitted for translated scene
 *  fields. An English caption like `Cache: 68 GB, volumes: 4 GB` is
 *  invalid YAML unquoted (`: ` starts a nested mapping); quote only the
 *  lines YAML would otherwise reject or mangle, leaving safe scalars and
 *  block scalars untouched. */
function normalizeTranslatedScalars(translatedMd: string): string {
  const block = findScenesYamlBlock(translatedMd);
  if (!block) return translatedMd;
  const yaml = block.yaml
    .split("\n")
    .map((line) => {
      const m = /^(\s*(?:caption|narration|title):\s*)(.+)$/.exec(line);
      if (!m || m[1] === undefined || m[2] === undefined) return line;
      const value = m[2];
      if (/^[|>"'\[{&*!]/.test(value)) return line;
      const quoted = pinYamlValue(value);
      return quoted === value ? line : `${m[1]}${quoted}`;
    })
    .join("\n");
  if (yaml === block.yaml) return translatedMd;
  return (
    translatedMd.slice(0, block.start) +
    yaml +
    translatedMd.slice(block.start + block.yaml.length)
  );
}

function pinVisualLines(
  translatedMd: string,
  canonical: ParsedArticle,
): { text: string; violations: string[] } {
  const violations: string[] = [];
  for (const scene of canonical.scenes) {
    if (scene.visual.includes("\n")) {
      violations.push(
        `scene ${scene.id}: canonical visual is multi-line — unsupported, translate manually`,
      );
    }
  }
  const block = findScenesYamlBlock(translatedMd);
  if (!block) {
    return {
      text: translatedMd,
      violations: [
        ...violations,
        "translated article has no scenes YAML block",
      ],
    };
  }
  const pinned = pinVisualsInYaml(block.yaml, canonical);
  const text =
    translatedMd.slice(0, block.start) +
    pinned.yaml +
    translatedMd.slice(block.start + block.yaml.length);
  return { text, violations: [...violations, ...pinned.violations] };
}

/** YAML-quote a pinned value. JSON double-quoted syntax is a subset of
 *  YAML's, and it round-trips the exact string the model must not change.
 *  A plain (unquoted) scalar is preferred — it keeps the l10n article
 *  shaped like the canonical one — but only when it parses back to the
 *  exact same string; anything YAML would mangle (a leading indicator
 *  char, ": ", " #", trailing space) falls back to the quoted form. */
function pinYamlValue(value: string): string {
  const probe = parseDocument(`visual: ${value}\n`);
  const node = probe.get("visual", true) as { value?: unknown } | undefined;
  if (node && node.value === value) return value;
  return JSON.stringify(value);
}

/** Replace the `visual:` value of every scene in a scenes-YAML block with
 *  the canonical one, by source range. Returns the patched YAML. */
function pinVisualsInYaml(
  yamlText: string,
  canonical: ParsedArticle,
): { yaml: string; violations: string[] } {
  const violations: string[] = [];
  const doc = parseDocument(yamlText);
  const scenes = doc.get("scenes");
  const items = isSeq(scenes) ? scenes.items : [];
  interface Edit {
    start: number;
    end: number;
    text: string;
  }
  const edits: Edit[] = [];
  canonical.scenes.forEach((scene, i) => {
    const item = items[i];
    if (!item || !isMap(item)) {
      violations.push(`scene ${scene.id}: missing from translation`);
      return;
    }
    const node = item.get("visual", true) as
      { range?: [number, number, number] } | undefined;
    if (node?.range) {
      const [start, valueEnd] = node.range;
      edits.push({ start, end: valueEnd, text: pinYamlValue(scene.visual) });
      return;
    }
    // The model dropped the key — re-insert it after the scene's `id:` line.
    const idNode = item.get("id", true) as
      { range?: [number, number, number] } | undefined;
    if (!idNode?.range) {
      violations.push(`scene ${scene.id}: no id line found in translation`);
      return;
    }
    const idEnd = idNode.range[1];
    const lineEnd = yamlText.indexOf("\n", idEnd);
    const at = lineEnd === -1 ? yamlText.length : lineEnd + 1;
    edits.push({
      start: at,
      end: at,
      text: `    visual: ${pinYamlValue(scene.visual)}\n`,
    });
  });
  // Apply back-to-front so earlier offsets stay valid.
  let out = yamlText;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return { yaml: out, violations };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeRegExpReplacement(s: string): string {
  return s.replace(/\$/g, "$$$$");
}

/** Does every violation ask for a shorter narration (caption safe
 *  area)? Those are the only ones a targeted condensation can fix —
 *  anything structural (id drift, a dropped scene) needs a full
 *  rewrite. */
function overflowOnly(violations: string[]): boolean {
  return (
    violations.length > 0 &&
    violations.every((v) =>
      /^scene \S+: narration wraps to \d+ caption lines/.test(v),
    )
  );
}

/** Last-resort trim for a narration the model refuses to shorten.
 *  Cuts at a sentence, then a clause, then a word boundary so the
 *  result still reads as English and fits the caption block. The
 *  caller reports every trimmed scene — a content loss that is never
 *  silent. */
function trimToCaptionBudget(text: string): string {
  const fits = (s: string) =>
    captionBlockLineCount(s) <= CAPTION_BLOCK_MAX_LINES;
  const sentences = text.match(/[^.!?]*[.!?]+/g) ?? [text];
  for (let i = sentences.length - 1; i > 0; i--) {
    const candidate = sentences.slice(0, i).join("").trim();
    if (candidate.length > 0 && fits(candidate)) return candidate;
  }
  const clauses = text.split(/(?<=[,;:])\s+/);
  for (let i = clauses.length - 1; i > 0; i--) {
    const candidate = clauses
      .slice(0, i)
      .join(" ")
      .trim()
      .replace(/[,;:]$/, "");
    if (candidate.length > 0 && fits(candidate)) return candidate;
  }
  const words = text.split(/\s+/);
  for (let i = words.length - 1; i > 0; i--) {
    const candidate = words
      .slice(0, i)
      .join(" ")
      .trim()
      .replace(/[,;:]$/, "");
    if (candidate.length > 0 && fits(candidate)) return candidate;
  }
  return text;
}

interface OverflowScene {
  id: string;
  narration: string;
}

/** Split the over-budget scenes into fixed-size batches. One model call
 *  per batch: the condensation ask is small enough that the model
 *  answers it instead of reasoning until the response is truncated. */ function buildCondenseMessages(
  over: OverflowScene[],
  lang: string,
  note?: string,
) {
  const payload = over.map((o) => `${o.id}: ${o.narration}`).join("\n");
  const system = (CONDENSE_NARRATION_PROMPT.split("## Input")[0] ?? "")
    .replaceAll("{{TARGET_LANG}}", lang)
    .replaceAll("{{TARGET_STYLE}}", targetSpeechStyle(lang));
  const user = fillPrompt(CONDENSE_NARRATION_PROMPT, {
    TARGET_LANG: lang,
    TARGET_STYLE: targetSpeechStyle(lang),
    SCENES_JSON: payload,
  });
  return [
    {
      role: "system" as const,
      content: note ? `${system}\n\n${note}` : system,
    },
    { role: "user" as const, content: user },
  ];
}

/** Re-emit one narration as a YAML block literal with the article's
 *  6-space indent, as one line. The cue builder re-wraps for display,
 *  so the article never needs pretty wrapping — a single line keeps
 *  the splice and the range arithmetic trivial. */
function yamlNarrationScalar(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return `|\n      ${oneLine}\n`;
}

/** Parse an edit response into id → text.
 *
 *  Primary contract is LINE-based (`scene_N: text on one line`). Lines
 *  are matched tolerantly: the model has been observed wrapping ids in
 *  quotes, numbering the list, or answering JSON-style with quoted
 *  keys — all accepted. A text wrapped inside a JSON string value is
 *  invalid JSON (the real 15-scene payload failed exactly that way,
 *  2026-11-15), so bare JSON.parse alone is not enough, but a clean
 *  JSON object is still accepted. Ids normalize to alphanumerics so
 *  `scene-1` matches `scene_1`.
 *
 *  The id shape is the caller's: the narration pass asks about
 *  scenes, the prose pass about sections and the hook. */
function parseIdEdits(
  raw: string,
  idPattern: RegExp,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  const lineRe = new RegExp(
    `^[\\s\`"'\\]]*(?:\\d+[.)]\\s*)?[\`"'\\]]*(${idPattern.source})[\`"'\\]]*\\s*[:：=]\\s*(.+)$`,
    "gim",
  );
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(raw)) !== null) {
    const id = sceneKey(m[1]!);
    const value = m[2]!.trim().replace(/^"/, "").replace(/",?$/, "");
    if (value) out[id] = value;
  }
  if (Object.keys(out).length > 0) return out;
  const json = /\{[\s\S]*\}/.exec(raw);
  if (json) {
    try {
      const parsed = JSON.parse(json[0]) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") {
          out[k.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()] = v.trim();
        }
      }
      if (Object.keys(out).length > 0) return out;
    } catch {
      // fall through to the failure below
    }
  }
  return null;
}

/** Targeted condensation: re-ask ONLY for the narrations that overflow
 *  the caption safe area and splice them back by YAML source range —
 *  the same range mechanism that pins visual lines.
 *
 *  Why not another full-article rewrite: a Latin script faithfully
 *  translated runs ~1.6× the source characters, so the model cannot
 *  fit the budget by translating well — measured 2026-11-15, both
 *  full attempts came back 5-7 lines on 15 of 22 scenes. Narrowing
 *  the ask to "shorten these specific narrations" is a task the
 *  model can actually satisfy.
 *
 *  Why batches: one call asking for all 49 shortened narrations made
 *  the model reason for 250k chars without ever closing its <think>
 *  block — `stripReasoning` then returns "" and the answer reads as
 *  empty. The reasoning budget has to be spent per batch, not per
 *  film. And even an 8-scene ask can outrun the budget on a long
 *  film, so a batch that comes back empty (or still over budget) is
 *  re-asked in a SMALLER batch — down to one scene, where the ask is
 *  small enough that the model always answers. */
const CONDENSE_BATCH_SIZES = [8, 4, 1];
async function condenseOverflowNarrations(
  translatedMd: string,
  canonical: ParsedArticle,
  lang: string,
  chat: TranslateChat,
): Promise<{ text: string; violations: string[]; trimmed: string[] }> {
  const block = findScenesYamlBlock(translatedMd);
  if (!block) {
    return {
      text: translatedMd,
      violations: ["translated article has no scenes YAML block"],
      trimmed: [],
    };
  }
  const parsed = parseArticleLenient(translatedMd);
  const over: OverflowScene[] = parsed.scenes
    .filter((s) => captionBlockLineCount(s.narration) > CAPTION_BLOCK_MAX_LINES)
    .map((s) => ({ id: s.id, narration: s.narration }));
  if (over.length === 0)
    return { text: translatedMd, violations: [], trimmed: [] };

  const condensations: Record<string, string> = {};
  /** Scenes the model refused to shorten and the trimmer cut instead —
   *  reported to the caller so a silent content loss is never silent. */
  const trimmedScenes: string[] = [];
  /** What the last answer for a scene looked like — a scene that never
   *  reached the budget must say WHY: the model never answered, or it
   *  answered with a narration that still wraps too far. The text is
   *  kept so a retry can show the model its own previous answer. */
  const attempts = new Map<
    string,
    { lines: number; unparsable: boolean; raw: string; text: string }
  >();
  let pending = over;
  for (const [round, size] of CONDENSE_BATCH_SIZES.entries()) {
    if (pending.length === 0) break;
    const stillPending: OverflowScene[] = [];
    // A retry shows the model what it answered last time and how long
    // it was — without that, a re-ask reproduces the same length.
    const retryNote =
      round === 0
        ? undefined
        : `The narrations below are your PREVIOUS answers. Each one is still too long for the caption block: cut every one down to at most ${CAPTION_BLOCK_MAX_LINES * CAPTION_LINE_UNITS * 2} characters (aim for ${Math.floor(CAPTION_BLOCK_MAX_LINES * CAPTION_LINE_UNITS * 2 * 0.85)}). Count the characters of your new answer before you send it. The length limit WINS: if a narration cannot fit without keeping every detail, drop the least load-bearing detail — a restated example, a repeated attribution, a minor qualifier — rather than stay over the limit.`;
    for (const batch of chunk(pending, size)) {
      const ask = batch.map((o) => {
        const attempt = attempts.get(o.id);
        return attempt && attempt.text ? { ...o, narration: attempt.text } : o;
      });
      const res = await chat("condense", {
        messages: buildCondenseMessages(ask, lang, retryNote),
        temperature: 0.3,
        ...TRANSLATE_CALL,
      });
      const raw = stripFence(stripReasoning(res.content).trim());
      const parsed = parseIdEdits(raw, SCENE_ID_PATTERN);
      if (!parsed) {
        for (const o of batch) {
          attempts.set(o.id, { lines: 0, unparsable: true, raw, text: "" });
          stillPending.push(o);
        }
        continue;
      }
      for (const o of batch) {
        const key = sceneKey(o.id);
        const next = typeof parsed[key] === "string" ? parsed[key]!.trim() : "";
        if (!next) {
          stillPending.push(o);
          continue;
        }
        const lines = captionBlockLineCount(next);
        attempts.set(o.id, { lines, unparsable: false, raw, text: next });
        if (lines > CAPTION_BLOCK_MAX_LINES) {
          // Still over budget → re-ask in a smaller batch. If it is the
          // last batch size and the model still will not cut, trim it
          // here: one stubborn scene must not fail the whole film.
          if (size === CONDENSE_BATCH_SIZES[CONDENSE_BATCH_SIZES.length - 1]) {
            const trimmed = trimToCaptionBudget(next);
            if (captionBlockLineCount(trimmed) <= CAPTION_BLOCK_MAX_LINES) {
              condensations[key] = trimmed;
              trimmedScenes.push(o.id);
              continue;
            }
          }
          stillPending.push(o);
          continue;
        }
        condensations[key] = next;
      }
    }
    pending = stillPending;
  }

  const doc = parseDocument(block.yaml);
  const scenes = doc.get("scenes");
  const items = isSeq(scenes) ? scenes.items : [];
  const canonicalById = new Map(canonical.scenes.map((s) => [s.id, s]));
  const edits: NarrationEdit[] = [];
  const violations: string[] = [];
  for (const o of over) {
    const idx = parsed.scenes.findIndex((s) => s.id === o.id);
    const item = items[idx];
    const node =
      item && isMap(item)
        ? (item.get("narration", true) as
            { range?: [number, number, number] } | undefined)
        : undefined;
    const nextRaw = condensations[sceneKey(o.id)];
    const next = typeof nextRaw === "string" ? nextRaw.trim() : "";
    if (!node?.range) {
      violations.push(`scene ${o.id}: no narration line found in translation`);
      continue;
    }
    if (!next) {
      // Say why it is missing: the model never answered, or it
      // answered with a narration that still wraps past the safe area.
      const attempt = attempts.get(o.id);
      if (attempt?.unparsable) {
        violations.push(
          `scene ${o.id}: condensation response was not parsable (expected \`scene_id: shortened narration\` lines; got: ${attempt.raw.slice(0, 200).replace(/\s+/g, " ")})`,
        );
      } else if (attempt) {
        violations.push(
          `scene ${o.id}: condensed narration still wraps to ${attempt.lines} caption lines — the safe area holds ${CAPTION_BLOCK_MAX_LINES} lines of ${CAPTION_LINE_UNITS} units (about ${CAPTION_BLOCK_MAX_LINES * CAPTION_LINE_UNITS * 2} Latin characters)`,
        );
      } else {
        violations.push(`scene ${o.id}: condensed narration missing`);
      }
      continue;
    }
    if (canonicalById.get(o.id)?.narration.trim() === next) {
      violations.push(
        `scene ${o.id}: condensed narration equals the source text`,
      );
      continue;
    }
    const [start, valueEnd] = node.range;
    edits.push({ start, end: valueEnd, text: yamlNarrationScalar(next) });
  }
  let yamlOut = block.yaml;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    yamlOut =
      yamlOut.slice(0, edit.start) + edit.text + yamlOut.slice(edit.end);
  }
  const text =
    translatedMd.slice(0, block.start) +
    yamlOut +
    translatedMd.slice(block.start + block.yaml.length);
  return { text, violations, trimmed: trimmedScenes };
}

/** The batch sizes for the rewrite pass. Smaller than the condense
 *  batches: this ask carries the whole narration, not a request to
 *  cut it, so the model's reasoning budget goes further per call. */
const REWRITE_BATCH_SIZES = [6, 3, 1];

/** The rewrite ask: the same meaning, in prose a native speaker would
 *  have written. */
function buildRewriteMessages(
  batch: { id: string; text: string }[],
  lang: string,
  sourceLines: { id: string; narration: string }[] = [],
) {
  const payload = batch.map((o) => `${o.id}: ${o.text}`).join("\n");
  const system = (REWRITE_NARRATION_PROMPT.split("## Input")[0] ?? "")
    .replaceAll("{{TARGET_LANG}}", lang)
    .replaceAll("{{TARGET_STYLE}}", targetSpeechStyle(lang));
  const user = fillPrompt(REWRITE_NARRATION_PROMPT, {
    TARGET_LANG: lang,
    TARGET_STYLE: targetSpeechStyle(lang),
    SCENES_JSON: payload,
    SOURCE_LINES: JSON.stringify(
      Object.fromEntries(
        sourceLines.map(({ id, narration }) => [id, narration]),
      ),
    ),
  });
  return [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
}

/** Rewrite the translated narration into native prose.
 *
 *  The original line provides the meaning and voice when the draft still
 *  carries the source's syntax or an idiom came through literally.
 *
 *  Best effort by design. A rewrite that comes back empty, unparsable
 *  or past the caption budget is DISCARDED and the translation
 *  stands: losing prose polish must never cost a translation. The
 *  pass reports no violation — it is polish, not an invariant. */
async function rewriteTranslatedNarrations(
  translatedMd: string,
  canonical: ParsedArticle,
  lang: string,
  chat: TranslateChat,
): Promise<{ text: string; rewritten: number; kept: number }> {
  const block = findScenesYamlBlock(translatedMd);
  if (!block) return { text: translatedMd, rewritten: 0, kept: 0 };
  const parsed = parseArticleLenient(translatedMd);
  const scenes = parsed.scenes.map((s) => ({
    id: s.id,
    narration: s.narration,
  }));
  if (scenes.length === 0) return { text: translatedMd, rewritten: 0, kept: 0 };

  const accepted = new Map<string, string>();
  const sourceById = new Map(
    canonical.scenes.map((scene) => [scene.id, scene]),
  );
  let pending = scenes;
  for (const size of REWRITE_BATCH_SIZES) {
    if (pending.length === 0) break;
    const stillPending: OverflowScene[] = [];
    for (const batch of chunk(pending, size)) {
      const res = await chat("rewrite-narration", {
        messages: buildRewriteMessages(
          batch.map((s) => ({ id: s.id, text: s.narration })),
          lang,
          batch.flatMap(({ id }) => {
            const source = sourceById.get(id);
            return source ? [source] : [];
          }),
        ),
        temperature: 0.3,
        ...TRANSLATE_CALL,
      });
      const raw = stripFence(stripReasoning(res.content).trim());
      const edits = parseIdEdits(raw, SCENE_ID_PATTERN);
      for (const scene of batch) {
        const answer = edits?.[sceneKey(scene.id)];
        const next = typeof answer === "string" ? answer.trim() : "";
        // An empty answer, or one past the caption budget, keeps the
        // translated wording — the next round asks again, smaller.
        if (
          next === "" ||
          captionBlockLineCount(next) > CAPTION_BLOCK_MAX_LINES
        ) {
          stillPending.push(scene);
          continue;
        }
        accepted.set(sceneKey(scene.id), next);
      }
    }
    pending = stillPending;
  }
  if (accepted.size === 0)
    return { text: translatedMd, rewritten: 0, kept: pending.length };

  const doc = parseDocument(block.yaml);
  const scenesNode = doc.get("scenes");
  const items = isSeq(scenesNode) ? scenesNode.items : [];
  const edits: NarrationEdit[] = [];
  parsed.scenes.forEach((scene, idx) => {
    const item = items[idx];
    const node =
      item && isMap(item)
        ? (item.get("narration", true) as
            { range?: [number, number, number] } | undefined)
        : undefined;
    const next = accepted.get(sceneKey(scene.id));
    if (!node?.range || next === undefined) return;
    edits.push({
      start: node.range[0],
      end: node.range[1],
      text: yamlNarrationScalar(next),
    });
  });
  let yamlOut = block.yaml;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    yamlOut =
      yamlOut.slice(0, edit.start) + edit.text + yamlOut.slice(edit.end);
  }
  const text =
    translatedMd.slice(0, block.start) +
    yamlOut +
    translatedMd.slice(block.start + block.yaml.length);
  return { text, rewritten: edits.length, kept: pending.length };
}

/** One piece of prose a reader may see: the hook line or a section
 *  body. The narration is what airs; the prose is what a reader reads
 *  and what the vertical edition is written from, so it carries the
 *  same syntax the narration does. */
interface ProsePart {
  id: string;
  /** The text to rewrite. */
  text: string;
  /** The character range in the article this text occupies. */
  start: number;
  end: number;
}

/** The hook and the section bodies of an article.
 *
 *  Both sit between the frontmatter and the `## Scenes` block. The
 *  hook keeps its "> **Hook** (≤20s): " prefix — only the text after
 *  it is rewritten. A section whose body holds more than one
 *  paragraph is left alone: the rewrite answers one line, and folding
 *  a multi-paragraph body into one line would change the layout. */
function proseParts(md: string): ProsePart[] {
  const parts: ProsePart[] = [];
  const scenesAt = md.indexOf("\n## Scenes");
  const proseEnd = scenesAt === -1 ? md.length : scenesAt;
  const frontmatter = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  const bodyStart = frontmatter ? frontmatter[0].length : 0;
  const prose = md.slice(bodyStart, proseEnd);
  const hook = /^(> \*\*Hook\*\*[^*]*?:\s*)(.*)$/m.exec(prose);
  if (hook?.[1] !== undefined && hook[2] !== undefined) {
    const lead = hook[2].length - hook[2].trimStart().length;
    const text = hook[2].trim();
    parts.push({
      id: "hook",
      text,
      start: bodyStart + hook.index + hook[1].length + lead,
      end: bodyStart + hook.index + hook[1].length + lead + text.length,
    });
  }
  const headings: { index: number; end: number }[] = [];
  const heading = /^## .*$/gm;
  let m: RegExpExecArray | null;
  while ((m = heading.exec(prose)) !== null) {
    headings.push({ index: m.index, end: m.index + m[0].length });
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    const next = headings[i + 1];
    const raw = prose.slice(h.end, next ? next.index : prose.length);
    const text = raw.trim();
    if (text === "" || text.includes("\n")) continue;
    const lead = raw.length - raw.trimStart().length;
    parts.push({
      id: `section_${i + 1}`,
      text,
      start: bodyStart + h.end + lead,
      end: bodyStart + h.end + lead + text.length,
    });
  }
  return parts;
}

/** Rewrite the article's prose — the hook and the section bodies.
 *
 *  The narration is what airs; the prose is what a reader reads, and
 *  what the vertical edition is drafted from, so it carries the same
 *  syntax the narration does. Best effort like the narration pass: an
 *  item the model does not answer keeps its text. */
async function rewriteProse(
  translatedMd: string,
  lang: string,
  chat: TranslateChat,
): Promise<{ text: string; rewritten: number; kept: number }> {
  const parts = proseParts(translatedMd);
  if (parts.length === 0) return { text: translatedMd, rewritten: 0, kept: 0 };
  const accepted = new Map<string, string>();
  let pending = parts;
  for (const size of REWRITE_BATCH_SIZES) {
    if (pending.length === 0) break;
    const stillPending: ProsePart[] = [];
    for (let i = 0; i < pending.length; i += size) {
      const batch = pending.slice(i, i + size);
      const res = await chat("rewrite-prose", {
        messages: buildRewriteMessages(
          batch.map((p) => ({ id: p.id, text: p.text })),
          lang,
        ),
        temperature: 0.3,
        ...TRANSLATE_CALL,
      });
      const raw = stripFence(stripReasoning(res.content).trim());
      const edits = parseIdEdits(raw, PROSE_ID_PATTERN);
      for (const part of batch) {
        const answer = edits?.[sceneKey(part.id)];
        const next = typeof answer === "string" ? answer.trim() : "";
        if (next === "") {
          stillPending.push(part);
          continue;
        }
        accepted.set(part.id, next);
      }
    }
    pending = stillPending;
  }
  if (accepted.size === 0)
    return { text: translatedMd, rewritten: 0, kept: pending.length };
  const edits: NarrationEdit[] = [];
  for (const part of parts) {
    const next = accepted.get(part.id);
    if (next === undefined) continue;
    edits.push({ start: part.start, end: part.end, text: next });
  }
  let text = translatedMd;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { text, rewritten: edits.length, kept: pending.length };
}

/** Structural invariants the LLM must not break. */
function validateStructure(
  translatedMd: string,
  canonical: ParsedArticle,
  lang: string,
): string[] {
  const violations: string[] = [];
  let parsed: ParsedArticle;
  try {
    parsed = parseArticleLenient(translatedMd);
  } catch (err) {
    return [`translation does not parse: ${(err as Error).message}`];
  }
  if (parsed.scenes.length !== canonical.scenes.length) {
    violations.push(
      `scene count ${parsed.scenes.length} != canonical ${canonical.scenes.length}`,
    );
    return violations;
  }
  // Frontmatter `language:` is NOT checked here — rewriteFrontmatter()
  // sets it deterministically after validation, so pre-rewrite text
  // legitimately still carries the canonical language.
  parsed.scenes.forEach((scene, i) => {
    const want = canonical.scenes[i];
    if (!want) return;
    if (scene.id !== want.id) {
      violations.push(`scene ${i + 1}: id ${scene.id} != canonical ${want.id}`);
    }
    if (scene.visual.trim() !== want.visual.trim()) {
      violations.push(`scene ${scene.id}: visual line changed`);
    }
    if (scene.narration.trim().length === 0) {
      violations.push(`scene ${scene.id}: narration is empty`);
    }
    if (scene.caption.trim().length === 0) {
      violations.push(`scene ${scene.id}: caption is empty`);
    }
    // The caption safe area (§62.4) caps one scene's caption block at
    // four 24-unit lines. Chinese narration fits it by construction;
    // a Latin script needs ~1.6x the characters for the same content,
    // so a faithful translation overflows and the render is REJECTED
    // downstream ("Captions wrap to N lines"). Reported as a violation
    // so the retry loop hands the model the exact scene and budget
    // instead of the make step failing after a paid translation.
    const lineCount = captionBlockLineCount(scene.narration);
    if (lineCount > CAPTION_BLOCK_MAX_LINES) {
      violations.push(
        `scene ${scene.id}: narration wraps to ${lineCount} caption lines — the safe area holds ${CAPTION_BLOCK_MAX_LINES} lines of ${CAPTION_LINE_UNITS} units (about ${CAPTION_BLOCK_MAX_LINES * CAPTION_LINE_UNITS * 2} Latin characters). Shorten the narration to fit, keeping every fact.`,
      );
    }
  });
  return violations;
}

function buildMessages(articleMd: string, lang: string, extra: string) {
  const template = TRANSLATE_ARTICLE_PROMPT;
  // system = the rules only (everything before the payload section);
  // user = the full filled template (rules + article + task).
  const system = (template.split("## Input article")[0] ?? "")
    .replaceAll("{{TARGET_LANG}}", lang)
    .replaceAll("{{TARGET_STYLE}}", targetSpeechStyle(lang));
  const user = fillPrompt(template, {
    TARGET_LANG: lang,
    TARGET_STYLE: targetSpeechStyle(lang),
    ARTICLE: articleMd,
    EXTRA_RULES: extra,
  });
  return [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
}

/** Translate the canonical article into a language workdir. */
/** True when the path exists at all — a broken symlink counts (existsSync
 *  follows links and returns false for a dangling one). */
function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export async function translateArticle(
  opts: TranslateArticleOptions,
): Promise<TranslateArticleResult> {
  const { projectRoot, targetLang, voice } = opts;
  /** The provider in use — the role's fallback replaces it when the first
   *  one's quota is exhausted (see the chat helper below). */
  let provider = opts.provider;
  const canonicalPath = path.join(projectRoot, "article.md");
  if (!existsSync(canonicalPath)) {
    throw new TranslateArticleError(`article.md not found at ${canonicalPath}`);
  }
  const canonicalMd = await readFile(canonicalPath, "utf8");
  const canonical = parseArticleLenient(canonicalMd);
  if (canonicalLanguage(canonicalMd) === targetLang) {
    throw new TranslateArticleError(
      `project is already ${targetLang} — pick a different target language`,
    );
  }
  const l10nRoot = l10nRootFor(projectRoot, targetLang);
  if (hasL10n(projectRoot, targetLang) && opts.force !== true) {
    throw new TranslateArticleError(
      `translation exists at ${l10nArticlePath(projectRoot, targetLang)} — pass --force to overwrite`,
    );
  }

  const maxAttempts = opts.maxAttempts ?? 2;
  let translatedMd = "";
  let violations: string[] = [];
  // Every model call of this translation, counted and timed — the run
  // record needs them and the caller needs to see progress.
  const usage = { input: 0, output: 0 };
  let reasoningTokens = 0;
  let calls = 0;
  const chat: TranslateChat = async (stage, req) => {
    calls += 1;
    const call = calls;
    const started = Date.now();
    opts.onProgress?.({ call, stage, phase: "start" });
    // A quota-exhausted provider fails every call the same way, so the
    // switch to the fallback is sticky: retry the same request there and
    // keep the rest of the run on it.
    let res;
    try {
      res = await provider.chat(req);
    } catch (err) {
      if (
        opts.fallback === undefined ||
        !isQuotaError((err as Error).message)
      ) {
        throw err;
      }
      provider = opts.fallback;
      console.error(
        `  ! ${opts.fallback.name} takes over: the primary provider's quota is exhausted`,
      );
      res = await provider.chat(req);
    }
    const elapsedMs = Date.now() - started;
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    const reasoning = res.telemetry?.reasoningTokens ?? 0;
    reasoningTokens += reasoning;
    opts.onProgress?.({
      call,
      stage,
      phase: "done",
      elapsedMs,
      usage: { input: res.usage.input, output: res.usage.output },
      reasoningTokens: reasoning,
    });
    return res;
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const extra =
      attempt === 1
        ? ""
        : `Your previous attempt violated these rules — fix ALL of them:\n${violations.map((v) => `- ${v}`).join("\n")}`;
    const res = await chat("translate", {
      messages: buildMessages(canonicalMd, targetLang, extra),
      temperature: 0.3,
      ...TRANSLATE_CALL,
    });
    // A reasoning model answers with a leading `<think>…</think>` block.
    // Left in place, the frontmatter check fails ("missing YAML
    // frontmatter") and every scene looks missing — the translation is
    // thrown away for a wrapper the provider added, not for a bad
    // translation. Strip it before parsing.
    translatedMd = stripFence(stripReasoning(res.content).trim());
    // An EMPTY answer is not a malformed article: a reasoning model
    // that spent its whole output budget thinking returns no visible
    // content at all. Reporting that as "missing YAML frontmatter"
    // sends the reader hunting for a template problem that isn't
    // there — name the real cause instead.
    if (translatedMd === "") {
      throw new TranslateArticleError(
        `translation came back empty from ${provider.name} — the model spent its whole output budget on reasoning (usage: ${JSON.stringify(res.usage)})`,
      );
    }
    translatedMd = normalizeTranslatedScalars(translatedMd);
    const pin = pinVisualLines(translatedMd, canonical);
    translatedMd = pin.text;
    violations = [
      ...pin.violations,
      ...validateStructure(translatedMd, canonical, targetLang),
    ];
    if (violations.length === 0) break;
    // When overflows are the ONLY problem, another full-article retry
    // cannot help — the model faithfully translates at ~1.6× the source
    // length and lands over budget again. Re-ask for just those
    // narrations instead, and splice the shorter ones back by range.
    if (overflowOnly(violations)) {
      const condensed = await condenseOverflowNarrations(
        translatedMd,
        canonical,
        targetLang,
        chat,
      );
      translatedMd = condensed.text;
      if (condensed.trimmed.length > 0) {
        // A trimmed scene lost its tail: the model would not shorten it.
        // Say so — a content loss that is never silent.
        console.warn(
          `  ! ${condensed.trimmed.length} narration(s) trimmed to fit the caption block: ${condensed.trimmed.join(", ")}`,
        );
      }
      violations =
        condensed.violations.length > 0
          ? condensed.violations
          : validateStructure(translatedMd, canonical, targetLang);
      if (violations.length === 0) break;
    }
  }
  const warnings: string[] = [];
  // Polish only a validated translation. Keep it if polishing is unavailable
  // or the edits would break the article's structure or caption budget.
  if (violations.length === 0) {
    try {
      const narration = await rewriteTranslatedNarrations(
        translatedMd,
        canonical,
        targetLang,
        chat,
      );
      const prose = await rewriteProse(narration.text, targetLang, chat);
      const afterRewrite = validateStructure(prose.text, canonical, targetLang);
      if (afterRewrite.length > 0) {
        warnings.push(`Native rewrite discarded: ${afterRewrite[0]}`);
      } else {
        translatedMd = prose.text;
        console.log(
          `  ▷ native rewrite: ${narration.rewritten} narration and ${prose.rewritten} prose edits; ${narration.kept + prose.kept} items kept as translated`,
        );
      }
    } catch (err) {
      warnings.push(
        `Native rewrite unavailable; kept the translation: ${(err as Error).message}`,
      );
    }
  }
  if (violations.length > 0) {
    throw new TranslateArticleError(
      `translation broke structural invariants after ${maxAttempts} attempt(s): ` +
        violations.slice(0, 3).join("; ") +
        (violations.length > 3 ? ` (+${violations.length - 3} more)` : ""),
      violations,
    );
  }

  translatedMd = rewriteFrontmatter(translatedMd, targetLang, voice);

  // Materialize the language workdir.
  await mkdir(path.join(l10nRoot, "storyboard"), { recursive: true });
  await mkdir(path.join(l10nRoot, "assets", "audio"), { recursive: true });
  await mkdir(path.join(l10nRoot, "assets", "fonts"), { recursive: true });
  await mkdir(path.join(l10nRoot, "captions"), { recursive: true });
  await mkdir(path.join(l10nRoot, "checkpoints"), { recursive: true });
  await mkdir(path.join(l10nRoot, "runs"), { recursive: true });
  await mkdir(path.join(l10nRoot, "output"), { recursive: true });
  await writeFile(path.join(l10nRoot, "article.md"), translatedMd, "utf8");

  // Derive the storyboard immediately (same contract as draft): the
  // approve gate needs a file to approve, and `video make` re-derives on
  // every run anyway — article.md stays the source of truth.
  await writeFile(
    path.join(l10nRoot, "storyboard", "storyboard.yaml"),
    articleToStoryboardYaml(parseArticleLenient(translatedMd)),
    "utf8",
  );

  // Per-language audio-config: canonical shape, voice swapped. Regex
  // replace (not YAML round-trip) to preserve comments.
  const audioConfigPath = path.join(projectRoot, "audio-config.yaml");
  if (existsSync(audioConfigPath)) {
    const cfg = await readFile(audioConfigPath, "utf8");
    const swapped = /^voice:.*$/m.test(cfg)
      ? cfg.replace(/^voice:.*$/m, `voice: ${voice}`)
      : `${cfg.replace(/\s*$/, "\n")}voice: ${voice}\n`;
    await writeFile(path.join(l10nRoot, "audio-config.yaml"), swapped, "utf8");
  } else {
    warnings.push(
      "canonical audio-config.yaml missing — write one before make",
    );
  }

  // Per-language image store: a COPY of the canonical one, not a symlink.
  //
  // The symlink was cheap (no duplicated bytes) but WRONG: a translated
  // make regenerates the scenes whose image inputs changed (the cache key
  // covers the visual line, the source-picture digest and the baked
  // text), and it wrote the new files THROUGH the link into the
  // canonical store — replacing the Chinese film's images with the
  // translated variant's. Measured 2026-11-24: 13 of 36 images in the
  // shared store were overwritten by the English make (a borrowed
  // historical portrait became an AI illustration); the already-rendered
  // Chinese master kept the old picture, but any re-render of it would
  // have changed. Copying keeps each language's store independent; the
  // bytes are ~20 MB per language.
  const imagesDir = path.join(l10nRoot, "assets", "images");
  const canonicalImages = path.join(projectRoot, "assets", "images");
  // A previous run may have left a symlink behind — replace it.
  if (existsSync(imagesDir) || lstatExists(imagesDir)) {
    await rm(imagesDir, { recursive: true, force: true });
  }
  await mkdir(path.dirname(imagesDir), { recursive: true });
  if (existsSync(canonicalImages)) {
    await cp(canonicalImages, imagesDir, { recursive: true });
  } else {
    warnings.push(
      "canonical assets/images missing — scenes without translated images use the theme background",
    );
    await mkdir(imagesDir, { recursive: true });
  }

  const projectId = path.basename(projectRoot);
  // Project-root marker (resolveProjectDir / make need one of state.yaml or
  // storyboard/storyboard.yaml). Mirrors @video/workflow initState's shape
  // without adding a cross-package dependency.
  await writeFile(
    path.join(l10nRoot, "state.yaml"),
    `status: DRAFT
current_stage: init
checkpoint:
  id: ${projectId}-l10n-${targetLang}-init-v1
  status: DRAFT
history_tail: []
`,
    "utf8",
  );

  return {
    l10nRoot,
    articlePath: path.join(l10nRoot, "article.md"),
    warnings,
    usage,
    reasoningTokens,
    calls,
  };
}

/** Strip a whole-document markdown fence the model may add despite rules.
 *  Anchored to the true string start/end (no /m): the article itself
 *  contains inner ```yaml fences that must not be mistaken for the
 *  document wrapper. */
function stripFence(text: string): string {
  const m = /^```[a-z]*\n([\s\S]*)\n```$/.exec(text);
  return m?.[1] ?? text;
}

/** Read helper kept for symmetry with the rest of the package. */
export function readCanonicalArticle(projectRoot: string): string {
  return readFileSync(path.join(projectRoot, "article.md"), "utf8");
}
