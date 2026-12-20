import { it, expect, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseArticle } from "@video/draft";
import { FakeTTSProvider, type TTSRequest } from "@video/tts";
import { probeAudioDuration } from "@video/media";
import { planStory } from "./story.js";
import { ttsScenesFromArticle } from "./tts-cache.js";
import { generateSceneVisuals, synthesizeSceneAudio } from "./index.js";
import { planImageScenes } from "./image-plan.js";

async function sample() {
  return parseArticle(
    await readFile(
      new URL("../../../examples/jiuyou/article.md", import.meta.url),
      "utf8",
    ),
  );
}
it("plans the reviewed 24 shots without leaking the guest or his later wardrobe", async () => {
  const a = await sample();
  const s = planStory(a)!;
  expect(s).toHaveLength(24);
  expect(s.flatMap((x) => x.lines)).toHaveLength(34);
  expect(s[3]!.prompt).not.toContain("狐狸");
  expect(s[4]!.prompt).toContain("赤褐狐狸");
  expect(s[13]!.lines.map((l) => l.speaker)).toEqual([
    "narrator",
    "guest",
    "che",
  ]);
  expect(s[19]!.prompt).toContain("袖肘补丁");
  expect(s[21]!.prompt).toContain("深青团云纹");
  expect(s[22]!.prompt).toContain("深青团云纹");
  expect(s[23]!.prompt).not.toContain("深青团云纹");
  expect(s[23]!.lines[1]!.pauseAfter).toBe(4.2);
  expect(ttsScenesFromArticle(a, false)[13]!.lines).toBeUndefined();
});
it("fails before generation when an annotation no longer matches", async () => {
  const a = await sample();
  a.scenes[13]!.speakers = ["che"];
  expect(() => planStory(a)).toThrow(/scene_14: speakers/);
  a.scenes[13]!.speakers = ["unknown", "guest"];
  expect(() => planStory(a)).toThrow(/missing voice/);
  a.frontmatter.story!.roles.che!.changes = { missing: "new look" };
  expect(() => planStory(a)).toThrow(/unknown change point/);
  delete a.frontmatter.story;
  expect(planStory(a)).toBeUndefined();
});
it("synthesizes each line once with the right provider, respects pauses and invalidates only a changed scene", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "story-test-"));
  try {
    const a = await sample(),
      fake = new FakeTTSProvider();
    const synthesize = vi.fn((req: TTSRequest) => fake.synthesize(req));
    const run = () =>
      synthesizeSceneAudio({
        projectRoot: dir,
        voice: a.frontmatter.voice,
        language: "zh-CN",
        provider: { name: "fake", synthesize },
        scenes: ttsScenesFromArticle(a),
        substitutions: ["四十多石 -> 四十多担"],
      });
    await run();
    expect(synthesize).toHaveBeenCalledTimes(34);
    expect(
      synthesize.mock.calls.find(([r]) => r.text.includes("报答"))?.[0].voice,
    ).toContain("Gentle_Youth");
    expect(
      synthesize.mock.calls.some(([r]) => r.text.includes("四十多担")),
    ).toBe(true);
    expect(
      await probeAudioDuration(path.join(dir, "assets/audio/scene_24.wav")),
    ).toBeGreaterThan(5.5);
    expect((await run()).cached).toHaveLength(24);
    expect(synthesize).toHaveBeenCalledTimes(34);
    a.scenes[13]!.speakers = ["che", "guest"];
    expect((await run()).synthesized).toEqual(["scene_14"]);
    expect(synthesize).toHaveBeenCalledTimes(37);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
it("uses the same final prompt in the image cache and the offline plan", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "story-cache-"));
  try {
    const a = await sample();
    a.scenes = a.scenes.slice(19);
    await generateSceneVisuals(root, a, { provider: "mock" });
    const plan = () =>
      planImageScenes({ projectRoot: root, article: a, provider: "mock" }).map(
        (x) => x.verdict,
      );
    expect(plan()).toEqual(Array(5).fill("cached"));
    a.frontmatter.story!.roles.che!.changes!.scene_22 = "new clothes";
    expect(plan()).toEqual([
      "cached",
      "cached",
      "regenerate",
      "regenerate",
      "cached",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
