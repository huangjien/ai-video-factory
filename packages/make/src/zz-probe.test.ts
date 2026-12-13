import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runMake, computeMakeImpact } from "./index.js";

const ARTICLE = `---
project: p
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
tts_provider: fake
---

# 标题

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

describe("probe2", () => {
  it("dumps state", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vf-probe3-"));
    const project = path.join(dir, "projects", "p");
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, "article.md"), ARTICLE, "utf8");
    await writeFile(path.join(project, "audio-config.yaml"), "voice: zh-CN-YunjianNeural\nbgm: calm\n", "utf8");
    const report = await runMake({ projectRoot: project, fake: true });
    const impact = computeMakeImpact(project);
    const sidecar = await readFile(path.join(project, "assets/audio/scene_1.wav.json"), "utf8");
    console.log("report.tts:", JSON.stringify(report.tts));
    console.log("impact:", JSON.stringify({ cached: impact.ttsCached, resynth: impact.ttsResynth, synth: impact.ttsSynthesize, und: impact.ttsUndetermined }));
    console.log("sidecar:", sidecar.replace(/\s+/g, " "));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    expect(true).toBe(true);
  });
});
