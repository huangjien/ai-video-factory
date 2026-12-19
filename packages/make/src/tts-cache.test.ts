import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { runMake, ttsCacheKey } from "./index.js";
import { effectiveTtsVoice, ttsCacheModelFor } from "./tts-cache.js";
import type { TtsCacheKeyInput } from "./tts-cache.js";

/** The cache key for a scene, with only the inputs a test cares about
 *  changed. Every input is stated: the formula takes them all, and a
 *  forgotten one is a cache miss, not a no-op. */
function key(overrides: Partial<TtsCacheKeyInput> = {}): string {
  return ttsCacheKey({
    narration: "n",
    voice: "v",
    pauseSec: 0.3,
    providerName: "edge",
    language: "zh-CN",
    voiceboxSpeed: undefined,
    voiceboxSentencePauseSec: undefined,
    holdAfterSec: undefined,
    leadInSec: undefined,
    model: undefined,
    ...overrides,
  });
}

/** Regression: runTts used to skip on WAV existence, so any re-draft or
 * narration edit kept narrating the OLD text — audio desynced from the
 * picture and subtitles. The cache must key on narration content. */
describe("runTts — narration-hash cache (audio never goes stale)", () => {
  let dir: string;

  const articleOf = (n2: string) => `---
project: tts-cache
language: zh-CN
duration_target_sec: 20
voice: zh-CN-YunjianNeural
---

# 标题

> **Hook** (≤20s): 开场。

## 1. 第一节

正文一。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 列表要点
    narration: 第一场的话。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 列表要点
    narration: ${n2}
\`\`\`
`;

  const audioConfig = "voice: zh-CN-YunjianNeural\nbgm: calm\n";

  const writeInputs = async (n2: string) => {
    await writeFile(path.join(dir, "article.md"), articleOf(n2), "utf8");
    await writeFile(path.join(dir, "audio-config.yaml"), audioConfig, "utf8");
  };

  const wavs = async () =>
    (await readFile(path.join(dir, "assets", "audio", "scene_2.wav"))).length;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-tts-cache-"));
    await mkdir(path.join(dir, "audio-assets"), { recursive: true });
    await writeInputs("第二场最初的话。");
    await runMake({ projectRoot: dir, fake: true, dryRun: false });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("synthesizes on first run and writes the cache sidecar", async () => {
    const sidecar = await readFile(
      path.join(dir, "assets", "audio", "scene_2.wav.json"),
      "utf8",
    );
    expect(JSON.parse(sidecar).cacheKey).toMatch(/^sha256:/);
  });

  it("skips unchanged narration (no re-synthesis despite step rerun)", async () => {
    await writeInputs("第二场最初的话。");
    const report = await runMake({
      projectRoot: dir,
      fake: true,
      dryRun: false,
    });
    const tts = report.steps.find((s) => s.name === "tts");
    // Rewriting article.md bumps its mtime, so the STEP may re-run — but
    // the per-scene cache must hold: zero WAVs re-synthesized.
    expect(tts?.outputs ?? []).toEqual([]);
  });

  it("re-synthesizes ONLY the scene whose narration changed", async () => {
    await writeInputs("第二场全新的话，和以前完全不同。");
    const report = await runMake({
      projectRoot: dir,
      fake: true,
      dryRun: false,
    });
    const tts = report.steps.find((s) => s.name === "tts");
    expect(tts?.status).toBe("ran");
    expect(tts?.outputs).toEqual(["assets/audio/scene_2.wav"]);
    expect(await wavs()).toBeGreaterThan(0);
  });

  it("re-synthesizes a legacy WAV that has no sidecar", async () => {
    await rm(path.join(dir, "assets", "audio", "scene_2.wav.json"));
    const report = await runMake({
      projectRoot: dir,
      fake: true,
      dryRun: false,
    });
    const tts = report.steps.find((s) => s.name === "tts");
    expect(tts?.outputs).toContain("assets/audio/scene_2.wav");
  });
});

