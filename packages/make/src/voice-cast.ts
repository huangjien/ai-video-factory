/** Voice cast — should a film be narrated by one voice, or should quoted
 *  characters get voices of their own?
 *
 *  The split follows the repo's decision-layer contract (§4 of the v0.11
 *  plan): a model ADVISES (which quoted line belongs to which character),
 *  deterministic code DECIDES (two roles, two lines, or the film stays
 *  single-voiced). Everything here is pure; the synthesis lives in
 *  `runVoiceCast` (index.ts). */

import {
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  applyRevisionToMarkdown,
  parseArticle,
  type ParsedArticle,
} from "@video/draft";
import { stripReasoning } from "@video/llm";
import { fillPrompt, loadPrompt } from "@video/prompts";

export type VoiceGender = "male" | "female";
export type VoiceTone = "bright" | "steady" | "gruff" | "weary" | "neutral";

export interface VoiceCastScene {
  id: string;
  narration: string;
}

export interface VoiceCastRole {
  id: string;
  name: string;
  gender: VoiceGender;
  tone?: VoiceTone | undefined;
}

export interface VoiceCastQuote {
  scene: string;
  /** The n-th quoted span in that scene's narration, from 0. */
  index: number;
  role: string;
}

/** Direct speech the narration only REPORTS ("he said it was tainted")
 *  — a candidate for rewriting into a quoted line. */
export interface VoiceCastReported {
  scene: string;
  role: string;
  quote: string;
}

/** What the model returns about one article. */
export interface VoiceCastAnalysis {
  roles: VoiceCastRole[];
  quotes: VoiceCastQuote[];
  reported: VoiceCastReported[];
}

export interface NarratorVoice {
  provider: string;
  voice: string;
}

export interface CastVoice {
  voice: string;
  rate: string;
  /** Backend this line reads through. Absent = the stage default (Edge). */
  provider?: string | undefined;
}

/** A character the film's `cast:` frontmatter has already bound to a
 *  角色圣经 entry, with the timbre that entry declares — if any.
 *
 *  The bible is where a character's face and voice are decided together
 *  (character-profile's `voice` block), so when a film binds its roles
 *  through `cast:`, the bible's casting is authoritative: the analyzer
 *  is told these ids so quotes attribute to them, and the auto-assign
 *  list only fills the roles the bible left uncast. */
export interface DeclaredVoice {
  /** The `cast:` key — the role id the analyzer must use. */
  id: string;
  /** The `cast:` name, in the narration language. */
  name: string;
  /** The bible's casting for this film's language, when it declares one. */
  voice?: CastVoice | undefined;
}

export interface VoiceCastDecision {
  mode: "multi" | "single";
  reason: string;
  narrator: NarratorVoice;
  /** role id → Edge TTS voice. Empty when single. */
  cast: Record<string, CastVoice>;
  /** scene id → quote index → role id. Empty when single. */
  dialogue: Record<string, Record<number, string>>;
  roles: VoiceCastRole[];
}

/** Paired quote marks: curly or straight double quotes, and the CJK
 *  corner brackets 「」 and 『』 — Chinese fiction marks spoken lines with
 *  them, and a dialogue the parser cannot see is a character who never
 *  speaks (PR 07: two 《雨钱》 lines counted as zero quoted lines).
 *  The `s` flag lets a quote span the line breaks of a block-scalar
 *  narration. */
export const QUOTE_PATTERN = /“.*?”|".*?"|「.*?」|『.*?』/gs;

export function quoteCount(narration: string): number {
  return [...narration.matchAll(QUOTE_PATTERN)].length;
}

/** Edge TTS voices per language, in casting order. The narrator's own
 *  voice (MiniMax zh / Christopher en) is deliberately absent, so a
 *  character can never sound like the narrator. zh-CN has six Edge
 *  voices; Yunxia (a child voice) is left out on purpose. */
