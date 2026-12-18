import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArticle } from "@video/draft";
import { loadCheckpoint } from "@video/workflow";

const draftChat = vi.fn();
vi.mock("./draft-command.js", () => ({
  providerInstance: () => ({ name: "test", chat: draftChat }),
}));

const { probeMock, execFileMock } = vi.hoisted(() => ({
  probeMock: vi.fn(async (): Promise<number> => 30),
  execFileMock: vi.fn(),
}));

vi.mock("./shorts-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shorts-command.js")>();
  return {
    ...actual,
    probeDurationSec: (...a: unknown[]) => probeMock(...(a as [])),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: execFileMock };
});

const makeMock = vi.fn();
vi.mock("./make-command.js", () => ({
  runMakeCli: (...a: unknown[]) =>
    (makeMock as (...x: unknown[]) => unknown)(...a),
}));

import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { initBacklogStore } from "./backlog-store.js";
import {
  runVertical,
  verticalArticleMd,
  verticalRootFor,
} from "./vertical-command.js";

let repoRoot: string;
const ARTICLE = `---
project: demo-film
language: zh-CN
duration_target_sec: 180
voice: zh-CN-XiaoxiaoNeural
---

# 正文

## Scenes

\`\`\`yaml
scenes:
  - id: scene_1
    duration: 30
    caption: 幕
    visual: 画面
    narration: |
      旁白。
  - id: scene_2
    duration: 30
    caption: 幕
    visual: 画面
    narration: |
      旁白。
  - id: scene_3
    duration: 30
    caption: 幕
    visual: 画面
    narration: |
      旁白。
  - id: scene_4
    duration: 30
    caption: 幕
    visual: 画面
    narration: |
      旁白。
  - id: scene_5
    duration: 30
    caption: 幕
    visual: 画面
    narration: |
      旁白。
  - id: scene_6
    duration: 30
    caption: 幕
    visual: 画面
    narration: |
      旁白。
\`\`\`
`;

const CAST_ARTICLE = ARTICLE.replace(
  "duration_target_sec: 180",
  "duration_target_sec: 480\ncast: { hero: { name: Hero, asset: young_man_01, reference: manga/v1 } }",
).replace(
  "    visual: 画面",
  "    visual: 画面\n    characters: [{ id: hero, variant: formal }]",
);

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(tmpdir(), "video-vertical-"));
  initBacklogStore(repoRoot);
  const proj = path.join(repoRoot, "projects", "demo-film");
  mkdirSync(path.join(proj, "storyboard"), { recursive: true });
  writeFileSync(
    path.join(proj, "storyboard", "storyboard.yaml"),
    'schema_version: "0.2"\n',
  );
  writeFileSync(path.join(proj, "article.md"), ARTICLE, "utf8");
  writeFileSync(
    path.join(proj, "audio-config.yaml"),
    "voice: zh-CN-XiaoxiaoNeural\nbgm: calm\n",
    "utf8",
  );
  makeMock.mockReset().mockResolvedValue(0);
  draftChat.mockReset();
  probeMock.mockReset().mockResolvedValue(30);
  execFileMock.mockReset();
  execFileMock.mockImplementation(
    (
      _file: string,
      args: string[],
      cb?: (err: unknown, stdout: string, stderr: string) => void,
    ) => {
      const out = args[args.length - 1];
      if (typeof out === "string") writeFileSync(out, "trimmed", "utf8");
      cb?.(null, "", "");
      return undefined;
    },
  );
});
afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

describe("verticalArticleMd", () => {
  it("declares format: vertical and keeps every other frontmatter key", () => {
    const out = verticalArticleMd(ARTICLE);
    expect(out).toMatch(/^---\n/);
    expect(out).toMatch(/format: vertical/);
    expect(out).toMatch(/project: demo-film/);
    expect(out).toMatch(/language: zh-CN/);
    expect(out).toMatch(/voice: zh-CN-XiaoxiaoNeural/);
    expect(out).toContain("## Scenes");
    expect(out).toContain("旁白。");
  });

  it("throws when the article has no frontmatter", () => {
    expect(() => verticalArticleMd("# no frontmatter")).toThrow(
      /no frontmatter/,
    );
  });

  it("drops the landscape's visual-approval gate — the vertical is a derived edition", () => {
    const out = verticalArticleMd(
      "---\nproject: demo-film\nrequire_visual_approval: true\n---\nbody\n",
    );
    expect(out).toMatch(/format: vertical/);
    expect(out).not.toContain("require_visual_approval");
  });
});

