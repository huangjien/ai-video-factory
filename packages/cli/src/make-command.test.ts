import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { parseArticle, articleToStoryboardYaml } from "@video/draft";
import {
  approveCheckpoint,
  initState,
  writeProjectState,
} from "@video/workflow";
import { runMakeCli } from "./make-command.js";
import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { initBacklogStore } from "./backlog-store.js";

const ARTICLE = `---
project: mk-demo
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
\`\`\`
`;

let projectsRoot: string;

beforeAll(async () => {
  projectsRoot = await mkdtemp(path.join(tmpdir(), "vf-make-cmd-"));
  initBacklogStore(projectsRoot);
  const proj = path.join(projectsRoot, "projects", "mk-demo");
  await mkdir(path.join(proj, "storyboard"), { recursive: true });
  await writeProjectState(proj, initState("mk-demo"));
  await writeFile(path.join(proj, "article.md"), ARTICLE, "utf8");
  await writeFile(
    path.join(proj, "audio-config.yaml"),
    "voice: zh-CN-YunjianNeural\nbgm: calm\n",
    "utf8",
  );
});

afterAll(async () => {
  await rm(projectsRoot, { recursive: true, force: true }).catch(() => {});
});

describe("runMakeCli", () => {
  it("fails with exit 1 on an unknown project", async () => {
    const code = await runMakeCli({
      project: "no-such-project",
      cwd: projectsRoot,
      dryRun: true,
    });
    expect(code).toBe(1);
  });

  it("dry-run plans every step, executes nothing, exits 0", async () => {
    const code = await runMakeCli({
      project: "mk-demo",
      cwd: projectsRoot,
      fake: true,
      dryRun: true,
    });
    expect(code).toBe(0);
    // Dry-run must not materialize any pipeline outputs.
    expect(
      existsSync(path.join(projectsRoot, "projects", "mk-demo", "assets")),
    ).toBe(false);
    expect(
      existsSync(path.join(projectsRoot, "projects", "mk-demo", "captions")),
    ).toBe(false);
  });
});

