import { describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  baseVerticalRootFor,
  rejectedSceneNumbers,
  reuseBaseVerticalFrames,
} from "./l10n-vertical-reuse.js";
import { runVisualsCli } from "./visuals-command.js";

const ARTICLE = (language: string) => `---
project: reuse-film
language: ${language}
format: vertical
duration_target_sec: 15
voice: zh-CN-YunjianNeural
---

# 标题

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 5
    caption: 一
    visual: a tall stone lantern at dusk, vertical composition
    narration: 第一句。
  - id: scene_2
    duration: 5
    caption: 二
    visual: a narrow alley between clay walls, vertical composition
    narration: 第二句。
  - id: scene_3
    duration: 5
    caption: 三
    visual: a lone boat on a wide river, vertical composition
    narration: 第三句。
\`\`\`
`;

/** A minimal visuals-runnable project dir (state + audio config + article). */
async function mkVisualsProject(dir: string, language: string): Promise<void> {
  await mkdir(path.join(dir, "assets", "images"), { recursive: true });
  await writeFile(path.join(dir, "article.md"), ARTICLE(language), "utf8");
  await writeFile(path.join(dir, "state.yaml"), "status: DRAFT\n", "utf8");
  await writeFile(
    path.join(dir, "audio-config.yaml"),
    "voice: zh-CN-YunjianNeural\nbgm: calm\n",
    "utf8",
  );
}

/** Run visuals against a project with the offline mock provider. */
function runVisuals(project: string): Promise<number> {
  return runVisualsCli({
    project,
    fake: true,
    imageProvider: "mock",
    sources: "off",
    pythonBin: "/usr/bin/false",
  });
}

describe("baseVerticalRootFor — l10n-vertical path mapping", () => {
  it("maps <p>/l10n/<lang>/vertical to the sibling base vertical", () => {
    const film = path.join("projects", "film");
    expect(
      baseVerticalRootFor(path.join(film, "l10n", "en-US", "vertical")),
    ).toBe(path.join(film, "vertical"));
  });

  it("returns null for anything that is not an l10n vertical", () => {
    const film = path.join("projects", "film");
    expect(baseVerticalRootFor(film)).toBeNull();
    expect(baseVerticalRootFor(path.join(film, "vertical"))).toBeNull();
    expect(baseVerticalRootFor(path.join(film, "l10n", "en-US"))).toBeNull();
    expect(baseVerticalRootFor(path.join(film, "l10n", "vertical"))).toBeNull();
  });
});

describe("rejectedSceneNumbers", () => {
  it("collects rejected scene numbers and tolerates null", () => {
    expect(
      rejectedSceneNumbers({
        scenes: {
          scene_1: { status: "approved" },
          scene_2: { status: "rejected", reason: "blurry" },
          scene_12: { status: "rejected" },
          other: { status: "rejected" },
        },
      }),
    ).toEqual(new Set([2, 12]));
    expect(rejectedSceneNumbers(null)).toEqual(new Set());
  });
});