describe("ttsCacheKey — provider + language namespacing", () => {
  it("pins the post-language formula (edge, zh-CN)", () => {
    // Pinned 2026-10-18 from the formula WITH language — cloned/custom
    // voice ids don't encode locale the way Edge ids do, so language
    // joined the key. This intentionally retired the pre-language pin:
    // every sidecar written before re-synthesizes once (all Edge, free).
    //
    // 2026-10-19: the provider revision joined the key too — the voicebox
    // sentence stitch and the local playback-rate stretch both changed the
    // output for identical inputs, and the key could not otherwise see
    // that. The pin moves with it.
    expect(
      key({
        narration: "第一场的话。",
        voice: "zh-CN-YunjianNeural",
        pauseSec: undefined,
      }),
    ).toBe(
      "sha256:f777874af3eceaf8fbe37d91623e95807fee37109ea04f2a3bf06a309e3b9770",
    );
  });

  it("changes the key when the provider revision moves", () => {
    const before = key({ providerName: "voicebox" });
    expect(before).not.toBe(key({ providerName: "voicebox", holdAfterSec: 0 }));
  });

  it("differs per provider for the same voice/language/narration", () => {
    const edge = key();
    const voicebox = key({ providerName: "voicebox" });
    const fake = key({ providerName: "fake" });
    // Set: dynamic membership — three providers must hash to three keys.
    expect(new Set([edge, voicebox, fake]).size).toBe(3);
  });

  it("differs per language for the same custom voice id", () => {
    // "narrator-zh" through a clone backend carries no locale in its id —
    // zh-CN and en-US articles using it must not share cached audio.
    expect(key({ voice: "cloned-voice", providerName: "voicebox" })).not.toBe(
      key({
        voice: "cloned-voice",
        providerName: "voicebox",
        language: "en-US",
      }),
    );
  });
});

describe("ttsCacheKey — the opening beat (lead-in)", () => {
  it("changes the key when a lead-in is added", () => {
    // The lead-in silence changes the WAV's bytes, so it belongs in the
    // key — otherwise a scene that gained (or lost) its opening beat
    // would keep replaying the old audio.
    const withoutLeadIn = key();
    const withLeadIn = key({ leadInSec: 1.2 });
    expect(withLeadIn).not.toBe(withoutLeadIn);
    expect(key({ leadInSec: 1.2 })).not.toBe(key({ leadInSec: 2.4 }));
  });

  it("leaves the key untouched when no lead-in is set", () => {
    // The pinned hash above is the regression guard: adding a term that
    // is always present would re-synthesize every scene in every project.
    expect(key()).toBe(key({ leadInSec: undefined }));
  });
});

describe("ttsCacheKey — the model tier", () => {
  it("changes the key when the model changes", () => {
    // MiniMax has more than one T2A tier and the tiers are different
    // audio: speech-2.8-hd and speech-2.8-turbo produce different bytes
    // for the same (text, voice). Without the model in the key, a
    // default-tier change would silently replay the old audio forever.
    const hd = key({ providerName: "minimax-tts", model: "speech-2.8-hd" });
    const turbo = key({
      providerName: "minimax-tts",
      model: "speech-2.8-turbo",
    });
    expect(hd).not.toBe(turbo);
  });

  it("leaves the key untouched for a backend with one output", () => {
    // The pinned key above is the regression guard: a term that is
    // always present would re-synthesize every scene in every project.
    expect(key()).toBe(key({ model: undefined }));
  });

  it("names the default MiniMax tier for the minimax provider", () => {
    expect(ttsCacheModelFor("minimax-tts")).toBe("speech-2.8-hd");
    expect(ttsCacheModelFor("gemini-tts")).toBe("gemini-3.8-flash-tts");
    expect(ttsCacheModelFor("edge")).toBeUndefined();
    expect(ttsCacheModelFor("voicebox")).toBeUndefined();
  });
});

describe("effectiveTtsVoice — the fallback follows the backend", () => {
  it("uses the frontmatter voice when there is one", () => {
    expect(effectiveTtsVoice("narrator-zh", "zh-CN", "voicebox")).toBe(
      "narrator-zh",
    );
  });

  it("falls back to the voice the backend can speak", () => {
    // A voice id only means something to the backend that owns it, so
    // the fallback cannot be language-only.
    expect(effectiveTtsVoice(undefined, "zh-CN", "minimax")).toBe(
      "Chinese (Mandarin)_Male_Announcer",
    );
    expect(effectiveTtsVoice(undefined, "zh-CN", "edge")).toBe(
      "zh-CN-YunjianNeural",
    );
    expect(effectiveTtsVoice(undefined, "zh-CN", "gemini")).toBe("Charon");
    // No provider stated at all → the configured default backend's voice
    // (routing.narration.default in config/llm.yaml is MiniMax).
    expect(effectiveTtsVoice(undefined, "zh-CN")).toBe(
      "Chinese (Mandarin)_Male_Announcer",
    );
  });
});

// PR 04 — the ONE cache judgment: the dry-run impact table and the
// synthesis run consume the same verdicts, so they cannot disagree about
// identity again (the table used to trust the key alone while execution
// also required the recorded byte size).
import { computeMakeImpact } from "./index.js";
import { judgeTtsSceneCache, type TtsScene } from "./tts-cache.js";
import { truncate } from "node:fs/promises";

