import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyShortsCut } from "./vertical-command.js";

function makeVerticalRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "vertical-cut-"));
  mkdirSync(path.join(root, "storyboard"), { recursive: true });
  mkdirSync(path.join(root, "captions"), { recursive: true });
  return root;
}

const STORYBOARD = `scenes:
  - id: scene-1
    duration: 60
  - id: scene-2
    duration: 60
  - id: scene-3
    duration: 106.9
`;

const SRT = `1
00:00:01,000 --> 00:00:05,000
开头一句

2
00:01:10,000 --> 00:02:05,000
第二段旁白

3
00:02:50,000 --> 00:03:40,000
第三段旁白

4
00:03:45,000 --> 00:03:50,000
结尾一句
`;

describe("applyShortsCut", () => {
  it("drops scenes beyond the cut and clamps the straddling scene", async () => {
    const root = makeVerticalRoot();
    writeFileSync(path.join(root, "storyboard", "storyboard.yaml"), STORYBOARD);
    await applyShortsCut(root, 120.5);
    const yaml = await import("yaml");
    const doc = yaml.parse(
      readFileSync(path.join(root, "storyboard", "storyboard.yaml"), "utf8"),
    ) as { scenes: Array<{ id: string; duration: number }> };
    // scene-3 straddles the cut with a 0.5 s remainder → dropped
    expect(doc.scenes.map((scene) => scene.id)).toEqual(["scene-1", "scene-2"]);
    const total = doc.scenes.reduce((sum, scene) => sum + scene.duration, 0);
    expect(total).toBe(120);
  });

  it("keeps every scene when the cut lands after the last one", async () => {
    const root = makeVerticalRoot();
    writeFileSync(path.join(root, "storyboard", "storyboard.yaml"), STORYBOARD);
    await applyShortsCut(root, 300);
    const yaml = await import("yaml");
    const doc = yaml.parse(
      readFileSync(path.join(root, "storyboard", "storyboard.yaml"), "utf8"),
    ) as { scenes: unknown[] };
    expect(doc.scenes).toHaveLength(3);
  });

  it("clamps captions to the cut, renumbers, and drops tail cues", async () => {
    const root = makeVerticalRoot();
    writeFileSync(path.join(root, "storyboard", "storyboard.yaml"), STORYBOARD);
    writeFileSync(path.join(root, "captions", "zh-CN.srt"), SRT);
    await applyShortsCut(root, 120.5);
    const text = readFileSync(path.join(root, "captions", "zh-CN.srt"), "utf8");
    expect(text).toContain("00:00:01,000 --> 00:00:05,000");
    expect(text).toContain("00:01:10,000 --> 00:02:00,500");
    expect(text).not.toContain("00:02:50,000");
    expect(text).not.toContain("00:03:45,000");
    expect(text).toMatch(/^1\n/);
    expect(text).toContain("\n2\n00:01:10,000");
    expect(text).not.toContain("\n3\n");
  });

  it("writes the provenance window next to the storyboard", async () => {
    const root = makeVerticalRoot();
    writeFileSync(path.join(root, "storyboard", "storyboard.yaml"), STORYBOARD);
    await applyShortsCut(root, 179);
    const window = JSON.parse(
      readFileSync(path.join(root, "storyboard", "shorts-window.json"), "utf8"),
    ) as { start: number; end: number; reason: string };
    expect(window).toEqual({
      start: 0,
      end: 179,
      reason: "shorts-cap-trim",
    });
  });
});