const CAST_VOICES: Record<string, { male: string[]; female: string[] }> = {
  "zh-CN": {
    male: ["zh-CN-YunjianNeural", "zh-CN-YunyangNeural", "zh-CN-YunxiNeural"],
    female: ["zh-CN-XiaoxiaoNeural", "zh-CN-XiaoyiNeural"],
  },
  "en-US": {
    male: [
      "en-US-AndrewNeural",
      "en-US-GuyNeural",
      "en-US-BrianNeural",
      "en-US-RogerNeural",
    ],
    female: ["en-US-AvaNeural", "en-US-JennyNeural", "en-US-MichelleNeural"],
  },
};

/** How a character's temperament maps to the Edge speaking rate. */
const TONE_RATE: Record<VoiceTone, string> = {
  bright: "+2%",
  steady: "-4%",
  gruff: "+4%",
  weary: "-8%",
  neutral: "+0%",
};

/** Deterministic casting: each gender walks its own list in order, so the
 *  same roles always get the same voices and no two roles of one gender
 *  share a voice until the list is exhausted. */
export function assignVoices(
  language: string,
  roles: VoiceCastRole[],
): Record<string, CastVoice> {
  const table = CAST_VOICES[language] ?? CAST_VOICES["en-US"]!;
  const cursor = { male: 0, female: 0 };
  const cast: Record<string, CastVoice> = {};
  for (const role of roles) {
    const list = table[role.gender];
    const voice = list[cursor[role.gender] % list.length]!;
    cursor[role.gender] += 1;
    cast[role.id] = { voice, rate: TONE_RATE[role.tone ?? "neutral"]! };
  }
  return cast;
}

/** Names compare loosely: whitespace and punctuation vary between what the
 *  article's `cast:` declares (鲍勃·蒂德尔) and what the analyzer returns
 *  (鲍勃). Latin names also case-fold. Either side may contain the other. */
function normalizeName(name: string): string {
  return name.replace(/[\s·・.。,，、()（）\-—_]/g, "").toLowerCase();
}

