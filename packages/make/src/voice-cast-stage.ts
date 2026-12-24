/** Assign voices to authored dialogue and synthesize the resulting segments. */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  characterRootFor,
  loadCharacterById,
  type ParsedArticle,
} from "@video/draft";

import {
  analyzeVoiceCast,
  decideVoiceCast,
  rewriteReportedSpeech,
  segmentsFor,
  type CastVoice,
  type DeclaredVoice,
  type NarratorVoice,
  type VoiceCastChat,
  type VoiceCastDecision,
  type VoiceCastScene,
  type VoiceSegment,
} from "./voice-cast.js";

const exec = promisify(execFile);
const PAUSE_SAME_SPEAKER_SEC = 0.12;
const PAUSE_SPEAKER_CHANGE_SEC = 0.22;

/** One synthesized segment on disk. The stage never talks to a TTS
 *  provider itself — make hands it a function bound to the narrator's
 *  provider and to Edge for the cast. */
export type SynthesizeSegment = (
  segment: VoiceSegment,
  voice: {
    voice: string;
    rate?: string | undefined;
    provider?: string | undefined;
  },
) => Promise<{ file: string; durationSec: number }>;

export interface VoiceCastStageResult {
  decision: VoiceCastDecision;
  lines: string[];
}

/** The casting record on disk (`voice-cast.json`): the decision, the
 *  digest of the inputs it was made from, and the dub state. */
interface VoiceCastRecord {
  schema: "voice-cast/2";
  decidedAt: string;
  language: string;
  mode: "single" | "multi";
  reason: string;
  narrator: NarratorVoice;
  cast: VoiceCastDecision["cast"];
  dialogue: VoiceCastDecision["dialogue"];
  /** The digest of the inputs the decision was made from — the warm
   *  cache's key. A changed narration, cast or narrator invalidates it. */
  digest: string;
  /** Per scene: the dub that was applied to its WAV. */
  dubbed?: Record<string, { segments: number; voices: number }>;
}

/** One cast voice, read from the record file. Null when the shape is not
 *  what a voice is — an unreadable record must not reach the mixer. */
function readCastVoice(value: unknown): CastVoice | null {
  if (value === null || typeof value !== "object") return null;
  if (!("voice" in value)) return null;
  const voice = value.voice;
  if (typeof voice !== "string" || voice === "") return null;
  const rate = "rate" in value ? value.rate : undefined;
  const provider = "provider" in value ? value.provider : undefined;
  return {
    voice,
    rate: typeof rate === "string" ? rate : "",
    ...(typeof provider === "string" ? { provider } : {}),
  };
}

/**
 * The dub state of a scene's WAV, when it already carries this dub.
 *
 * Null when the WAV is missing or its sidecar does not record a dub of
 * the same shape — then the scene must be dubbed again.
 */
async function alreadyDubbed(
  target: string,
  segmentCount: number,
): Promise<{ segments: number; voices: number } | null> {
  try {
    await stat(target);
  } catch {
    return null;
  }
  const sidecar = await readFile(`${target}.json`, "utf8")
    .then((text) => JSON.parse(text) as unknown)
    .catch(() => null);
  if (sidecar === null || typeof sidecar !== "object") return null;
  if (!("voiceCast" in sidecar)) return null;
  const state = sidecar.voiceCast;
  if (state === null || typeof state !== "object") return null;
  if (!("multi" in state) || state.multi !== true) return null;
  if (!("segments" in state) || state.segments !== segmentCount) return null;
  const voices = "voices" in state ? state.voices : 0;
  return {
    segments: segmentCount,
    voices: typeof voices === "number" ? voices : 0,
  };
}

/** The narrator's own voice, read from the record file. */
function readNarrator(raw: object): NarratorVoice {
  if (!("narrator" in raw)) return { provider: "", voice: "" };
  const narrator = raw.narrator;
  if (narrator === null || typeof narrator !== "object") {
    return { provider: "", voice: "" };
  }
  const voice = "voice" in narrator ? narrator.voice : "";
  const provider = "provider" in narrator ? narrator.provider : "";
  return {
    voice: typeof voice === "string" ? voice : "",
    provider: typeof provider === "string" ? provider : "",
  };
}