describe("reuseBaseVerticalFrames", () => {
  it("copies bytes + sidecars for present base frames, skips the rest", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "l10n-reuse-unit-"));
    try {
      const baseImages = path.join(root, "vertical", "assets", "images");
      await mkdir(baseImages, { recursive: true });
      await writeFile(path.join(baseImages, "scene_1.jpg"), Buffer.from("F1"));
      await writeFile(
        path.join(baseImages, "scene_1.cache.json"),
        '{"cacheKey":"sha256:a","createdAt":"2026-12-16T00:00:00.000Z"}',
        "utf8",
      );
      await writeFile(
        path.join(baseImages, "scene_1.source.json"),
        '{"schema":"scene-source/1"}',
        "utf8",
      );
      await writeFile(path.join(baseImages, "scene_2.jpg"), Buffer.from("F2"));
      await writeFile(
        path.join(baseImages, "scene_2.cache.json"),
        '{"cacheKey":"sha256:b","createdAt":"2026-12-16T00:00:00.000Z"}',
        "utf8",
      );
      const l10nRoot = path.join(root, "l10n", "en-US", "vertical");

      const result = reuseBaseVerticalFrames(l10nRoot, { sceneCount: 3 });

      expect(result.baseRoot).toBe(path.join(root, "vertical"));
      expect(result.reusedScenes).toEqual([1, 2]);
      expect(result.lines).toEqual([
        "scene_1.jpg (reused from base vertical)",
        "scene_2.jpg (reused from base vertical)",
      ]);
      const images = path.join(l10nRoot, "assets", "images");
      expect(await readFile(path.join(images, "scene_1.jpg"))).toEqual(
        Buffer.from("F1"),
      );
      expect(
        await readFile(path.join(images, "scene_1.cache.json"), "utf8"),
      ).toBe('{"cacheKey":"sha256:a","createdAt":"2026-12-16T00:00:00.000Z"}');
      expect(
        await readFile(path.join(images, "scene_1.source.json"), "utf8"),
      ).toBe('{"schema":"scene-source/1"}');
      expect(
        await readFile(path.join(images, "scene_2.cache.json"), "utf8"),
      ).toBe('{"cacheKey":"sha256:b","createdAt":"2026-12-16T00:00:00.000Z"}');
      expect(existsSync(path.join(images, "scene_3.jpg"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves no partial target file when a base frame copy fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "l10n-reuse-unit-"));
    try {
      const baseImages = path.join(root, "vertical", "assets", "images");
      await mkdir(baseImages, { recursive: true });
      // A directory where the source jpg should be — copyFileSync fails
      // mid-"copy" (EISDIR) after creating the tmp destination, which is
      // exactly the partial-file window copyAtomic exists to close.
      await mkdir(path.join(baseImages, "scene_1.jpg"), { recursive: true });
      await writeFile(path.join(baseImages, "scene_2.jpg"), Buffer.from("F2"));
      const l10nRoot = path.join(root, "l10n", "en-US", "vertical");
      const images = path.join(l10nRoot, "assets", "images");

      const result = reuseBaseVerticalFrames(l10nRoot, { sceneCount: 2 });

      expect(result.reusedScenes).toEqual([2]);
      // Neither the final name (the next run's existsSync guard would
      // treat it as a real frame) nor the .tmp sibling may survive.
      expect(existsSync(path.join(images, "scene_1.jpg"))).toBe(false);
      expect(existsSync(path.join(images, "scene_1.jpg.tmp"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never clobbers a target frame already on disk", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "l10n-reuse-unit-"));
    try {
      const baseImages = path.join(root, "vertical", "assets", "images");
      await mkdir(baseImages, { recursive: true });
      await writeFile(path.join(baseImages, "scene_1.jpg"), Buffer.from("F1"));
      const l10nRoot = path.join(root, "l10n", "en-US", "vertical");
      const images = path.join(l10nRoot, "assets", "images");
      await mkdir(images, { recursive: true });
      await writeFile(path.join(images, "scene_1.jpg"), Buffer.from("LOCAL"));

      const result = reuseBaseVerticalFrames(l10nRoot, { sceneCount: 1 });

      expect(result.reusedScenes).toEqual([]);
      expect(result.lines).toEqual([]);
      expect(await readFile(path.join(images, "scene_1.jpg"))).toEqual(
        Buffer.from("LOCAL"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("copies bake.json only when frames travel and none exists locally", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "l10n-reuse-unit-"));
    try {
      const baseImages = path.join(root, "vertical", "assets", "images");
      await mkdir(baseImages, { recursive: true });
      await writeFile(path.join(baseImages, "scene_1.jpg"), Buffer.from("F1"));
      await writeFile(
        path.join(baseImages, "bake.json"),
        '{"scenes":{}}',
        "utf8",
      );
      const l10nRoot = path.join(root, "l10n", "en-US", "vertical");
      const images = path.join(l10nRoot, "assets", "images");

      const withFrames = reuseBaseVerticalFrames(l10nRoot, { sceneCount: 1 });
      expect(withFrames.reusedScenes).toEqual([1]);
      expect(withFrames.lines).toContain(
        "assets/images/bake.json (reused from base vertical)",
      );
      expect(existsSync(path.join(images, "bake.json"))).toBe(true);

      const second = reuseBaseVerticalFrames(l10nRoot, { sceneCount: 1 });
      expect(second.reusedScenes).toEqual([]);
      expect(second.lines).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is a no-op outside the l10n-vertical context", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "l10n-reuse-unit-"));
    try {
      const baseImages = path.join(root, "vertical", "assets", "images");
      await mkdir(baseImages, { recursive: true });
      await writeFile(path.join(baseImages, "scene_1.jpg"), Buffer.from("F1"));

      for (const target of [root, path.join(root, "vertical")]) {
        const result = reuseBaseVerticalFrames(target, { sceneCount: 1 });
        expect(result.baseRoot).toBeNull();
        expect(result.reusedScenes).toEqual([]);
        expect(result.lines).toEqual([]);
        expect(
          await readFile(
            path.join(root, "vertical", "assets", "images", "scene_1.jpg"),
          ),
        ).toEqual(Buffer.from("F1"));
        expect(
          existsSync(
            path.join(
              root,
              "vertical",
              "assets",
              "images",
              "scene_1.cache.json",
            ),
          ),
        ).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("runVisualsCli — l10n vertical reuses base frames", () => {
  it("reused scenes keep the base bytes (provider not called); missing base generates", async () => {
    const film = await mkdtemp(path.join(tmpdir(), "l10n-reuse-e2e-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const base = path.join(film, "vertical");
      await mkVisualsProject(base, "zh-CN");
      expect(await runVisuals(base)).toBe(0);
      const baseImages = path.join(base, "assets", "images");
      expect(existsSync(path.join(baseImages, "scene_1.cache.json"))).toBe(
        true,
      );

      const s1 = Buffer.from("sentinel-frame-1-not-a-jpeg");
      const s2 = Buffer.from("sentinel-frame-2-not-a-jpeg");
      await writeFile(path.join(baseImages, "scene_1.jpg"), s1);
      await writeFile(path.join(baseImages, "scene_2.jpg"), s2);
      await rm(path.join(baseImages, "scene_3.jpg"));
      await rm(path.join(baseImages, "scene_3.cache.json"));

      const l10n = path.join(film, "l10n", "en-US", "vertical");
      await mkVisualsProject(l10n, "en-US");
      expect(await runVisuals(l10n)).toBe(0);

      const images = path.join(l10n, "assets", "images");
      expect(await readFile(path.join(images, "scene_1.jpg"))).toEqual(s1);
      expect(await readFile(path.join(images, "scene_2.jpg"))).toEqual(s2);
      expect(
        await readFile(path.join(images, "scene_1.cache.json"), "utf8"),
      ).toBe(
        await readFile(path.join(baseImages, "scene_1.cache.json"), "utf8"),
      );
      expect(existsSync(path.join(images, "scene_3.jpg"))).toBe(true);
      expect(existsSync(path.join(images, "scene_3.cache.json"))).toBe(true);

      const lines = log.mock.calls.map((call) => call.join(" "));
      expect(lines).toContain("  · scene_1.jpg (reused from base vertical)");
      expect(lines).toContain("  · scene_2.jpg (reused from base vertical)");
      expect(lines).not.toContain(
        "  · scene_3.jpg (reused from base vertical)",
      );
    } finally {
      log.mockRestore();
      await rm(film, { recursive: true, force: true });
    }
  }, 30_000);

  it("checkpoint-rejected scenes regenerate instead of inheriting the base frame", async () => {
    const film = await mkdtemp(path.join(tmpdir(), "l10n-reuse-reject-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const base = path.join(film, "vertical");
      await mkVisualsProject(base, "zh-CN");
      expect(await runVisuals(base)).toBe(0);
      const baseImages = path.join(base, "assets", "images");
      const s1 = Buffer.from("sentinel-frame-1-not-a-jpeg");
      await writeFile(path.join(baseImages, "scene_1.jpg"), s1);
      const baseScene2 = await readFile(path.join(baseImages, "scene_2.jpg"));

      const l10n = path.join(film, "l10n", "en-US", "vertical");
      await mkVisualsProject(l10n, "en-US");
      await mkdir(path.join(l10n, "checkpoints"), { recursive: true });
      await writeFile(
        path.join(l10n, "checkpoints", "visuals.yaml"),
        [
          "schema: visuals-checkpoint/1",
          'approved_at: "2026-12-16T00:00:00.000Z"',
          "actor: human",
          "scenes:",
          '  scene_1: { hash: "sha256:aa", status: rejected, reason: "blurry" }',
          '  scene_2: { hash: "sha256:bb", status: approved }',
          "",
        ].join("\n"),
        "utf8",
      );

      expect(await runVisuals(l10n)).toBe(0);

      const images = path.join(l10n, "assets", "images");
      expect(
        Buffer.compare(await readFile(path.join(images, "scene_1.jpg")), s1),
      ).not.toBe(0);
      expect(await readFile(path.join(images, "scene_2.jpg"))).toEqual(
        baseScene2,
      );
      const lines = log.mock.calls.map((call) => call.join(" "));
      expect(lines).not.toContain(
        "  · scene_1.jpg (reused from base vertical)",
      );
      expect(lines).toContain("  · scene_2.jpg (reused from base vertical)");
    } finally {
      log.mockRestore();
      await rm(film, { recursive: true, force: true });
    }
  }, 30_000);

  it("a plain (non-l10n) project run is unchanged — no reuse lines, no extra reads", async () => {
    const film = await mkdtemp(path.join(tmpdir(), "l10n-reuse-plain-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const plain = path.join(film, "projects", "plain");
      await mkVisualsProject(plain, "zh-CN");
      expect(await runVisuals(plain)).toBe(0);
      const lines = log.mock.calls.map((call) => call.join(" "));
      expect(lines.some((l) => l.includes("(reused from base vertical)"))).toBe(
        false,
      );
      for (const n of [1, 2, 3]) {
        expect(
          existsSync(path.join(plain, "assets", "images", `scene_${n}.jpg`)),
        ).toBe(true);
      }
    } finally {
      log.mockRestore();
      await rm(film, { recursive: true, force: true });
    }
  }, 30_000);
});
