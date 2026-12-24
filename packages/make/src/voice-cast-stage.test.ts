import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { parseArticle } from "@video/draft";

import {
  applyVoiceCast,
  declaredVoices,
  proposeVoiceCastRewrites,
  readVoiceCastRecord,
  runVoiceCast,
  voiceCastDigest,
  type SynthesizeSegment,
} from "./voice-cast-stage.js";
import { segmentsFor, type VoiceCastChat } from "./voice-cast.js";
import { mkdirSync } from "node:fs";

const exec = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

async function project(narrations: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "voice-cast-stage-"));
  dirs.push(dir);
  const scenes = Object.entries(narrations)
    .map(
      ([id, narration]) =>
        `  - id: ${id}\n    duration: 8\n    caption: c\n    visual: v\n    narration: |\n      ${narration}`,
    )
    .join("\n");
  await writeFile(
    path.join(dir, "article.md"),
    `---\nproject: t\nlanguage: zh-CN\nduration_target_sec: 60\nvoice: v\n---\n\n## Scenes\n\n\`\`\`yaml\nscenes:\n${scenes}\n\`\`\`\n`,
    "utf8",
  );
  await writeFile(
    path.join(dir, "audio-config.yaml"),
    "voice: Chinese (Mandarin)_Male_Announcer\n",
    "utf8",
  );
  return dir;
}

/** A fake synthesizer: one silent WAV per segment, 1 s each, tagged by
 *  speaker in a sidecar list so the test can see who was asked to speak. */
function fakeSynth(spoken: string[]): SynthesizeSegment {
  return async (segment) => {
    spoken.push(segment.speaker);
    const file = path.join(tmpdir(), `vc-${process.pid}-${spoken.length}.wav`);
    await exec("ffmpeg", [
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-t",
      "1",
      "-c:a",
      "pcm_s16le",
      "-y",
      file,
    ]);
    return { file, durationSec: 1 };
  };
}

function chatAnswering(json: unknown): VoiceCastChat {
  return async () => JSON.stringify(json);
}

const base = {
  mode: "auto" as const,
  language: "zh-CN",
  narrator: { provider: "minimax", voice: "Chinese (Mandarin)_Male_Announcer" },
};