/**
 * The digest of the decision's inputs: the narration text, the language,
 * the declared cast and the narrator's voice.
 *
 * Two runs with the same digest have the same casting question, so the
 * second run reuses the first run's answer instead of paying the adviser
 * again (PR 07: an unchanged rebuild still asked the adviser once).
 */
export function voiceCastDigest(opts: {
  scenes: readonly { id: string; narration: string }[];
  language: string;
  declared: readonly DeclaredVoice[];
  narrator: NarratorVoice;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        language: opts.language,
        scenes: opts.scenes.map((s) => [s.id, s.narration]),
        declared: opts.declared.map((d) => [
          d.id,
          d.voice?.voice ?? "",
          d.voice?.provider ?? "",
        ]),
        narrator: opts.narrator,
      }),
    )
    .digest("hex")
    .slice(0, 32);
}

/** The stored decision, when it was made from the same inputs. Null when
 *  there is no record, or when the record is from other inputs. */
export async function readVoiceCastRecord(
  projectRoot: string,
  digest: string,
): Promise<VoiceCastRecord | null> {
  try {
    const raw = JSON.parse(
      await readFile(path.join(projectRoot, "voice-cast.json"), "utf8"),
    ) as unknown;
    if (raw === null || typeof raw !== "object") return null;
    if (!("digest" in raw) || raw.digest !== digest) return null;
    const mode = "mode" in raw ? raw.mode : undefined;
    if (mode !== "single" && mode !== "multi") return null;
    const cast: VoiceCastDecision["cast"] = {};
    if ("cast" in raw && raw.cast !== null && typeof raw.cast === "object") {
      for (const [role, value] of Object.entries(raw.cast)) {
        const voice = readCastVoice(value);
        if (voice !== null) cast[role] = voice;
      }
    }
    const dialogue: VoiceCastDecision["dialogue"] = {};
    if (
      "dialogue" in raw &&
      raw.dialogue !== null &&
      typeof raw.dialogue === "object"
    ) {
      for (const [scene, quotes] of Object.entries(raw.dialogue)) {
        if (quotes === null || typeof quotes !== "object") continue;
        const perQuote: Record<number, string> = {};
        for (const [index, role] of Object.entries(quotes)) {
          const n = Number(index);
          if (Number.isInteger(n) && typeof role === "string")
            perQuote[n] = role;
        }
        dialogue[scene] = perQuote;
      }
    }
    return {
      schema: "voice-cast/2",
      decidedAt:
        "decidedAt" in raw && typeof raw.decidedAt === "string"
          ? raw.decidedAt
          : "",
      language:
        "language" in raw && typeof raw.language === "string"
          ? raw.language
          : "",
      mode,
      reason:
        "reason" in raw && typeof raw.reason === "string" ? raw.reason : "",
      narrator: readNarrator(raw),
      cast,
      dialogue,
      digest,
    };
  } catch {
    return null;
  }
}

/** Write the casting record — the decision, its digest, and the dub
 *  state of the scenes that were dubbed. */
export async function writeVoiceCastRecord(
  projectRoot: string,
  record: Omit<VoiceCastRecord, "schema" | "decidedAt"> & {
    decidedAt?: string;
  },
): Promise<void> {
  const payload: VoiceCastRecord = {
    schema: "voice-cast/2",
    decidedAt: record.decidedAt ?? new Date().toISOString(),
    language: record.language,
    mode: record.mode,
    reason: record.reason,
    narrator: record.narrator,
    cast: record.cast,
    dialogue: record.dialogue,
    digest: record.digest,
    ...(record.dubbed === undefined ? {} : { dubbed: record.dubbed }),
  };
  await writeFile(
    path.join(projectRoot, "voice-cast.json"),
    `${JSON.stringify(payload, null, 2)}\n`,
    "utf8",
  );
}

function singleDecision(
  narrator: NarratorVoice,
  reason: string,
): VoiceCastDecision {
  return {
    mode: "single",
    reason,
    narrator,
    cast: {},
    dialogue: {},
    roles: [],
  };
}

/** The film's `cast:` bindings, resolved against the workspace 角色圣经:
 *  each role id, its narration-language name, and the timbre the
 *  character's profile declares for this language — if any.
 *
 *  This is what makes "形象与音色一起定，写进角色档案" hold at render
 *  time: the profile is where face and timbre were decided together, so
 *  a film that binds through `cast:` reads its voices from there, and
 *  the auto-assign list only fills the roles the bible left uncast.
 *
 *  No bindings, no bible, or a binding to a character the bible does not
 *  know all degrade to an empty list — the film then casts from the
 *  auto-assign list exactly as it would have. */
