import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { runMake, writeVisualsCheckpoint } from "@video/make";
import {
  approveVisualsCheckpointCli,
  registerVisuals,
  runVisualsCli,
} from "./visuals-command.js";

/** 1x1 red JPEG, base64 — the known-good constant the image tests use. */
const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDX/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";

/**
 * v0.8 plan G4: the visuals approval gate — opt-in via article.md
 * frontmatter; `video make` refuses to render until the on-disk image set
 * matches an approved checkpoint.
 */

const ARTICLE = (gate: boolean) => `---
project: visuals-gate
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural${gate ? "\nrequire_visual_approval: true" : ""}
---

# 标题

## 1. 第一节

正文。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: 列表要点甲
    narration: 第一句。
\`\`\`
`;

async function mkProject(gate: boolean): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "visuals-gate-"));
  await mkdir(path.join(dir, "assets", "images"), { recursive: true });
  await writeFile(path.join(dir, "article.md"), ARTICLE(gate), "utf8");
  await writeFile(path.join(dir, "state.yaml"), "status: DRAFT\n", "utf8");
  await writeFile(
    path.join(dir, "audio-config.yaml"),
    "voice: zh-CN-YunjianNeural\nbgm: calm\n",
    "utf8",
  );
  return dir;
}

/** runMake with every process boundary stubbed (no ffmpeg/Remotion/uv). */
const DEPS = {
  renderPreview: async () => ["output/preview.mp4"],
  mix: async () => ["output/final-mixed.mp4"],
};