describe("runMakeCli — an unreadable backlog store fails closed (2026-12-08)", () => {
  let brokenRoot: string;
  let errors: string[];

  beforeAll(async () => {
    brokenRoot = await mkdtemp(path.join(tmpdir(), "vf-make-broken-"));
    const proj = path.join(brokenRoot, "projects", "broken-demo");
    await mkdir(path.join(proj, "storyboard"), { recursive: true });
    await writeProjectState(proj, initState("broken-demo"));
    await writeFile(path.join(proj, "article.md"), ARTICLE, "utf8");
    await writeFile(
      path.join(proj, "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: calm\n",
      "utf8",
    );
    errors = [];
    vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      errors.push(String(m));
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await rm(brokenRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("refuses with exit 2, spends nothing, and names the cause and the fix", async () => {
    mkdirSync(path.join(brokenRoot, "data"), { recursive: true });
    writeFileSync(
      path.join(brokenRoot, "data", "factory.db"),
      "not a database",
      "utf8",
    );
    const code = await runMakeCli({
      project: "broken-demo",
      cwd: brokenRoot,
      fake: true,
    });
    expect(code).toBe(2);
    const out = errors.join("\n");
    expect(out).toContain("backlog.yaml");
    expect(out).toContain("未产生任何花费");
    // Nothing was rendered — the run stopped before any paid step.
    expect(
      existsSync(path.join(brokenRoot, "projects", "broken-demo", "output")),
    ).toBe(false);
  });
});

describe("runMakeCli — the partial receipt (2026-12-08)", () => {
  let partialRoot: string;

  beforeAll(async () => {
    partialRoot = await mkdtemp(path.join(tmpdir(), "vf-make-partial-"));
    initBacklogStore(partialRoot);
    const proj = path.join(partialRoot, "projects", "partial-demo");
    await mkdir(path.join(proj, "storyboard"), { recursive: true });
    await writeProjectState(proj, initState("partial-demo"));
    await writeFile(path.join(proj, "article.md"), ARTICLE, "utf8");
    await writeFile(
      path.join(proj, "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: calm\n",
      "utf8",
    );
    seedBacklogFromYaml(
      partialRoot,
      `schema: backlog/1
ideas:
  - id: 2026-12-08-partial-demo
    topic: 半途而废的片
    status: drafted
    source: manual
    created: "2026-12-08"
    project: partial-demo
`,
    );
  });

  afterAll(async () => {
    await rm(partialRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("stamps how far the run got, even when the run failed", async () => {
    // The render fails (no project state for the renderer), so the
    // whole-make receipt never lands — but the PARTIAL state does: it is
    // what another machine needs to see.
    const code = await runMakeCli({
      project: "partial-demo",
      cwd: partialRoot,
      fake: true,
    });
    expect(code).toBe(1);
    const store = parseYaml(
      readFileSync(path.join(partialRoot, "backlog.yaml"), "utf8"),
    ) as { ideas: { progress?: Record<string, string> }[] };
    const partial = store.ideas[0]?.progress?.["make-zh.partial"];
    expect(partial).toBeTypeOf("string");
    const parsed = JSON.parse(partial ?? "{}") as {
      done: string[];
      stopped?: string;
    };
    expect(parsed.done.length).toBeGreaterThan(3);
    expect(parsed.stopped).toBe("render-preview");
    // The coarse whole-make receipt stays absent — the make did not finish.
    expect(store.ideas[0]?.progress?.["make-zh"]).toBeUndefined();
  });
});

describe("runMakeCli — novel adaptation gates (2026-12-07)", () => {
  let novelRoot: string;
  const ENTRY = (progress: string) =>
    `schema: backlog/1
ideas:
  - id: 2026-12-07-novel-demo
    topic: 小说改编
    status: drafted
    source: manual
    created: "2026-12-07"
    project: novel-demo
    kind: novel
    progress:
${progress}
`;

  beforeAll(async () => {
    novelRoot = await mkdtemp(path.join(tmpdir(), "vf-make-novel-"));
    initBacklogStore(novelRoot);
    const proj = path.join(novelRoot, "projects", "novel-demo");
    await mkdir(path.join(proj, "storyboard"), { recursive: true });
    await writeProjectState(proj, initState("novel-demo"));
    await writeFile(path.join(proj, "article.md"), ARTICLE, "utf8");
    // 预写派生 storyboard：质量测试的 checkpoint 批准要求 article 与
    // storyboard 一致，否则 make 的 sync-storyboard 会把批准作废。
    await writeFile(
      path.join(proj, "storyboard", "storyboard.yaml"),
      articleToStoryboardYaml(parseArticle(ARTICLE)),
      "utf8",
    );
    await writeFile(
      path.join(proj, "audio-config.yaml"),
      "voice: zh-CN-YunjianNeural\nbgm: calm\n",
      "utf8",
    );
    for (const root of [
      path.join(proj, "l10n", "en-US"),
      path.join(proj, "vertical"),
    ]) {
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, "article.md"), ARTICLE, "utf8");
      await writeFile(
        path.join(root, "audio-config.yaml"),
        "bgm: calm\n",
        "utf8",
      );
    }
  });

  afterAll(async () => {
    await rm(novelRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("refuses with exit 2 while an approval receipt is missing", async () => {
    seedBacklogFromYaml(
      novelRoot,
      ENTRY('      characters: "2026-12-07T09:00:00Z"'),
    );
    const code = await runMakeCli({
      project: "novel-demo",
      cwd: novelRoot,
      dryRun: true,
    });
    expect(code).toBe(2);
  });

  it("uses the master approval for direct edition paths and nested working directories", async () => {
    const master = path.join(novelRoot, "projects", "novel-demo");
    const english = path.join(master, "l10n", "en-US");
    const vertical = path.join(master, "vertical");
    seedBacklogFromYaml(
      novelRoot,
      ENTRY('      characters: "2026-12-07T09:00:00Z"'),
    );
    const alias = path.join(novelRoot, "english-alias");
    await symlink(english, alias, "dir");
    const cases = [
      { project: "novel-demo", lang: "en-US", cwd: novelRoot },
      { project: english, cwd: novelRoot },
      { project: ".", cwd: english },
      { project: english, cwd: projectsRoot },
      { project: vertical, cwd: novelRoot },
      { project: alias, cwd: novelRoot },
    ];
    const codes = await Promise.all(
      cases.map((opts) => runMakeCli({ ...opts, fake: true, dryRun: true })),
    );
    expect(codes).toEqual([2, 2, 2, 2, 2, 2]);
  });

  it("runs once all three receipts are stamped", async () => {
    seedBacklogFromYaml(
      novelRoot,
      ENTRY(
        '      script-review: "2026-12-07T08:00:00Z"\n      characters: "2026-12-07T09:00:00Z"\n      "storyboard-frames": "2026-12-07T10:00:00Z"',
      ),
    );
    const english = path.join(
      novelRoot,
      "projects",
      "novel-demo",
      "l10n",
      "en-US",
    );
    for (const project of ["novel-demo", english]) {
      expect(
        await runMakeCli({ project, cwd: novelRoot, fake: true, dryRun: true }),
      ).toBe(0);
    }
  });

  it(
    "a successful fake make upserts the quality markers on the entry",
    // This one renders a real MP4 through ffmpeg, so it needs more than the
    // suite-wide 30s budget (vitest.config.ts): the same test passes alone
    // in seconds, but the full run — 275 files, 4 forks, coverage on —
    // starves ffmpeg of CPU and it blows the deadline.
    { timeout: 180_000 },
    async () => {
      // render-preview gates on the storyboard checkpoint — the same gate a
      // real run passes before it reaches the mix.
      // approve requires the storyboard artifact on disk.
      await mkdir(path.join(novelRoot, "storyboard"), { recursive: true });
      await writeFile(
        path.join(novelRoot, "storyboard", "storyboard.yaml"),
        "scenes: []\n",
        "utf8",
      );
      const approved = await approveCheckpoint(
        path.join(novelRoot, "projects", "novel-demo"),
        { stage: "storyboard" },
      );
      console.log("APPROVE:", JSON.stringify(approved));
      seedBacklogFromYaml(
        novelRoot,
        ENTRY(
          '      script-review: "2026-12-07T08:00:00Z"\n      characters: "2026-12-07T09:00:00Z"\n      "storyboard-frames": "2026-12-07T10:00:00Z"',
        ),
      );
      const code = await runMakeCli({
        project: "novel-demo",
        cwd: novelRoot,
        fake: true,
      });
      expect(code).toBe(0);
      const entry = parseYaml(
        readFileSync(path.join(novelRoot, "backlog.yaml"), "utf8"),
      ).ideas[0];
      expect(entry.quality.sfx).toBe("mock");
      expect(entry.quality.voice).toBe("single");
      expect(entry.progress["make-zh"]).toBeDefined();
    },
  );
});