export function declaredVoices(opts: {
  article: ParsedArticle;
  projectRoot: string;
  language: string;
}): DeclaredVoice[] {
  const cast = opts.article.frontmatter.cast;
  if (cast === undefined) return [];
  const root = characterRootFor(opts.projectRoot);
  if (root === null) return [];
  const out: DeclaredVoice[] = [];
  for (const [id, binding] of Object.entries(cast)) {
    const profile = loadCharacterById(root, binding.asset);
    const voice =
      profile === undefined
        ? undefined
        : profile.voice?.[opts.language as "zh-CN" | "en-US"];
    out.push({
      id,
      name: binding.name,
      voice:
        voice === undefined
          ? undefined
          : {
              voice: voice.voice_id,
              rate: voice.rate ?? "+0%",
              provider: voice.provider,
            },
    });
  }
  return out;
}

async function ffmpeg(args: string[]): Promise<void> {
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
    timeout: 180_000,
    maxBuffer: 1024 * 1024,
  });
}

async function writeSilence(file: string, seconds: number): Promise<void> {
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=44100:cl=mono",
    "-t",
    String(seconds),
    "-ac",
    "1",
    "-ar",
    "44100",
    "-c:a",
    "pcm_s16le",
    "-y",
    file,
  ]);
}

async function toMonoWav(src: string, dest: string): Promise<void> {
  await ffmpeg([
    "-i",
    src,
    "-ac",
    "1",
    "-ar",
    "44100",
    "-c:a",
    "pcm_s16le",
    "-y",
    dest,
  ]);
}

/** Rebuild one scene's WAV from its segments and keep the TTS cache key:
 *  the key describes the narration, which has not changed, so the next
 *  `make` still sees TTS as done and only mixes. */
async function revoiceScene(opts: {
  scene: VoiceCastScene;
  decision: VoiceCastDecision;
  narrator: NarratorVoice;
  synthesize: SynthesizeSegment;
  target: string;
  workDir: string;
}): Promise<{ segments: number; voices: number }> {
  const roles = opts.decision.dialogue[opts.scene.id] ?? {};
  const segments = segmentsFor(opts.scene.narration, roles);
  return joinSpeech(opts, segments, async (segment) => {
    const voice =
      segment.speaker === "narrator"
        ? { voice: opts.narrator.voice }
        : opts.decision.cast[segment.speaker]!;
    return (await opts.synthesize(segment, voice)).file;
  });
}

/** Join directly authored speech and automatically cast speech identically. */
export async function joinSpeech<
  T extends VoiceSegment & { pauseAfter?: number },
>(
  opts: { workDir: string; target: string },
  segments: T[],
  synthesize: (segment: T, index: number) => Promise<string>,
) {
  const parts: { file: string; speaker: string }[] = [];
  for (const [i, segment] of segments.entries()) {
    const file = await synthesize(segment, i);
    const wav = path.join(opts.workDir, `${String(i).padStart(4, "0")}.wav`);
    await toMonoWav(file, wav);
    parts.push({ file: wav, speaker: segment.speaker });
  }
  const list: string[] = [];
  for (const [i, part] of parts.entries()) {
    if (i > 0) {
      const gap = path.join(
        opts.workDir,
        `gap-${String(i).padStart(4, "0")}.wav`,
      );
      const seconds =
        segments[i - 1]!.pauseAfter ??
        (parts[i - 1]!.speaker === part.speaker
          ? PAUSE_SAME_SPEAKER_SEC
          : PAUSE_SPEAKER_CHANGE_SEC);
      await writeSilence(gap, seconds);
      list.push(gap);
    }
    list.push(part.file);
  }
  const concatList = path.join(opts.workDir, "list.txt");
  await writeFile(
    concatList,
    list.map((f) => `file '${f}'`).join("\n"),
    "utf8",
  );
  await ffmpeg([
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatList,
    "-ac",
    "1",
    "-ar",
    "44100",
    "-c:a",
    "pcm_s16le",
    "-y",
    opts.target,
  ]);
  return {
    segments: segments.length,
    voices: new Set(segments.map((s) => s.speaker)).size,
  };
}

