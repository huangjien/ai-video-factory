/** The voice-cast STAGE: one place that decides, rewrites if needed, and
 *  re-voices a film's scenes. `voice-cast.ts` holds the pure rule; this
 *  module is the I/O around it — the model call, article.md, the scene
 *  WAVs and their TTS sidecars.
 *
 *  Like the rest of the decision layer it never fails a render: no model,
 *  no advice, or a rewrite that does not validate all leave the film
 *  single-voiced, exactly as it would have been without this stage. */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  applyVoiceCastRewrite,
  decideVoiceCast,
  rewriteReportedSpeech,
  segmentsFor,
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
  /** True when article.md was rewritten (reported speech → quotes). */
  rewritten: boolean;
  /** The article as it now reads — `opts.article` when nothing changed. */
  article: ParsedArticle;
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
  const parts: { file: string; speaker: string }[] = [];
  for (const [i, segment] of segments.entries()) {
    const voice =
      segment.speaker === "narrator"
        ? { voice: opts.narrator.voice }
        : opts.decision.cast[segment.speaker]!;
    const done = await opts.synthesize(segment, voice);
    const wav = path.join(opts.workDir, `${String(i).padStart(4, "0")}.wav`);
    await toMonoWav(done.file, wav);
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
        parts[i - 1]!.speaker === part.speaker
          ? PAUSE_SAME_SPEAKER_SEC
          : PAUSE_SPEAKER_CHANGE_SEC;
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

export async function runVoiceCast(opts: {
  projectRoot: string;
  article: ParsedArticle;
  language: string;
  mode: "auto" | "on" | "off";
  narrator: NarratorVoice;
  /** Null when the run has no chat provider (`--fake`): the stage is skipped. */
  chat: VoiceCastChat | null;
  /** Null to decide (and rewrite) without touching audio. */
  synthesize: SynthesizeSegment | null;
  dryRun?: boolean | undefined;
}): Promise<VoiceCastStageResult> {
  const scenesOf = (a: ParsedArticle): VoiceCastScene[] =>
    a.scenes.map(({ id, narration }) => ({ id, narration }));
  const keep = (
    decision: VoiceCastDecision,
    lines: string[],
    article: ParsedArticle = opts.article,
    rewritten = false,
  ): VoiceCastStageResult => ({ decision, lines, article, rewritten });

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

  let article = opts.article;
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
  const analysis = await analyzeVoiceCast({
    scenes: scenesOf(article),
    language: opts.language,
    chat: opts.chat,
    declared,
  });
  if (analysis === null) {
    return keep(singleDecision(opts.narrator, "no usable advice"), [
      "voice-cast: single — the model gave no usable advice",
    ]);
  }
  let decision = decideVoiceCast({
    scenes: scenesOf(article),
    analysis,
    language: opts.language,
    narrator: opts.narrator,
    declared,
  });
  let rewritten = false;

  // Reported speech is the only thing a quote-less script lacks. Rewrite
  // it, then decide again on the article as it now reads.
  if (
    decision.mode === "single" &&
    analysis.reported.length > 0 &&
    opts.dryRun !== true
  ) {
    const rewrites = await rewriteReportedSpeech({
      scenes: scenesOf(article),
      reported: analysis.reported,
      language: opts.language,
      chat: opts.chat,
    });
    const ids = Object.keys(rewrites);
    if (ids.length > 0) {
      article = {
        ...article,
        scenes: await applyVoiceCastRewrite(opts.projectRoot, rewrites),
      };
      decision = decideVoiceCast({
        scenes: scenesOf(article),
        analysis: {
          ...analysis,
          quotes: [
            ...analysis.quotes,
            ...ids.map((scene) => ({
              scene,
              index: rewrites[scene]!.index,
              role: rewrites[scene]!.role,
            })),
          ],
        },
        language: opts.language,
        narrator: opts.narrator,
        declared,
      });
      rewritten = true;
      lines.push(
        `article.md: ${ids.length} reported line(s) turned into quotes (original kept as article.md.bak)`,
      );
    }
  }

  if (decision.mode === "single") {
    return keep(
      decision,
      [`voice-cast: single — ${decision.reason}`, ...lines],
      article,
      rewritten,
    );
  }
  if (opts.dryRun === true) {
    return keep(
      decision,
      [`voice-cast (dry-run): multi — ${decision.reason}`, ...lines],
      article,
      rewritten,
    );
  }

  if (opts.synthesize === null) {
    return keep(
      decision,
      [`voice-cast: multi — ${decision.reason}`, ...lines],
      article,
      rewritten,
    );
  }
  lines.unshift(`voice-cast: multi — ${decision.reason}`);
  lines.push(
    ...(await applyVoiceCast({
      projectRoot: opts.projectRoot,
      article,
      decision,
      language: opts.language,
      narrator: opts.narrator,
      synthesize: opts.synthesize,
    })),
  );
  return keep(decision, lines, article, rewritten);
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
  const workDir = await mkdtemp(path.join(tmpdir(), "voice-cast-"));
  try {
    for (const { id, narration } of opts.article.scenes) {
      if (opts.decision.dialogue[id] === undefined) continue;
      const sceneDir = path.join(workDir, id);
      await mkdir(sceneDir);
      const target = path.join(audioDir, `${id}.wav`);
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
      lines.push(
        `  ${id}: ${done.segments} segment(s), ${done.voices} voice(s) → ${path.relative(opts.projectRoot, target)}`,
      );
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  await writeFile(
    path.join(opts.projectRoot, "voice-cast.json"),
    `${JSON.stringify(
      {
        decidedAt: new Date().toISOString(),
        language: opts.language,
        mode: opts.decision.mode,
        reason: opts.decision.reason,
        narrator: opts.narrator,
        cast: opts.decision.cast,
        dialogue: opts.decision.dialogue,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return lines;
}