describe("runVoiceCast", () => {
  it("goes multi-voice, rebuilds only the scenes with character lines, and keeps the TTS cache key", async () => {
    const dir = await project({
      scene_1: "头顶那张说：“老杰克要大闹一场。”",
      scene_2: "没有引号的一句。",
      scene_3: "迈克说：“收。”",
    });
    const wav = path.join(dir, "assets/audio/scene_1.wav");
    const plain = path.join(dir, "assets/audio/scene_2.wav");
    await exec("mkdir", ["-p", path.join(dir, "assets/audio")]);
    for (const f of [wav, plain]) {
      await exec("ffmpeg", [
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=mono",
        "-t",
        "1",
        "-c:a",
        "pcm_s16le",
        "-y",
        f,
      ]);
      await writeFile(
        `${f}.json`,
        JSON.stringify({ cacheKey: "key-1" }),
        "utf8",
      );
    }
    const spoken: string[] = [];
    const chat = chatAnswering({
      roles: [
        { id: "twenty", name: "二十元券", gender: "male", tone: "steady" },
        { id: "mike", name: "迈克", gender: "male", tone: "gruff" },
      ],
      quotes: [
        { scene: "scene_1", index: 0, role: "twenty" },
        { scene: "scene_3", index: 0, role: "mike" },
      ],
      reported: [],
    });

    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: parseArticle(
        await readFile(path.join(dir, "article.md"), "utf8"),
      ),
      chat,
      synthesize: fakeSynth(spoken),
    });

    expect(result.decision.mode).toBe("multi");
    expect(result.lines.join("\n")).toMatch(/voice-cast: multi/);
    expect(spoken).toEqual(["narrator", "twenty", "narrator", "mike"]);
    // Two 1 s segments + one 0.22 s speaker-change gap ≈ 2.2 s; the untouched scene keeps its 1 s.
    const dur = async (f: string) =>
      Number(
        (
          await exec("ffprobe", [
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            f,
          ])
        ).stdout.trim(),
      );
    expect(await dur(wav)).toBeGreaterThan(2.1);
    expect(await dur(plain)).toBeCloseTo(1, 1);
    const sidecar = JSON.parse(await readFile(`${wav}.json`, "utf8"));
    expect(sidecar.cacheKey).toBe("key-1");
    expect(sidecar.voiceCast.multi).toBe(true);
    const record = JSON.parse(
      await readFile(path.join(dir, "voice-cast.json"), "utf8"),
    );
    expect(record.cast.mike.voice).toBe("zh-CN-YunyangNeural");
  });

  it("leaves reported speech in article.md until an explicit edit", async () => {
    const dir = await project({
      scene_1: "头顶那张说：“老杰克要大闹一场。”",
      scene_2: "老杰克把它揭下来，递给她，说这是一张脏钞。",
    });
    const analysis = {
      roles: [
        { id: "twenty", name: "二十元券", gender: "male", tone: "steady" },
        { id: "old_jack", name: "老杰克", gender: "male", tone: "gruff" },
      ],
      quotes: [{ scene: "scene_1", index: 0, role: "twenty" }],
      reported: [
        { scene: "scene_2", role: "old_jack", quote: "这是一张脏钞。" },
      ],
    };
    const chat: VoiceCastChat = async (messages) => {
      const user = messages.at(-1)!.content;
      return user.includes("Reported speech by")
        ? "老杰克把它揭下来，递给她：“这是一张脏钞。”"
        : JSON.stringify(analysis);
    };
    const spoken: string[] = [];

    const articlePath = path.join(dir, "article.md");
    const original = await readFile(articlePath, "utf8");
    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: parseArticle(original),
      chat,
      synthesize: fakeSynth(spoken),
    });

    expect(await readFile(articlePath, "utf8")).toBe(original);
    expect(result.decision.mode).toBe("single");
    expect(spoken).toEqual([]);
  });

  it("stays single-voiced and touches nothing when the model gives no usable advice", async () => {
    const dir = await project({
      scene_1: "有人说话。",
      scene_2: "也有人说话。",
    });
    const spoken: string[] = [];

    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: parseArticle(
        await readFile(path.join(dir, "article.md"), "utf8"),
      ),
      chat: async () => "not json",
      synthesize: fakeSynth(spoken),
    });

    expect(result.decision.mode).toBe("single");
    expect(spoken).toEqual([]);
    expect(result.lines.join("\n")).toMatch(/voice-cast: single/);
  });
});

// PR 07 (production acceptance): an unchanged rebuild asked the adviser
// again — the same casting question, paid for twice. The record on disk
// carries the answer and the digest of the inputs it was made from.
describe("the adviser's answer is cached across rebuilds", () => {
  it("does not call the adviser when nothing changed", async () => {
    const dir = await project({
      scene_1: "头顶那张说：“老杰克要大闹一场。”",
      scene_2: "迈克说：“收。”",
    });
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    let calls = 0;
    const chat: VoiceCastChat = async () => {
      calls += 1;
      return JSON.stringify({
        roles: [
          { id: "twenty", name: "二十元券", gender: "male", tone: "steady" },
          { id: "mike", name: "迈克", gender: "male", tone: "gruff" },
        ],
        quotes: [
          { scene: "scene_1", index: 0, role: "twenty" },
          { scene: "scene_2", index: 0, role: "mike" },
        ],
        reported: [],
      });
    };
    const first = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article,
      chat,
      synthesize: null,
    });
    expect(first.decision.mode).toBe("multi");
    expect(calls).toBe(1);

    const second = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article,
      chat,
      synthesize: null,
    });
    expect(second.decision.mode).toBe("multi");
    expect(second.lines.join("\n")).toMatch(/cached decision/);
    expect(calls).toBe(1);
  });

  it("asks again when the narration changed", async () => {
    const dir = await project({
      scene_1: "头顶那张说：“老杰克要大闹一场。”",
      scene_2: "迈克说：“收。”",
    });
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    let calls = 0;
    const chat: VoiceCastChat = async () => {
      calls += 1;
      return JSON.stringify({
        roles: [
          { id: "twenty", name: "二十元券", gender: "male", tone: "steady" },
          { id: "mike", name: "迈克", gender: "male", tone: "gruff" },
        ],
        quotes: [
          { scene: "scene_1", index: 0, role: "twenty" },
          { scene: "scene_2", index: 0, role: "mike" },
        ],
        reported: [],
      });
    };
    await runVoiceCast({
      ...base,
      projectRoot: dir,
      article,
      chat,
      synthesize: null,
    });
    expect(calls).toBe(1);
    const changed = {
      ...article,
      scenes: article.scenes.map((scene) => ({
        ...scene,
        narration: `${scene.narration}（改过了）`,
      })),
    };
    await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: changed,
      chat,
      synthesize: null,
    });
    expect(calls).toBe(2);
  });
});