/** Suggest narration edits. Only the explicit editorial command calls this. */
export async function proposeVoiceCastRewrites(
  projectRoot: string,
  article: ParsedArticle,
  chat: VoiceCastChat,
): Promise<Record<string, string>> {
  const language = article.frontmatter.language;
  const scenes = article.scenes.map(({ id, narration }) => ({ id, narration }));
  const analysis = await analyzeVoiceCast({
    scenes,
    language,
    chat,
    declared: declaredVoices({ article, projectRoot, language }),
  });
  if (analysis === null)
    throw new Error("Voice cast adviser returned no usable analysis");
  const rewrites = await rewriteReportedSpeech({
    scenes,
    language,
    chat,
    reported: analysis.reported,
  });
  return Object.fromEntries(
    Object.entries(rewrites).map(([id, rewrite]) => [id, rewrite.narration]),
  );
}

export async function runVoiceCast(opts: {
  projectRoot: string;
  article: ParsedArticle;
  language: string;
  mode: "auto" | "on" | "off";
  narrator: NarratorVoice;
  /** Null when the run has no chat provider (`--fake`): the stage is skipped. */
  chat: VoiceCastChat | null;
  /** Null to decide without touching audio. */
  synthesize: SynthesizeSegment | null;
  dryRun?: boolean | undefined;
}): Promise<VoiceCastStageResult> {
  const scenes: VoiceCastScene[] = opts.article.scenes.map(
    ({ id, narration }) => ({
      id,
      narration,
    }),
  );
  const keep = (
    decision: VoiceCastDecision,
    lines: string[],
  ): VoiceCastStageResult => ({ decision, lines });

  if (opts.mode === "off") {
    return keep(singleDecision(opts.narrator, "switched off"), [
      "voice-cast: off (--voice-cast off)",
    ]);
  }
  if (opts.chat === null) {
    return keep(singleDecision(opts.narrator, "no chat provider"), [
      "voice-cast: skipped — no chat provider in this run",
    ]);
  }

  const lines: string[] = [];
  // The `cast:` frontmatter binds roles to 角色圣经 entries whose profiles
  // carry the casting decided together with the face. Empty without
  // bindings — the film then casts from the auto-assign list as before.
  const declared = declaredVoices({
    article: opts.article,
    projectRoot: opts.projectRoot,
    language: opts.language,
  });
  if (declared.length > 0) {
    lines.push(
      `voice-cast: bible cast — ${declared.map((d) => d.id).join(", ")}`,
    );
  }
  const digest = voiceCastDigest({
    scenes,
    language: opts.language,
    declared,
    narrator: opts.narrator,
  });
  // PR 07: the adviser answers ONE question — who speaks which quoted
  // line. An unchanged rebuild asks the same question again and paid for
  // the same answer. The record on disk carries the answer and the
  // digest of the inputs it was made from: same digest, no call.
  const stored = await readVoiceCastRecord(opts.projectRoot, digest);
  if (stored !== null) {
    const decision: VoiceCastDecision = {
      mode: stored.mode,
      reason: stored.reason,
      narrator: stored.narrator,
      cast: stored.cast,
      dialogue: stored.dialogue,
      roles: [],
    };
    return keep(decision, [
      `voice-cast: ${stored.mode} — cached decision (adviser not called)`,
      ...lines,
    ]);
  }
  const analysis = await analyzeVoiceCast({
    scenes,
    language: opts.language,
    chat: opts.chat,
    declared,
  });
  if (analysis === null) {
    return keep(singleDecision(opts.narrator, "no usable advice"), [
      "voice-cast: single — the model gave no usable advice",
    ]);
  }
  const decision = decideVoiceCast({
    scenes,
    analysis,
    language: opts.language,
    narrator: opts.narrator,
    declared,
  });
  if (decision.mode === "single") {
    if (!opts.dryRun) {
      await writeVoiceCastRecord(opts.projectRoot, {
        language: opts.language,
        mode: decision.mode,
        reason: decision.reason,
        narrator: decision.narrator,
        cast: decision.cast,
        dialogue: decision.dialogue,
        digest,
      });
    }
    return keep(decision, [
      `voice-cast: single — ${decision.reason}`,
      ...lines,
    ]);
  }
  if (opts.dryRun === true) {
    return keep(decision, [
      `voice-cast (dry-run): multi — ${decision.reason}`,
      ...lines,
    ]);
  }

  if (opts.synthesize === null) {
    // The decision is made; the dub is another stage. Record it so the
    // next rebuild reads the answer instead of asking again (PR 07).
    await writeVoiceCastRecord(opts.projectRoot, {
      language: opts.language,
      mode: decision.mode,
      reason: decision.reason,
      narrator: decision.narrator,
      cast: decision.cast,
      dialogue: decision.dialogue,
      digest,
    });
    return keep(decision, [`voice-cast: multi — ${decision.reason}`, ...lines]);
  }
  lines.unshift(`voice-cast: multi — ${decision.reason}`);
  lines.push(
    ...(await applyVoiceCast({
      projectRoot: opts.projectRoot,
      article: opts.article,
      decision,
      language: opts.language,
      narrator: opts.narrator,
      synthesize: opts.synthesize,
    })),
  );
  return keep(decision, lines);
}