describe("G4: visuals gate in runMake", () => {
  it("gate on + no checkpoint ⇒ visuals-gate fails before any step", async () => {
    const dir = await mkProject(true);
    try {
      const report = await runMake(
        { projectRoot: dir, fake: true, imageProvider: "mock" },
        DEPS,
      );
      const gate = report.steps.find((s) => s.name === "visuals-gate");
      expect(gate?.status).toBe("fail");
      expect(gate?.message).toContain("video visuals");
      // Nothing downstream ran.
      expect(
        report.steps.find((s) => s.name === "render-preview"),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gate on + approved checkpoint matching the images ⇒ gate passes", async () => {
    const dir = await mkProject(true);
    try {
      // Generate one mock image, then approve the set.
      const gen = await runVisualsCli({
        project: dir,
        fake: true,
        imageProvider: "mock",
        pythonBin: "/usr/bin/false",
      });
      expect(gen).toBe(0);
      const code = await approveVisualsCheckpointCli(dir);
      expect(code).toBe(0);

      const report = await runMake(
        { projectRoot: dir, fake: true, imageProvider: "mock" },
        DEPS,
      );
      const gate = report.steps.find((s) => s.name === "visuals-gate");
      expect(gate?.status).toBe("ran");
      expect(
        report.steps.find((s) => s.name === "render-preview")?.status,
      ).toBe("ran");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gate off (default) ⇒ no visuals-gate step at all", async () => {
    const dir = await mkProject(false);
    try {
      const report = await runMake(
        { projectRoot: dir, fake: true, imageProvider: "mock" },
        DEPS,
      );
      expect(
        report.steps.find((s) => s.name === "visuals-gate"),
      ).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("G4: visuals CLI verbs", () => {
  it("approve with no images ⇒ exit 1 with fix hint", async () => {
    const dir = await mkProject(true);
    try {
      expect(await approveVisualsCheckpointCli(dir)).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("visuals --reject marks the scene and regenerates it", async () => {
    const dir = await mkProject(true);
    try {
      await runVisualsCli({
        project: dir,
        fake: true,
        imageProvider: "mock",
        pythonBin: "/usr/bin/false",
      });
      expect(await approveVisualsCheckpointCli(dir)).toBe(0);
      const before = await readFile(
        path.join(dir, "assets/images/scene_1.jpg"),
      );

      // Reject scene 1 — the same run regenerates it (mock: same bytes)
      // and the checkpoint entry flips to rejected with the reason.
      expect(
        await runVisualsCli({
          project: dir,
          fake: true,
          imageProvider: "mock",
          rejectScene: 1,
          reason: "太暗",
          pythonBin: "/usr/bin/false",
        }),
      ).toBe(0);
      const after = await readFile(path.join(dir, "assets/images/scene_1.jpg"));
      const checkpoint = await readFile(
        path.join(dir, "checkpoints", "visuals.yaml"),
        "utf8",
      );
      expect(checkpoint).toContain("status: rejected");
      expect(checkpoint).toContain('reason: "太暗"');
      // Mock is prompt-deterministic — regenerated bytes match; the
      // meaningful assertion is the checkpoint state transition.
      expect(after.equals(before)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("visuals CLI — argument guards and the contact sheet", () => {
  it("a rejected shot moves to the hybrid key model — and the pin survives the approval", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "visuals-hybrid-"));
    const calls: string[] = [];
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        calls.push(String(input));
        return Response.json({
          data: [{ b64_json: TINY_JPEG_B64 }],
        });
      }),
    );
    try {
      await mkdir(path.join(dir, "assets", "images"), { recursive: true });
      await writeFile(
        path.join(dir, "article.md"),
        ARTICLE(true).replace(
          "voice: zh-CN-YunjianNeural",
          "voice: zh-CN-YunjianNeural\nimage_provider: hybrid",
        ),
        "utf8",
      );
      await writeFile(path.join(dir, "state.yaml"), "status: DRAFT\n", "utf8");
      await writeFile(
        path.join(dir, "assets", "images", "scene_1.jpg"),
        "jpeg",
        "utf8",
      );
      expect(await approveVisualsCheckpointCli(dir)).toBe(0);
      expect(
        await runVisualsCli({
          project: dir,
          fake: true,
          imageProvider: "hybrid",
          rejectScene: 1,
          reason: "人物不一致",
          pythonBin: "/usr/bin/false",
        }),
      ).toBe(0);
      // The pin is a project file, not a checkpoint field: the approval
      // that clears the rejection must not send the shot back to base.
      const pins = await readFile(
        path.join(dir, "assets", "images", "scene-routes.yaml"),
        "utf8",
      );
      expect(pins).toContain("scene_1: openai");
      // The rejected shot was redrawn by the key model.
      expect(calls.some((u) => u.includes("/images/generations"))).toBe(true);
      expect(await approveVisualsCheckpointCli(dir)).toBe(0);
      expect(
        await readFile(
          path.join(dir, "assets", "images", "scene-routes.yaml"),
          "utf8",
        ),
      ).toContain("scene_1: openai");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails when the project cannot be resolved", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "visuals-guard-"));
    try {
      expect(await runVisualsCli({ project: "ghost", cwd: dir })).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails when the project has no article.md", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "visuals-guard-"));
    try {
      await writeFile(path.join(dir, "state.yaml"), "status: DRAFT\n", "utf8");
      expect(await runVisualsCli({ project: dir })).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a rejection without a reason", async () => {
    const dir = await mkProject(true);
    try {
      expect(
        await runVisualsCli({
          project: dir,
          imageProvider: "mock",
          rejectScene: 1,
          pythonBin: "/usr/bin/false",
        }),
      ).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a rejection with no approved checkpoint to reject against", async () => {
    const dir = await mkProject(true);
    try {
      expect(
        await runVisualsCli({
          project: dir,
          imageProvider: "mock",
          rejectScene: 1,
          reason: "太暗",
          pythonBin: "/usr/bin/false",
        }),
      ).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips the generation pass when no provider is configured", async () => {
    const dir = await mkProject(true);
    try {
      const code = await runVisualsCli({
        project: dir,
        imageProvider: "none",
        pythonBin: "/usr/bin/false",
      });
      expect(code).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails the approve helper when the project cannot be resolved", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "visuals-guard-"));
    try {
      expect(await approveVisualsCheckpointCli("ghost", dir)).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("registerVisuals", () => {
  it("registers the visuals command with its flags", () => {
    const program = new Command();
    registerVisuals(program);
    const cmd = program.commands.find((c) => c.name() === "visuals");
    expect(cmd).toBeDefined();
    const longs = (cmd?.options ?? []).map((o) => o.long);
    expect(longs).toContain("--reject");
    expect(longs).toContain("--reason");
  });

  it("rejects a --reject value that is not a scene number", () => {
    const program = new Command();
    program.exitOverride();
    registerVisuals(program);
    expect(() =>
      program.parse(["visuals", "demo", "--reject", "abc"], { from: "user" }),
    ).toThrow();
  });
});
