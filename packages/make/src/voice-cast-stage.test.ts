import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { parseArticle } from "@video/draft";

import { runVoiceCast, type SynthesizeSegment } from "./voice-cast-stage.js";
import type { VoiceCastChat } from "./voice-cast.js";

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
    await runVoiceCast({ ...base, projectRoot: dir, article, chat, synthesize: null });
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