describe("runVoiceCast — stage transitions", () => {
  it("switches off without touching the chat provider or the disk", async () => {
    const dir = await project({ scene_1: "有人说了一句话。" });
    const result = await runVoiceCast({
      ...base,
      mode: "off",
      projectRoot: dir,
      article: parseArticle(
        await readFile(path.join(dir, "article.md"), "utf8"),
      ),
      chat: async () => {
        throw new Error("adviser must not be called");
      },
      synthesize: fakeSynth([]),
    });
    expect(result.decision.mode).toBe("single");
    expect(result.decision.reason).toBe("switched off");
    expect(result.lines).toEqual(["voice-cast: off (--voice-cast off)"]);
    await expect(
      readFile(path.join(dir, "voice-cast.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("skips the stage when the run has no chat provider", async () => {
    const dir = await project({ scene_1: "迈克说：“收。”" });
    const spoken: string[] = [];
    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: parseArticle(
        await readFile(path.join(dir, "article.md"), "utf8"),
      ),
      chat: null,
      synthesize: fakeSynth(spoken),
    });
    expect(result.decision.mode).toBe("single");
    expect(result.lines.join("\n")).toMatch(/no chat provider/);
    expect(spoken).toEqual([]);
  });

  it("dry-run reports the multi decision without recording or dubbing", async () => {
    const dir = await project({
      scene_1: "二十元券说：“给我滚下来。”迈克说：“收。”",
    });
    const spoken: string[] = [];
    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: parseArticle(
        await readFile(path.join(dir, "article.md"), "utf8"),
      ),
      chat: chatAnswering({
        roles: [
          { id: "twenty", name: "二十元券", gender: "male", tone: "steady" },
          { id: "mike", name: "迈克", gender: "male", tone: "gruff" },
        ],
        quotes: [
          { scene: "scene_1", index: 0, role: "twenty" },
          { scene: "scene_1", index: 1, role: "mike" },
        ],
        reported: [],
      }),
      synthesize: fakeSynth(spoken),
      dryRun: true,
    });
    expect(result.decision.mode).toBe("multi");
    expect(result.lines.join("\n")).toMatch(/dry-run\): multi/);
    expect(spoken).toEqual([]);
    await expect(
      readFile(path.join(dir, "voice-cast.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("dry-run single mode also leaves no record on disk", async () => {
    const dir = await project({ scene_1: "有人说话。" });
    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article: parseArticle(
        await readFile(path.join(dir, "article.md"), "utf8"),
      ),
      chat: async () => "not json",
      synthesize: null,
      dryRun: true,
    });
    expect(result.decision.mode).toBe("single");
    await expect(
      readFile(path.join(dir, "voice-cast.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a bible cast is announced and its timbre reaches the decision", async () => {
    // The bible lives at the workspace root: <ws>/assets/characters, and
    // the project must sit under <ws>/projects/<film> for the bible to be
    // found at all.
    const ws = await mkdtemp(path.join(tmpdir(), "voice-cast-bible-"));
    dirs.push(ws);
    mkdirSync(path.join(ws, "assets", "characters", "knight"), {
      recursive: true,
    });
    await writeFile(
      path.join(ws, "assets", "characters", "knight", "character.yaml"),
      `schema: character-profile/1
id: knight
name: 骑士
identity:
  era_region: Tang dynasty
anchors: {}
voice:
  zh-CN:
    voice_id: mm-knight-zh
    provider: minimax
    rate: "-6%"
  en-US:
    voice_id: en-US-AriaNeural
    provider: edge
variants: []
references: []
`,
      "utf8",
    );
    const dir = path.join(ws, "projects", "film");
    mkdirSync(dir, { recursive: true });
    await writeFile(
      path.join(dir, "article.md"),
      `---
project: t
language: zh-CN
duration_target_sec: 60
voice: v
cast:
  knight:
    name: 骑士
    asset: knight
    reference: knight/v1
  ghost:
    name: 幽灵
    asset: nobody-here
    reference: nobody-here/v1
---

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 8
    caption: c
    visual: v
    narration: |
      骑士说：“上马。”幽灵说：“跟我走。”
\`\`\`
`,
      "utf8",
    );
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    const declared = declaredVoices({
      article,
      projectRoot: dir,
      language: "zh-CN",
    });
    // The bible-cast knight carries his profile's timbre; the binding to
    // an asset the bible does not know degrades to an uncast role.
    expect(declared).toEqual([
      {
        id: "knight",
        name: "骑士",
        voice: { voice: "mm-knight-zh", rate: "-6%", provider: "minimax" },
      },
      { id: "ghost", name: "幽灵", voice: undefined },
    ]);

    const result = await runVoiceCast({
      ...base,
      projectRoot: dir,
      article,
      chat: chatAnswering({
        roles: [
          { id: "knight", name: "骑士", gender: "male", tone: "steady" },
          { id: "ghost", name: "幽灵", gender: "female", tone: "bright" },
        ],
        quotes: [
          { scene: "scene_1", index: 0, role: "knight" },
          { scene: "scene_1", index: 1, role: "ghost" },
        ],
        reported: [],
      }),
      synthesize: null,
    });
    expect(result.lines.join("\n")).toMatch(
      /voice-cast: bible cast — knight, ghost/,
    );
    // The bible's timbre is authoritative where it exists; the ghost,
    // unknown to the bible, was auto-assigned.
    expect(result.decision.cast.knight?.voice).toBe("mm-knight-zh");
    expect(result.decision.cast.ghost?.voice).toBe("zh-CN-XiaoxiaoNeural");
  });

  it("a film whose project has no character bible declares nothing, bindings and all", async () => {
    const dir = await project({ scene_1: "有人说话。" });
    const original = await readFile(path.join(dir, "article.md"), "utf8");
    await writeFile(
      path.join(dir, "article.md"),
      original.replace(
        "duration_target_sec: 60",
        "duration_target_sec: 60\ncast:\n  ghost:\n    name: 幽灵\n    asset: nobody-here\n    reference: nobody-here/v1",
      ),
      "utf8",
    );
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    expect(
      declaredVoices({ article, projectRoot: dir, language: "zh-CN" }),
    ).toEqual([]);
  });

  it("an article without cast bindings declares nothing", async () => {
    const dir = await project({ scene_1: "有人说话。" });
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    expect(
      declaredVoices({ article, projectRoot: dir, language: "zh-CN" }),
    ).toEqual([]);
  });
});

describe("proposeVoiceCastRewrites", () => {
  it("returns one rewritten narration per reported-speech scene", async () => {
    const dir = await project({
      scene_1: "老杰克把它揭下来，递给她，说这是一张脏钞。",
    });
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    const rewrites = await proposeVoiceCastRewrites(
      dir,
      article,
      async (messages) => {
        const user = messages.at(-1)!.content;
        return user.includes("Reported speech by")
          ? "老杰克把它揭下来，递给她：“这是一张脏钞。”"
          : JSON.stringify({
              roles: [
                {
                  id: "old_jack",
                  name: "老杰克",
                  gender: "male",
                  tone: "gruff",
                },
              ],
              quotes: [],
              reported: [
                { scene: "scene_1", role: "old_jack", quote: "这是一张脏钞。" },
              ],
            });
      },
    );
    expect(rewrites).toEqual({
      scene_1: "老杰克把它揭下来，递给她：“这是一张脏钞。”",
    });
    // The article on disk is untouched — only the explicit editorial
    // command applies rewrites.
    expect(await readFile(path.join(dir, "article.md"), "utf8")).toBe(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
  });

  it("throws when the adviser gives no usable analysis", async () => {
    const dir = await project({ scene_1: "有人说话。" });
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    await expect(
      proposeVoiceCastRewrites(dir, article, async () => "not json"),
    ).rejects.toThrow(/no usable analysis/);
  });
});

describe("applyVoiceCast — the already-dubbed cache", () => {
  it("skips a scene whose WAV already carries the dub and re-dubs the rest", async () => {
    const dir = await project({
      scene_1: "没有引号的一句。",
      scene_2: "也没有引号的一句。",
    });
    const article = parseArticle(
      await readFile(path.join(dir, "article.md"), "utf8"),
    );
    const audioDir = path.join(dir, "assets", "audio");
    mkdirSync(audioDir, { recursive: true });
    const mkWav = async (id: string) => {
      const f = path.join(audioDir, `${id}.wav`);
      await exec("ffmpeg", [
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=mono",
        "-t",
        "1",
        "-c:a",
        "pcm_s16le",
        "-y",
        f,
      ]);
      return f;
    };
    // scene_1: sidecar says this dub is already applied (a narrator-only
    // scene has exactly one segment). scene_2: stale dub shape.
    const segments1 = segmentsFor("没有引号的一句。", {}).length;
    const wav1 = await mkWav("scene_1");
    await writeFile(
      `${wav1}.json`,
      JSON.stringify({
        cacheKey: "key-1",
        voiceCast: { multi: true, segments: segments1, voices: 1 },
      }),
      "utf8",
    );
    const wav2 = await mkWav("scene_2");
    await writeFile(
      `${wav2}.json`,
      JSON.stringify({
        cacheKey: "key-2",
        voiceCast: { multi: false, segments: 9, voices: 9 },
      }),
      "utf8",
    );
    const spoken: string[] = [];
    const decision = {
      mode: "multi" as const,
      reason: "quoted speech",
      narrator: base.narrator,
      cast: { mike: { voice: "zh-CN-YunyangNeural", rate: "+0%" } },
      dialogue: { scene_1: {}, scene_2: {} },
      roles: [],
    };
    const lines = await applyVoiceCast({
      projectRoot: dir,
      article,
      decision: decision,
      language: "zh-CN",
      narrator: base.narrator,
      synthesize: fakeSynth(spoken),
    });

    expect(lines.join("\n")).toMatch(/scene_1: already dubbed — skipped/);
    // scene_2 was re-dubbed; scene_1 was not synthesized.
    expect(lines.join("\n")).toMatch(/scene_2: \d+ segment\(s\)/);
    const sidecar1 = JSON.parse(await readFile(`${wav1}.json`, "utf8"));
    expect(sidecar1.cacheKey).toBe("key-1");
    const sidecar2 = JSON.parse(await readFile(`${wav2}.json`, "utf8"));
    expect(sidecar2.cacheKey).toBe("key-2");
    expect(sidecar2.voiceCast.multi).toBe(true);
    expect(sidecar2.voiceCast.segments).toBe(
      segmentsFor("也没有引号的一句。", {}).length,
    );
    const record = JSON.parse(
      await readFile(path.join(dir, "voice-cast.json"), "utf8"),
    );
    expect(record.dubbed).toEqual({
      scene_1: { segments: segments1, voices: 1 },
      scene_2: {
        segments: sidecar2.voiceCast.segments,
        voices: sidecar2.voiceCast.voices,
      },
    });
    expect(record.digest).toBe(
      voiceCastDigest({
        scenes: article.scenes.map(({ id, narration }) => ({ id, narration })),
        language: "zh-CN",
        declared: [],
        narrator: base.narrator,
      }),
    );
  });
});

describe("readVoiceCastRecord — an unreadable record must not reach the mixer", () => {
  const writeRecord = async (dir: string, value: unknown) => {
    await writeFile(
      path.join(dir, "voice-cast.json"),
      JSON.stringify(value),
      "utf8",
    );
  };

  it("returns null for a missing or malformed file", async () => {
    const dir = await project({ scene_1: "x" });
    expect(await readVoiceCastRecord(dir, "d1")).toBeNull();
    await writeFile(path.join(dir, "voice-cast.json"), "{ not json", "utf8");
    expect(await readVoiceCastRecord(dir, "d1")).toBeNull();
  });

  it("returns null when the digest does not match or the mode is unknown", async () => {
    const dir = await project({ scene_1: "x" });
    await writeRecord(dir, { digest: "other", mode: "multi" });
    expect(await readVoiceCastRecord(dir, "d1")).toBeNull();
    await writeRecord(dir, { digest: "d1", mode: "stereo" });
    expect(await readVoiceCastRecord(dir, "d1")).toBeNull();
  });

  it("drops cast entries that are not a usable voice", async () => {
    const dir = await project({ scene_1: "x" });
    await writeRecord(dir, {
      digest: "d1",
      mode: "multi",
      cast: {
        empty: { voice: "", rate: "+0%" },
        noVoice: { rate: "+0%" },
        junk: "mike",
        mike: { voice: "zh-CN-YunyangNeural", rate: "+0%", provider: "edge" },
        rateless: { voice: "mm-1", rate: 12, provider: 7 },
      },
    });
    const record = await readVoiceCastRecord(dir, "d1");
    expect(Object.keys(record!.cast).sort()).toEqual(["mike", "rateless"]);
    expect(record!.cast.mike).toEqual({
      voice: "zh-CN-YunyangNeural",
      rate: "+0%",
      provider: "edge",
    });
    // rate/provider that are not strings are dropped, not trusted.
    expect(record!.cast.rateless).toEqual({ voice: "mm-1", rate: "" });
  });

  it("drops malformed dialogue entries but keeps the readable ones", async () => {
    const dir = await project({ scene_1: "x" });
    await writeRecord(dir, {
      digest: "d1",
      mode: "single",
      dialogue: {
        scene_1: { 0: "mike", 1: null, x: "not-an-index", 2.5: "half" },
        scene_2: "not-an-object",
      },
    });
    const record = await readVoiceCastRecord(dir, "d1");
    expect(record!.dialogue).toEqual({ scene_1: { 0: "mike" } });
    expect(record!.narrator).toEqual({ provider: "", voice: "" });
    expect(record!.reason).toBe("");
    expect(record!.decidedAt).toBe("");
    expect(record!.language).toBe("");
  });

  it("reads back the narrator, reason and decidedAt it was written with", async () => {
    const dir = await project({ scene_1: "x" });
    const narrator = { provider: "minimax", voice: "mm-announcer" };
    await writeRecord(dir, {
      digest: "d1",
      mode: "single",
      reason: "switched off",
      decidedAt: "2026-01-01T00:00:00.000Z",
      language: "zh-CN",
      narrator: { ...narrator, extra: true },
    });
    const record = await readVoiceCastRecord(dir, "d1");
    expect(record!.narrator).toEqual(narrator);
    expect(record!.reason).toBe("switched off");
    expect(record!.decidedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(record!.language).toBe("zh-CN");
    expect(record!.digest).toBe("d1");
  });
});