function nameMatches(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (na === "" || nb === "") return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

/** The rule, in code: a film goes multi-voice only when at least
 *  MIN_ROLES distinct characters each own a quoted line and at least
 *  MIN_QUOTES quoted lines are attributed in total. Everything the model
 *  attributes to a scene that does not exist, a quote index that does not
 *  exist, or a role it did not declare is dropped before counting — a
 *  model cannot talk the pipeline into multi-voice on its own. */
export const MIN_ROLES = 2;
export const MIN_QUOTES = 2;

export function decideVoiceCast(opts: {
  scenes: VoiceCastScene[];
  analysis: VoiceCastAnalysis;
  language: string;
  narrator: NarratorVoice;
  /** Characters the film's `cast:` frontmatter binds to the 角色圣经.
   *  A bible casting wins over the auto-assigned list: the face and the
   *  timbre were decided together in the character profile, and a film
   *  that quietly swapped the voice would undo that decision. */
  declared?: DeclaredVoice[] | undefined;
}): VoiceCastDecision {
  const counts = new Map(
    opts.scenes.map((s) => [s.id, quoteCount(s.narration)]),
  );
  const roleIds = new Set(opts.analysis.roles.map((r) => r.id));
  const dialogue: Record<string, Record<number, string>> = {};
  let attributed = 0;
  for (const q of opts.analysis.quotes) {
    const count = counts.get(q.scene);
    if (count === undefined || !Number.isInteger(q.index)) continue;
    if (q.index < 0 || q.index >= count || !roleIds.has(q.role)) continue;
    (dialogue[q.scene] ??= {})[q.index] = q.role;
    attributed += 1;
  }
  const used = new Set(
    Object.values(dialogue).flatMap((m) => Object.values(m)),
  );
  const single = (reason: string): VoiceCastDecision => ({
    mode: "single",
    reason,
    narrator: opts.narrator,
    cast: {},
    dialogue: {},
    roles: [],
  });
  if (used.size < MIN_ROLES) {
    return single(
      `${used.size} speaking role(s) with quoted lines; ${MIN_ROLES} needed`,
    );
  }
  if (attributed < MIN_QUOTES) {
    return single(
      `${attributed} quoted line(s) attributed; ${MIN_QUOTES} needed`,
    );
  }
  // Cast in order of first appearance, so the earlier a character enters
  // the story the earlier they draw from the voice list.
  const order: string[] = [];
  for (const scene of opts.scenes) {
    const indices = Object.keys(dialogue[scene.id] ?? {})
      .map(Number)
      .sort((a, b) => a - b);
    for (const i of indices) {
      const role = dialogue[scene.id]![i]!;
      if (!order.includes(role)) order.push(role);
    }
  }
  const roles = order.map((id) =>
    opts.analysis.roles.find((r) => r.id === id)!,
  );
  // The bible's casting is authoritative where it exists: a role that
  // matches a declared character (by id, else by name) reads with the
  // timbre that character's profile declares — provider included — and
  // only the roles the bible left uncast draw from the auto list.
  const auto = assignVoices(opts.language, roles);
  const cast: Record<string, CastVoice> = {};
  for (const role of roles) {
    // Two stages: an exact id match must not be preempted by an earlier
    // declared entry whose NAME loosely contains this role's name — a
    // declared `tidball: 鲍勃` would otherwise capture 鲍勃·蒂德尔.
    const declared =
      opts.declared?.find((d) => d.id === role.id) ??
      opts.declared?.find((d) => nameMatches(d.name, role.name));
    cast[role.id] = declared?.voice ?? auto[role.id]!;
  }
  return {
    mode: "multi",
    reason: `${used.size} roles, ${attributed} quoted lines`,
    narrator: opts.narrator,
    cast,
    dialogue,
    roles,
  };
}

export interface VoiceSegment {
  /** "narrator" or a role id. */
  speaker: string;
  text: string;
}

/** Which backend reads one line of a dubbed scene. */
export type DubBackend = "narrator" | "edge";

/**
 * The backend one line of a dubbed scene reads through.
 *
 * The film's own lines read through the provider the film was narrated
 * with — only the resolved provider knows whether the article's
 * `voice:` is a MiniMax id or an Edge id, and reading a MiniMax id
 * through Edge (or the reverse) returns no audio at all.
 *
 * A character's line reads through the provider its 角色圣经 entry
 * declares: a MiniMax voice id only speaks on MiniMax, an Edge voice id
 * only on Edge. A character with no declared provider (an auto-assigned
 * cast voice) reads through Edge, the stage default.
 */
export function dubProviderFor(opts: {
  /** "narrator" for the film's own lines, a role id for a character's. */
  speaker: string;
  /** The provider the character's profile declares; absent = Edge. */
  provider: string | undefined;
  /** The voice id — named in the error messages. */
  voice: string;
  /** The provider the film narrates with ("minimax-tts", "edge", …). */
  narratorProvider: string;
}): DubBackend {
  if (opts.speaker === "narrator") return "narrator";
  if (opts.provider === "minimax") {
    if (!/minimax/.test(opts.narratorProvider)) {
      throw new Error(
        `voice-cast: ${opts.voice} is cast for minimax but narration runs on ${opts.narratorProvider} — set the article's tts_provider to match the bible's cast`,
      );
    }
    // A MiniMax voice id reads through the narrator's own resolved
    // endpoint (the Cloudflare gateway when the article resolved to it),
    // not through a bare provider that would bypass that resolution.
    return "narrator";
  }
  if (opts.provider === "edge" || opts.provider === undefined) return "edge";
  throw new Error(
    `voice-cast: no dub branch for provider "${opts.provider}" (${opts.voice})`,
  );
}

/** Spoken text: no quote marks (curly or straight — a dangling one makes
 *  Edge TTS return no audio), no curly apostrophes (Edge returns NO audio
 *  for ’ but accepts the straight form — 2026-12-12, an O. Henry-verbatim
 *  English dub failed on every “God’s”/“can’t”), single spaces. The
 *  straight apostrophe stays: it is letters, not quotation. */
function cleanSpeech(text: string): string {
  return text
    .replace(/[“”"]/g, "")
    .replace(/[「」『』]/g, "")
    .replace(/’/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** One narration → the segments the synthesizer voices one by one.
 *  `roles` maps a quote index to the speaker; an unlisted quote is the
 *  narrator quoting something (an inscription, a scare quote). */
export function segmentsFor(
  narration: string,
  roles: Record<number, string>,
): VoiceSegment[] {
  const out: VoiceSegment[] = [];
  let cursor = 0;
  let index = 0;
  const push = (speaker: string, text: string) => {
    const cleaned = cleanSpeech(text);
    if (cleaned) out.push({ speaker, text: cleaned });
  };
  for (const match of narration.matchAll(QUOTE_PATTERN)) {
    const start = match.index ?? 0;
    push("narrator", narration.slice(cursor, start));
    push(roles[index] ?? "narrator", match[0].slice(1, -1));
    cursor = start + match[0].length;
    index += 1;
  }
  push("narrator", narration.slice(cursor));
  return out;
}

export const VOICE_CAST_ANALYZE_PROMPT = loadPrompt("voice-cast-analyze");

/** The model call, abstracted so tests can answer it and the stage can
 *  hand it any chat provider. */
export type VoiceCastChat = (
  messages: { role: "system" | "user"; content: string }[],
) => Promise<string>;

const GENDERS: Record<string, true> = { male: true, female: true };
const TONES: Record<string, true> = {
  bright: true,
  steady: true,
  gruff: true,
  weary: true,
  neutral: true,
};

function isRole(value: unknown): value is VoiceCastRole {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.name === "string" &&
    typeof r.gender === "string" &&
    r.gender in GENDERS &&
    (r.tone === undefined || (typeof r.tone === "string" && r.tone in TONES))
  );
}

function isQuote(value: unknown): value is VoiceCastQuote {
  if (typeof value !== "object" || value === null) return false;
  const q = value as Record<string, unknown>;
  return (
    typeof q.scene === "string" &&
    typeof q.index === "number" &&
    typeof q.role === "string"
  );
}

function isReported(value: unknown): value is VoiceCastReported {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.scene === "string" &&
    typeof r.role === "string" &&
    typeof r.quote === "string"
  );
}

/** Bounded: anything that is not the expected JSON object yields null,
 *  and a malformed ITEM is dropped rather than trusted. Null means "no
 *  advice" — the caller runs the single-voice path it runs today. */
function parseAnalysis(raw: string): VoiceCastAnalysis | null {
  // A reasoning model answers after a <think> block; the braces inside
  // it are not ours.
  const body = stripReasoning(raw);
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  return {
    roles: Array.isArray(d.roles) ? d.roles.filter(isRole) : [],
    quotes: Array.isArray(d.quotes) ? d.quotes.filter(isQuote) : [],
    reported: Array.isArray(d.reported) ? d.reported.filter(isReported) : [],
  };
}

/** One model call about the whole article: who speaks which quoted line,
 *  and where the narration only reports speech. Never throws. */
export async function analyzeVoiceCast(opts: {
  scenes: VoiceCastScene[];
  language: string;
  chat: VoiceCastChat;
  /** Characters the film's `cast:` frontmatter declares. Listed in the
   *  prompt so the model attributes quotes to THESE ids — that is what
   *  makes the 角色圣经's casting reach the dub. */
  declared?: DeclaredVoice[] | undefined;
}): Promise<VoiceCastAnalysis | null> {
  const listing = opts.scenes
    .map((s) => {
      const spans = [...s.narration.matchAll(QUOTE_PATTERN)].map(
        (m, i) => `  quote[${i}] = ${m[0]}`,
      );
      return `${s.id}: ${s.narration.trim()}\n${spans.join("\n")}`;
    })
    .join("\n\n");
  const declaredList = opts.declared ?? [];
  const declared = declaredList.length
    ? [
        "The film has already cast these characters (id — name). When a",
        "speaker is one of these, use EXACTLY that id as the role id:",
        ...declaredList.map((d) => `  - ${d.id} — ${d.name}`),
      ].join("\n")
    : "(The film declares no pre-cast characters — invent short ascii ids.)";
  const user = fillPrompt(VOICE_CAST_ANALYZE_PROMPT, {
    language: opts.language,
    scenes: listing,
    characters: declared,
  });
  try {
    const raw = await opts.chat([
      { role: "system", content: "You answer with one JSON object only." },
      { role: "user", content: user },
    ]);
    return parseAnalysis(raw);
  } catch {
    return null;
  }
}

export const VOICE_CAST_REWRITE_PROMPT = loadPrompt("voice-cast-rewrite");

export interface ReportedRewrite {
  narration: string;
  role: string;
  /** The quote index the new line takes in the rewritten narration. */
  index: number;
}

/** A rewrite is accepted only when it does exactly one thing — turns the
 *  reported clause into ONE quoted span — and stays within ±40% of the
 *  original length. The narration is a timed script, not a place to
 *  improvise; anything else is dropped and the scene stays as written. */
export async function rewriteReportedSpeech(opts: {
  scenes: VoiceCastScene[];
  reported: VoiceCastReported[];
  language: string;
  chat: VoiceCastChat;
}): Promise<Record<string, ReportedRewrite>> {
  const byId = new Map(opts.scenes.map((s) => [s.id, s]));
  const out: Record<string, ReportedRewrite> = {};
  for (const item of opts.reported) {
    const scene = byId.get(item.scene);
    // One rewrite per scene: a second reported line would shift the first.
    if (scene === undefined || out[item.scene] !== undefined) continue;
    const before = quoteCount(scene.narration);
    const user = fillPrompt(VOICE_CAST_REWRITE_PROMPT, {
      language: opts.language,
      scene: scene.id,
      narration: scene.narration.trim(),
      role: item.role,
      quote: item.quote,
    });
    let raw: string;
    try {
      raw = (
        await opts.chat([
          {
            role: "system",
            content: "You output only the rewritten narration.",
          },
          { role: "user", content: user },
        ])
      ).trim();
    } catch {
      continue;
    }
    if (quoteCount(raw) !== before + 1) continue;
    if (raw.length < scene.narration.length * 0.6) continue;
    if (raw.length > scene.narration.length * 1.4) continue;
    out[item.scene] = { narration: raw, role: item.role, index: before };
  }
  return out;
}

/** Apply approved narration from the exact article revision the operator reviewed. */
export async function applyVoiceCastRewrite(
  projectRoot: string,
  article: ParsedArticle,
  narrations: Readonly<Record<string, string>>,
): Promise<ParsedArticle["scenes"]> {
  const articlePath = path.join(projectRoot, "article.md");
  const { markdown, scenes } = article;
  for (const id of Object.keys(narrations)) {
    if (scenes.filter((scene) => scene.id === id).length !== 1) {
      throw new Error(
        `Voice cast proposal does not identify a unique scene: ${id}`,
      );
    }
  }
  const expected = scenes.map((scene) => ({
    ...scene,
    narration: Object.hasOwn(narrations, scene.id)
      ? narrations[scene.id]!.trimEnd() +
        (scene.narration.match(/\n+$/)?.[0] ?? "")
      : scene.narration,
  }));
  const { markdown: next } = applyRevisionToMarkdown(
    markdown,
    { scenes },
    { scenes: expected },
  );
  const edited = parseArticle(next).scenes;
  if (
    expected.some(
      (scene, index) =>
        scene.id !== edited[index]?.id ||
        scene.narration.trim() !== edited[index]?.narration.trim(),
    )
  ) {
    throw new Error(
      "Could not apply the proposed narration to the article's scene YAML",
    );
  }
  if (
    expected.every(
      (scene, index) =>
        scene.narration.trim() === scenes[index]?.narration.trim(),
    )
  ) {
    return scenes;
  }
  const tempDir = await mkdtemp(path.join(projectRoot, ".voice-cast-"));
  try {
    const candidate = path.join(tempDir, "article.md");
    const mode = (await stat(articlePath)).mode & 0o777;
    await writeFile(candidate, next, { encoding: "utf8", mode });
    if ((await readFile(articlePath, "utf8")) !== markdown) {
      throw new Error(
        "article.md changed. Prepare and review a new voice cast proposal.",
      );
    }
    await writeFile(`${articlePath}.bak`, markdown, {
      encoding: "utf8",
      flag: "wx",
      mode,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if ((await readFile(articlePath, "utf8")) !== markdown) {
      throw new Error(
        "article.md changed. Prepare and review a new voice cast proposal.",
      );
    }
    await rename(candidate, articlePath);
    return edited;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