describe("runVertical", () => {
  it("checks the master approval before requesting a shortened script", async () => {
    const proj = path.join(repoRoot, "projects", "demo-film");
    writeFileSync(path.join(proj, "article.md"), CAST_ARTICLE);
    seedBacklogFromYaml(
      repoRoot,
      `schema: backlog/1
ideas:
  - id: 2026-12-13-demo-film
    topic: 小说改编
    kind: novel
    status: drafted
    source: manual
    created: "2026-12-13"
    project: demo-film
`,
    );
    const source = parseArticle(CAST_ARTICLE);
    draftChat.mockResolvedValue({
      content: JSON.stringify({ scenes: source.scenes }),
      usage: { input: 1, output: 1 },
    });

    expect(await runVertical({ project: "demo-film", cwd: repoRoot })).toBe(2);
    expect(draftChat).not.toHaveBeenCalled();
    expect(makeMock).not.toHaveBeenCalled();
    expect(existsSync(verticalRootFor(proj))).toBe(false);
  });

  it.each(["hero", undefined, "unknown"])(
    "checks adapted scene casting before rendering (%s)",
    async (role) => {
      const proj = path.join(repoRoot, "projects", "demo-film");
      writeFileSync(path.join(proj, "article.md"), CAST_ARTICLE);
      const vRoot = verticalRootFor(proj);
      mkdirSync(path.join(vRoot, "output"), { recursive: true });
      writeFileSync(
        path.join(vRoot, "article.md"),
        verticalArticleMd(
          CAST_ARTICLE.replace(
            "    characters: [{ id: hero, variant: formal }]\n",
            "",
          ),
        ),
      );
      writeFileSync(
        path.join(vRoot, "output", "final-mixed.mp4"),
        "old master",
      );
      const source = parseArticle(CAST_ARTICLE);
      draftChat.mockResolvedValue({
        content: JSON.stringify({
          scenes: source.scenes.map(
            ({ characters: _characters, ...scene }, index) => ({
              ...scene,
              duration: 25,
              ...(index === 1 && role
                ? { characters: [{ id: role, variant: "formal" }] }
                : {}),
            }),
          ),
        }),
        usage: { input: 1, output: 1 },
      });

      const result = await runVertical({ project: "demo-film", cwd: repoRoot });

      expect(draftChat).toHaveBeenCalledTimes(1);
      expect(draftChat.mock.calls[0]?.[0].messages.at(-1).content).toContain(
        "characters",
      );
      if (role === "hero") {
        expect(result).toBe(0);
        const vertical = parseArticle(
          readFileSync(path.join(vRoot, "article.md"), "utf8"),
        );
        expect(vertical.frontmatter.cast).toEqual(source.frontmatter.cast);
        expect(vertical.scenes[0]?.characters).toBeUndefined();
        expect(vertical.scenes[1]?.characters).toEqual([
          { id: "hero", variant: "formal" },
        ]);
        expect(makeMock).toHaveBeenCalledTimes(1);
      } else {
        expect(result).toBe(1);
        expect(makeMock).not.toHaveBeenCalled();
      }
    },
  );

  it("carries only unchanged-narration audio into the vertical and dubs nothing", async () => {
    // F3: the copy is per scene and text-gated — wholesale copies re-key
    // nothing on a condensed script and leave dead WAVs behind.
    const proj = path.join(repoRoot, "projects", "demo-film");
    writeFileSync(path.join(proj, "article.md"), CAST_ARTICLE);
    const audioDir = path.join(proj, "assets", "audio");
    mkdirSync(audioDir, { recursive: true });
    for (const id of ["scene_1", "scene_2", "scene_7"]) {
      writeFileSync(path.join(audioDir, `${id}.wav`), "wav");
      writeFileSync(path.join(audioDir, `${id}.wav.json`), "{}");
    }
    const source = parseArticle(CAST_ARTICLE);
    // The adaptation keeps scene_1's narration word-for-word and rewrites
    // scene_2; scene_7 has no vertical counterpart at all.
    draftChat.mockResolvedValue({
      content: JSON.stringify({
        scenes: [
          { ...source.scenes[0], duration: 25 },
          {
            ...source.scenes[1],
            duration: 25,
            narration: "改写过的旁白，和横版完全不同。\n",
          },
        ],
      }),
      usage: { input: 1, output: 1 },
    });

    const code = await runVertical({ project: "demo-film", cwd: repoRoot });

    expect(code).toBe(0);
    const vAudio = path.join(verticalRootFor(proj), "assets", "audio");
    expect(existsSync(path.join(vAudio, "scene_1.wav"))).toBe(true);
    expect(existsSync(path.join(vAudio, "scene_1.wav.json"))).toBe(true);
    expect(existsSync(path.join(vAudio, "scene_2.wav"))).toBe(false);
    expect(existsSync(path.join(vAudio, "scene_7.wav"))).toBe(false);
    // The carried audio is already cast — make must not re-voice it.
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({
      project: verticalRootFor(proj),
      voiceCast: "off",
    });
  });

  it("builds the vertical workdir and renders it", async () => {
    const code = await runVertical({ project: "demo-film", cwd: repoRoot });
    expect(code).toBe(0);
    const vRoot = verticalRootFor(path.join(repoRoot, "projects", "demo-film"));
    expect(existsSync(path.join(vRoot, "article.md"))).toBe(true);
    expect(readFileSync(path.join(vRoot, "article.md"), "utf8")).toMatch(
      /format: vertical/,
    );
    expect(existsSync(path.join(vRoot, "audio-config.yaml"))).toBe(true);
    expect(existsSync(path.join(vRoot, "state.yaml"))).toBe(true);
    expect(makeMock).toHaveBeenCalledTimes(1);
    expect(makeMock.mock.calls[0]?.[0]).toMatchObject({ project: vRoot });
  });

  it("skips when a master exists and the article has not changed", async () => {
    const proj = path.join(repoRoot, "projects", "demo-film");
    const vRoot = verticalRootFor(proj);
    mkdirSync(path.join(vRoot, "output"), { recursive: true });
    writeFileSync(path.join(vRoot, "output", "final-mixed.mp4"), "mp4");
    const code = await runVertical({ project: "demo-film", cwd: repoRoot });
    expect(code).toBe(0);
    expect(makeMock).not.toHaveBeenCalled();
  });

  it("re-renders with --force", async () => {
    const proj = path.join(repoRoot, "projects", "demo-film");
    const vRoot = verticalRootFor(proj);
    mkdirSync(path.join(vRoot, "output"), { recursive: true });
    writeFileSync(path.join(vRoot, "output", "final-mixed.mp4"), "mp4");
    const code = await runVertical({
      project: "demo-film",
      cwd: repoRoot,
      force: true,
    });
    expect(code).toBe(0);
    expect(makeMock).toHaveBeenCalledTimes(1);
  });

  it("trims a master that lands over the 180s cap instead of failing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 181, max: 240 }),
        async (masterSeconds) => {
          probeMock
            .mockReset()
            .mockResolvedValueOnce(masterSeconds)
            .mockResolvedValue(179);
          execFileMock.mockClear();
          const proj = path.join(repoRoot, "projects", "demo-film");
          const vRoot = verticalRootFor(proj);
          mkdirSync(path.join(vRoot, "output"), { recursive: true });
          writeFileSync(path.join(vRoot, "output", "final-mixed.mp4"), "mp4");

          makeMock.mockImplementation(
            async ({ project }: { project: string }) => {
              expect(await loadCheckpoint(project, "storyboard")).toMatchObject(
                { status: "approved" },
              );
              return 0;
            },
          );
          const code = await runVertical({
            project: "demo-film",
            cwd: repoRoot,
            force: true,
          });

          expect(code).toBe(0);
          expect(execFileMock).toHaveBeenCalledTimes(1);
          const args = execFileMock.mock.calls[0]?.[1] as string[];
          const tIndex = args.indexOf("-t");
          expect(tIndex).toBeGreaterThan(-1);
          // last scene boundary that fits, capped one second under 180
          expect(Number(args[tIndex + 1])).toBeLessThanOrEqual(179);
          expect(Number(args[tIndex + 1])).toBeGreaterThan(0);
        },
      ),
      { numRuns: 20, examples: [[190]] },
    );
  });

  it("trims only the tail when the TTS outran the scripted scene durations", async () => {
    // 190s rendered from a 150s script (six 25s scenes): the planned
    // boundaries are stale, so cutting on one would drop a whole scene.
    probeMock.mockResolvedValueOnce(190).mockResolvedValue(179);
    const proj = path.join(repoRoot, "projects", "demo-film");
    const vRoot = verticalRootFor(proj);
    mkdirSync(path.join(vRoot, "output"), { recursive: true });
    writeFileSync(path.join(vRoot, "output", "final-mixed.mp4"), "mp4");
    mkdirSync(path.join(vRoot, "storyboard"), { recursive: true });
    writeFileSync(
      path.join(vRoot, "storyboard", "storyboard.yaml"),
      [
        'schema_version: "0.2"',
        "scenes:",
        ...Array.from(
          { length: 6 },
          (_, i) => `  - id: scene_${i + 1}\n    duration: 25`,
        ),
        "",
      ].join("\n"),
      "utf8",
    );

    const code = await runVertical({
      project: "demo-film",
      cwd: repoRoot,
      force: true,
    });

    expect(code).toBe(0);
    const args = execFileMock.mock.calls[0]?.[1] as string[];
    const tIndex = args.indexOf("-t");
    expect(Number(args[tIndex + 1])).toBe(179);
  });

  it("still fails when the master cannot be probed", async () => {
    probeMock.mockResolvedValue(0);
    const code = await runVertical({
      project: "demo-film",
      cwd: repoRoot,
      force: true,
    });
    expect(code).toBe(1);
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