/** The dub half, on its own: rebuild the WAVs of every scene that carries
 *  a character line and record the cast. Split from `runVoiceCast` so make
 *  can re-run TTS for rewritten narrations BETWEEN deciding and dubbing. */
export async function applyVoiceCast(opts: {
  projectRoot: string;
  article: ParsedArticle;
  decision: VoiceCastDecision;
  language: string;
  narrator: NarratorVoice;
  synthesize: SynthesizeSegment;
}): Promise<string[]> {
  const lines: string[] = [];
  for (const [role, voice] of Object.entries(opts.decision.cast)) {
    lines.push(`  ${role}: ${voice.voice} ${voice.rate}`);
  }
  const audioDir = path.join(opts.projectRoot, "assets", "audio");
  await mkdir(audioDir, { recursive: true });
  const dubbed: Record<string, { segments: number; voices: number }> = {};
  const workDir = await mkdtemp(path.join(tmpdir(), "voice-cast-"));
  try {
    for (const { id, narration } of opts.article.scenes) {
      if (opts.decision.dialogue[id] === undefined) continue;
      const roles = opts.decision.dialogue[id] ?? {};
      const target = path.join(audioDir, `${id}.wav`);
      const segmentCount = segmentsFor(narration, roles).length;
      // PR 07: a scene whose WAV already carries this dub is left alone.
      // Re-dubbing it re-synthesizes the same segments — spend the
      // provider calls zero times on an unchanged rebuild.
      const already = await alreadyDubbed(target, segmentCount);
      if (already !== null) {
        dubbed[id] = already;
        lines.push(`  ${id}: already dubbed — skipped`);
        continue;
      }
      const sceneDir = path.join(workDir, id);
      await mkdir(sceneDir);
      const done = await revoiceScene({
        scene: { id, narration },
        decision: opts.decision,
        narrator: opts.narrator,
        synthesize: opts.synthesize,
        target,
        workDir: sceneDir,
      });
      // Keep the cache key: the narration did not change, only who speaks.
      const sidecarPath = `${target}.json`;
      const sidecar: Record<string, unknown> = await readFile(
        sidecarPath,
        "utf8",
      )
        .then((text) => JSON.parse(text) as Record<string, unknown>)
        .catch(() => ({}));
      await writeFile(
        sidecarPath,
        `${JSON.stringify(
          {
            ...sidecar,
            synthesizedAt: new Date().toISOString(),
            voiceCast: {
              multi: true,
              segments: done.segments,
              voices: done.voices,
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      dubbed[id] = { segments: done.segments, voices: done.voices };
      lines.push(
        `  ${id}: ${done.segments} segment(s), ${done.voices} voice(s) → ${path.relative(opts.projectRoot, target)}`,
      );
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  const scenes = opts.article.scenes.map(({ id, narration }) => ({
    id,
    narration,
  }));
  const digest = voiceCastDigest({
    scenes,
    language: opts.language,
    declared: declaredVoices({
      article: opts.article,
      projectRoot: opts.projectRoot,
      language: opts.language,
    }),
    narrator: opts.narrator,
  });
  await writeVoiceCastRecord(opts.projectRoot, {
    language: opts.language,
    mode: opts.decision.mode,
    reason: opts.decision.reason,
    narrator: opts.narrator,
    cast: opts.decision.cast,
    dialogue: opts.decision.dialogue,
    digest,
    dubbed,
  });
  return lines;
}
