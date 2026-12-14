import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { listRuns, type RunRecord } from "@video/workflow";
import { runMake, type MakeDeps } from "./index.js";

const ARTICLE = `---
project: run-make
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
---

# 标题

> **Hook** (≤12s): 开场。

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
    narration: 第二场的话。
\`\`\`
`;

const AUDIO_CONFIG = "voice: zh-CN-YunjianNeural\nbgm: calm\n";

const STEP_ORDER = [
  // The voice-cast decision runs
  // BEFORE the storyboard sync and BEFORE any synthesis — the build
  // synthesizes the CONFIRMED text exactly once.
  "voice-cast",
  "sync-storyboard",
  "generate-visuals",
  "text-overlay",
  "tts",
  "sync-durations",
  "captions",
  "audio-assets",
  "render-preview",
  "mix",
] as const;

async function writeProject(root: string): Promise<void> {
  await writeFile(path.join(root, "article.md"), ARTICLE, "utf8");
  await writeFile(path.join(root, "audio-config.yaml"), AUDIO_CONFIG, "utf8");
}

describe("runMake — orchestration through injected process seams", () => {
  let dir: string;
  const calls: string[] = [];

  const fakeDeps: MakeDeps = {
    renderPreview: async () => {
      calls.push("render");
      return ["output/preview.mp4"];
    },
    mix: async () => {
      calls.push("mix");
      return ["output/final-mixed.mp4"];
    },
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-run-make-"));
    await mkdir(dir, { recursive: true });
    await writeProject(dir);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("reports all missing footage before making render assets", async () => {
    const report = await runMake(
      {
        projectRoot: dir,
        requireFootage: true,
        dryRun: true,
      },
      fakeDeps,
    );
    expect(report.steps).toEqual([
      {
        name: "footage-coverage",
        status: "fail",
        outputs: [
          "scene-01: missing clip in assets/video or assets/ai-video",
          "scene-02: missing clip in assets/video or assets/ai-video",
        ],
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("runs all eight steps in pipeline order without spawning the CLI", async () => {
    const report = await runMake({ projectRoot: dir, fake: true }, fakeDeps);
    expect(report.steps.map((s) => s.name)).toEqual([...STEP_ORDER]);
    expect(report.steps.every((s) => s.status === "ran")).toBe(true);
    expect(calls).toEqual(["render", "mix"]);
    expect(report.steps.find((s) => s.name === "tts")?.outputs).toEqual([
      "assets/audio/scene_1.wav",
      "assets/audio/scene_2.wav",
    ]);
  });

  it("stops at a failed render and never mixes", async () => {
    calls.length = 0;
    const boom: MakeDeps = {
      renderPreview: async () => {
        calls.push("render");
        throw new Error("remotion exploded");
      },
      mix: async () => {
        calls.push("mix");
        return [];
      },
    };
    const report = await runMake({ projectRoot: dir, fake: true }, boom);
    const render = report.steps.find((s) => s.name === "render-preview");
    expect(render?.status).toBe("fail");
    expect(render?.message).toContain("remotion exploded");
    expect(report.steps.some((s) => s.name === "mix")).toBe(false);
    expect(calls).toEqual(["render"]);
    const tts = report.steps.find((s) => s.name === "tts");
    expect(tts?.status).toBe("ran");
  });

  it("dry-run marks every step would-run and touches nothing", async () => {
    calls.length = 0;
    const report = await runMake(
      { projectRoot: dir, fake: true, dryRun: true },
      fakeDeps,
    );
    expect(report.steps.map((s) => s.name)).toEqual([...STEP_ORDER]);
    expect(report.steps.every((s) => s.status === "would-run")).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("runMake — the step journal (2026-12-08)", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-run-make-journal-"));
    await mkdir(dir, { recursive: true });
    await writeProject(dir);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  async function runRecords(): Promise<RunRecord[]> {
    return listRuns(dir);
  }

  it(
    "writes one record per executed step plus a run summary",
    { timeout: 30_000 },
    async () => {
      const deps: MakeDeps = {
        renderPreview: async () => ["output/preview.mp4"],
        mix: async () => ["output/final-mixed.mp4"],
      };
      await runMake({ projectRoot: dir, fake: true }, deps);
      const records = await runRecords();
      const stages = records.map((r) => r.stage);
      for (const step of STEP_ORDER) {
        expect(stages).toContain(`make-${step}`);
      }
      expect(stages).toContain("make");
      const tts = records.find((r) => r.stage === "make-tts");
      expect(tts?.status).toBe("succeeded");
      expect(tts?.duration_ms).toBeTypeOf("number");
      // The summary records the whole run.
      const summary = records.find((r) => r.stage === "make");
      expect(summary?.status).toBe("succeeded");
    },
  );

  it(
    "records the failing step and stops there",
    { timeout: 30_000 },
    async () => {
      const failing = await mkdtemp(path.join(tmpdir(), "vf-run-make-fail-"));
      try {
        await mkdir(failing, { recursive: true });
        await writeProject(failing);
        const boom: MakeDeps = {
          renderPreview: async () => {
            throw new Error("remotion exploded");
          },
          mix: async () => [],
        };
        await runMake({ projectRoot: failing, fake: true }, boom);
        const records = await listRuns(failing);
        const render = records.find((r) => r.stage === "make-render-preview");
        expect(render?.status).toBe("failed");
        expect(render?.error).toContain("remotion exploded");
        // The step after the failure never ran, so it has no record.
        expect(records.some((r) => r.stage === "make-mix")).toBe(false);
      } finally {
        await rm(failing, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  it("writes nothing for a dry run", async () => {
    const dry = await mkdtemp(path.join(tmpdir(), "vf-run-make-dry-"));
    try {
      await mkdir(dry, { recursive: true });
      await writeProject(dry);
      const deps: MakeDeps = {
        renderPreview: async () => [],
        mix: async () => [],
      };
      await runMake({ projectRoot: dry, fake: true, dryRun: true }, deps);
      expect(await listRuns(dry)).toEqual([]);
    } finally {
      await rm(dry, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("runMake — the tail cache (2026-12-08)", () => {
  let dir: string;
  let calls: string[];

  /** Deps that actually write the outputs, so the cache has something
   *  to hit. */
  const writingDeps = (): MakeDeps => ({
    renderPreview: async () => {
      calls.push("render");
      await mkdir(path.join(dir, "output"), { recursive: true });
      await writeFile(path.join(dir, "output", "preview.mp4"), "video");
      await writeFile(
        path.join(dir, "output", "preview-faststart.mp4"),
        "video",
      );
      return ["output/preview.mp4"];
    },
    mix: async () => {
      calls.push("mix");
      await mkdir(path.join(dir, "output"), { recursive: true });
      await writeFile(path.join(dir, "output", "final-mixed.mp4"), "video");
      return ["output/final-mixed.mp4"];
    },
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-run-make-cache-"));
    calls = [];
    await mkdir(dir, { recursive: true });
    await writeProject(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it(
    "reuses the render and the mix when the inputs did not change",
    { timeout: 30_000 },
    async () => {
      const first = await runMake(
        { projectRoot: dir, fake: true },
        writingDeps(),
      );
      expect(first.steps.find((s) => s.name === "render-preview")?.status).toBe(
        "ran",
      );
      expect(calls).toEqual(["render", "mix"]);

      calls.length = 0;
      const second = await runMake(
        { projectRoot: dir, fake: true },
        writingDeps(),
      );
      expect(
        second.steps.find((s) => s.name === "render-preview")?.status,
      ).toBe("skip");
      expect(second.steps.find((s) => s.name === "mix")?.status).toBe("skip");
      expect(calls).toEqual([]);
    },
  );

  it("renders again when an input changed", { timeout: 30_000 }, async () => {
    await runMake({ projectRoot: dir, fake: true }, writingDeps());
    calls.length = 0;
    await writeFile(
      path.join(dir, "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: other\n",
      "utf8",
    );
    const second = await runMake(
      { projectRoot: dir, fake: true },
      writingDeps(),
    );
    expect(second.steps.find((s) => s.name === "mix")?.status).toBe("ran");
    expect(calls).toContain("mix");
  });
});

describe("runMake — --resume (2026-12-08)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vf-run-make-resume-"));
    await mkdir(dir, { recursive: true });
    await writeProject(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it(
    "resume judges by current input — unchanged scenes synthesize 0 times",
    { timeout: 30_000 },
    async () => {
      const boom: MakeDeps = {
        renderPreview: async () => {
          throw new Error("remotion exploded");
        },
        mix: async () => [],
      };
      await runMake({ projectRoot: dir, fake: true }, boom);

      const calls: string[] = [];
      const deps: MakeDeps = {
        renderPreview: async () => {
          calls.push("render");
          return ["output/preview.mp4"];
        },
        mix: async () => {
          calls.push("mix");
          return ["output/final-mixed.mp4"];
        },
      };
      const resumed = await runMake(
        { projectRoot: dir, fake: true, resume: true },
        deps,
      );
      // The run stopped at the render last time — still diagnosed.
      expect(resumed.resume?.stoppedAt).toBe("make-render-preview");
      // TTS reruns its per-scene cache: unchanged scenes synthesize 0 times.
      expect(resumed.tts?.synthesized).toEqual([]);
      expect(resumed.tts?.cached).toEqual(["scene_1", "scene_2"]);
      // The failed step runs again (its own input judgment decides reuse).
      expect(
        resumed.steps.find((s) => s.name === "render-preview")?.status,
      ).toBe("ran");
    },
  );

  it(
    "resume re-synthesizes exactly the scene whose narration changed",
    { timeout: 30_000 },
    async () => {
      const boom: MakeDeps = {
        renderPreview: async () => {
          throw new Error("remotion exploded");
        },
        mix: async () => [],
      };
      await runMake({ projectRoot: dir, fake: true }, boom);

      // Old artifacts still on disk; one scene's narration changed.
      await writeFile(
        path.join(dir, "article.md"),
        ARTICLE.replace("第二场的话。", "第二场的旁白改过了。"),
        "utf8",
      );

      const deps: MakeDeps = {
        renderPreview: async () => ["output/preview.mp4"],
        mix: async () => ["output/final-mixed.mp4"],
      };
      const resumed = await runMake(
        { projectRoot: dir, fake: true, resume: true },
        deps,
      );
      expect(resumed.tts?.synthesized).toEqual(["scene_2"]);
      expect(resumed.tts?.cached).toEqual(["scene_1"]);
    },
  );
});

// PR 06 (production acceptance): a 0.6 s clip for a 5 s scene — the
// dry-run returned 0 and only the build refused. The coverage check
// needs the scene's duration: without it the check silently passed.
describe("runMake — a clip that cannot fill its scene", () => {
  it("fails the dry-run too — the run must not promise a build it refuses", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vf-footage-short-"));
    try {
      await writeProject(dir);
      const video = path.join(dir, "assets", "video");
      await mkdir(video, { recursive: true });
      // A 0.6 s clip for the first (5 s) scene.
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=64x64:d=0.6",
        "-c:v",
        "libx264",
        "-y",
        path.join(video, "scene_1.mp4"),
      ]);
      await mkdir(path.join(dir, "storyboard"), { recursive: true });
      await writeFile(
        path.join(dir, "storyboard", "storyboard.yaml"),
        "scenes:\n  - id: scene-01\n    duration: 5\n  - id: scene-02\n    duration: 5\n",
        "utf8",
      );
      const report = await runMake(
        { projectRoot: dir, requireFootage: true, dryRun: true },
        {
          renderPreview: async () => [],
          mix: async () => [],
        },
      );
      const coverage = report.steps.find(
        (step) => step.name === "footage-coverage",
      );
      expect(coverage?.status).toBe("fail");
      expect((coverage?.outputs ?? []).join(" ")).toMatch(/too short/);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