const JUDGE_ARTICLE = `---
project: tts-judge
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
tts_provider: fake
---

# 标题

> **Hook** (≤12s): 开场。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 列表要点
    narration: 第一场的话。
  - id: scene_2
    duration: 5
    caption: 二
    visual: 列表要点
    narration: 第二场的话。
\`\`\`
`;

describe("judgeTtsSceneCache — verdict mapping", () => {
  let dir: string;
  const sceneOf = (id: string, narration: string): TtsScene => ({
    id,
    narration,
    durationSec: 5,
    holdAfterSec: undefined,
    leadInSec: undefined,
  });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-tts-judge-"));
    await mkdir(path.join(dir, "projects", "tts-judge"), { recursive: true });
    await writeFile(
      path.join(dir, "projects", "tts-judge", "article.md"),
      JUDGE_ARTICLE,
      "utf8",
    );
    await writeFile(
      path.join(dir, "projects", "tts-judge", "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: calm\n",
      "utf8",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("synthesize → cached → resynth → undetermined follow the identity", async () => {
    const project = path.join(dir, "projects", "tts-judge");
    const report = await runMake({ projectRoot: project, fake: true });
    expect(report.steps.find((s) => s.name === "tts")?.status).toBe("ran");

    const judge = (scene: TtsScene) =>
      judgeTtsSceneCache({
        scene,
        voice: "zh-CN-YunjianNeural",
        providerName: "fake",
        language: "zh-CN",
        audioDir: path.join(project, "assets", "audio"),
      });

    // Fresh sidecars carry key + bytes: trusted cache hit.
    expect(judge(sceneOf("scene_1", "第一场的话。")).verdict).toBe("cached");
    expect(judge(sceneOf("scene_2", "第二场的话。")).verdict).toBe("cached");

    // Truncated WAV: key matches, size does not → resynth.
    const wav1 = path.join(project, "assets", "audio", "scene_1.wav");
    await truncate(wav1, 0);
    expect(judge(sceneOf("scene_1", "第一场的话。")).verdict).toBe("resynth");

    // Sidecar without a byte count (pre-PR 03): key matches, trust does
    // not exist → undetermined.
    const sidecar = JSON.parse(await readFile(`${wav1}.json`, "utf8")) as {
      cacheKey: string;
      bytes: number;
    };
    await writeFile(
      `${wav1}.json`,
      JSON.stringify({ cacheKey: sidecar.cacheKey, synthesizedAt: "x" }),
      "utf8",
    );
    expect(judge(sceneOf("scene_1", "第一场的话。")).verdict).toBe(
      "undetermined",
    );

    // No WAV at all → synthesize.
    await rm(wav1, { force: true });
    expect(judge(sceneOf("scene_1", "第一场的话。")).verdict).toBe(
      "synthesize",
    );
  });
});

describe("equivalence — impact table agrees with execution", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-tts-equiv-"));
    await mkdir(path.join(dir, "projects", "tts-judge"), { recursive: true });
    await writeFile(
      path.join(dir, "projects", "tts-judge", "article.md"),
      JUDGE_ARTICLE,
      "utf8",
    );
    await writeFile(
      path.join(dir, "projects", "tts-judge", "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: calm\n",
      "utf8",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("the table predicts the next build's spend", async () => {
    const project = path.join(dir, "projects", "tts-judge");
    await runMake({ projectRoot: project, fake: true });
    // The table judges the on-disk state; the next run consumes the same
    // state — so its per-scene spend must match the prediction exactly.
    const impact = await computeMakeImpact(project);
    const second = await runMake({
      projectRoot: project,
      fake: true,
      resume: true,
    });
    expect(impact.ttsUndetermined).toEqual([]);
    expect(impact.ttsCached).toEqual(second.tts?.cached);
    expect([...impact.ttsSynthesize, ...impact.ttsResynth]).toEqual(
      second.tts?.synthesized,
    );
  });

  it("a truncated WAV shows as re-synth in the table and re-synthesizes on resume", async () => {
    const project = path.join(dir, "projects", "tts-judge");
    const wav1 = path.join(project, "assets", "audio", "scene_1.wav");
    await truncate(wav1, 0);
    const impact = await computeMakeImpact(project);
    expect(impact.ttsResynth).toEqual(["scene_1"]);
    expect(impact.ttsCached).toEqual(["scene_2"]);

    const report = await runMake({
      projectRoot: project,
      fake: true,
      resume: true,
    });
    expect(report.tts?.synthesized).toEqual(["scene_1"]);
    expect(report.tts?.cached).toEqual(["scene_2"]);
  });
});
