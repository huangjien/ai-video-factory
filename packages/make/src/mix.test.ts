import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mixProject, pickNarrations, resolveSfxCues } from "./mix.js";

/** A real audio tone — the mixer hands these to ffmpeg. */
function tone(file: string, seconds: number, freq: number): void {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freq}:duration=${seconds}`,
      file,
    ],
    { stdio: "ignore" },
  );
}

describe("make/mix — narration selection", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "vf-make-mix-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function audioDir(project: string): string {
    const dir = path.join(project, "assets", "audio");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it("throws when the audio folder holds no scene wavs", () => {
    const dir = audioDir(root);
    expect(() => pickNarrations(root)).toThrow(/no scene-N\.wav files/);
    expect(existsSync(dir)).toBe(true);
  });

  it("throws when a storyboard scene has no narration on disk", () => {
    audioDir(root);
    writeFileSync(path.join(root, "assets", "audio", "scene_1.wav"), "");
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard", "storyboard.yaml"),
      "scenes:\n  - id: scene_1\n  - id: scene_2\n",
    );
    expect(() => pickNarrations(root)).toThrow(
      /narration audio missing for scene\(s\) 2/,
    );
  });

  it("follows the scene order the storyboard declares", () => {
    audioDir(root);
    writeFileSync(path.join(root, "assets", "audio", "scene_1.wav"), "");
    writeFileSync(path.join(root, "assets", "audio", "scene_2.wav"), "");
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard", "storyboard.yaml"),
      "scenes:\n  - id: scene_2\n  - id: scene_1\n",
    );
    expect(pickNarrations(root).map((p) => path.basename(p))).toEqual([
      "scene_2.wav",
      "scene_1.wav",
    ]);
  });

  it("falls back to the directory listing when the storyboard has no scene numbers", () => {
    audioDir(root);
    writeFileSync(path.join(root, "assets", "audio", "scene_1.wav"), "");
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard", "storyboard.yaml"),
      "scenes:\n  - id: intro\n",
    );
    expect(pickNarrations(root).map((p) => path.basename(p))).toEqual([
      "scene_1.wav",
    ]);
  });

  it("falls back to the directory listing when the storyboard cannot be parsed", () => {
    audioDir(root);
    writeFileSync(path.join(root, "assets", "audio", "scene_1.wav"), "");
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard", "storyboard.yaml"),
      "scenes: [unclosed\n",
    );
    expect(pickNarrations(root).map((p) => path.basename(p))).toEqual([
      "scene_1.wav",
    ]);
  });
});

describe("make/mix — mixProject", () => {
  let root: string;
  let project: string;

  beforeEach(() => {
    // The project lives under a repo root (a directory with package.json)
    // so the curated BGM library is found the way a real run finds it.
    const repo = mkdtempSync(path.join(tmpdir(), "vf-make-repo-"));
    root = repo;
    writeFileSync(path.join(repo, "package.json"), '{"name":"fixture"}');
    project = path.join(repo, "projects", "demo");
    for (const sub of ["assets/audio", "assets/audio-assets/sfx"]) {
      mkdirSync(path.join(project, sub), { recursive: true });
    }
    mkdirSync(path.join(repo, "assets", "bgm"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("fails with a readable error when no BGM can be found", async () => {
    writeFileSync(path.join(project, "assets", "audio", "scene_1.wav"), "");
    const outcome = await mixProject(project);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/no BGM found/);
  });

  it("fails loudly on a mis-keyed SFX cue", async () => {
    writeFileSync(path.join(project, "assets", "audio", "scene_1.wav"), "");
    writeFileSync(path.join(root, "assets", "bgm", "calm.mp3"), "");
    const outcome = await mixProject(project, {
      sfx: { "scene-2": "whoosh" },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/sfx cue key/);
  });

  it("holds story narration to each scene and encodes a stereo track", async () => {
    writeFileSync(path.join(project, "article.md"), "---\nstory: {}\n---\n");
    mkdirSync(path.join(project, "storyboard"));
    writeFileSync(
      path.join(project, "storyboard", "storyboard.yaml"),
      "scenes: [{id: scene-01, duration: 2}, {id: scene-02, duration: 2}]",
    );
    for (const n of [1, 2])
      tone(path.join(project, "assets/audio/scene_" + n + ".wav"), 1, 440);
    tone(path.join(root, "assets/bgm/calm.mp3"), 2, 220);
    const result = await mixProject(project);
    expect(result.ok, result.error).toBe(true);
    const probe = JSON.parse(
      execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "stream=duration,channels",
          "-of",
          "json",
          path.join(project, "output/final-mixed.mp4"),
        ],
        { encoding: "utf8" },
      ),
    );
    expect(probe.streams[0].channels).toBe(2);
    expect(Number(probe.streams[0].duration)).toBeCloseTo(4, 1);
  }, 30000);

  it("places a scene cue lead seconds before its narration and clamps at zero", () => {
    const narr = [
      path.join(root, "n1.wav"),
      path.join(root, "n2.wav"),
      path.join(root, "n3.wav"),
    ];
    const sfxDir = path.join(root, "sfx");
    mkdirSync(sfxDir, { recursive: true });
    writeFileSync(path.join(sfxDir, "whoosh.wav"), "x");
    const spec = { scene_2: "whoosh", scene_3: "whoosh" };
    const cues = resolveSfxCues(spec, sfxDir, narr, [2, 3, 2], 0.5);
    expect(cues.map((c) => c.atSec)).toEqual([1.5, 4.5]);
    const clamped = resolveSfxCues(spec, sfxDir, narr, [2, 3, 2], 5);
    expect(clamped.map((c) => c.atSec)).toEqual([0, 0]);
    const none = resolveSfxCues(spec, sfxDir, narr, [2, 3, 2]);
    expect(none.map((c) => c.atSec)).toEqual([2, 5]);
  });

  it("mixes the narration with the curated BGM and writes the run record", async () => {
    tone(path.join(project, "assets", "audio", "scene_01.wav"), 2, 440);
    tone(path.join(root, "assets", "bgm", "calm.mp3"), 4, 220);
    const outcome = await mixProject(project);
    expect(outcome.ok).toBe(true);
    expect(existsSync(path.join(project, "output", "final-mixed.mp4"))).toBe(
      true,
    );
    expect(outcome.lines.join("\n")).toContain("narration=1 files");
    expect(outcome.lines.join("\n")).toContain("loudness=-14 LUFS");
    // The run record lands next to the project.
    expect(existsSync(path.join(project, "runs"))).toBe(true);
  }, 60_000);
});
