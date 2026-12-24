import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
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
import type {
  applyVoiceCastRewrite,
  createVoiceCastChat,
  proposeVoiceCastRewrites,
} from "@video/make";

// Stub @video/make so the command runs without a provider, an API key, or
// a network. The propose/apply seams are the boundary under test — the
// command only orchestrates them.
const applyRewrite = vi.fn<typeof applyVoiceCastRewrite>(async () => []);
const createChat = vi.fn<typeof createVoiceCastChat>(() => async () => "chat");
const proposeRewrites = vi.fn<typeof proposeVoiceCastRewrites>(
  async () => ({}),
);
vi.mock("@video/make", () => ({
  applyVoiceCastRewrite: (...a: unknown[]) =>
    (applyRewrite as (...x: unknown[]) => unknown)(...a),
  createVoiceCastChat: (...a: unknown[]) =>
    (createChat as (...x: unknown[]) => unknown)(...a),
  proposeVoiceCastRewrites: (...a: unknown[]) =>
    (proposeRewrites as (...x: unknown[]) => unknown)(...a),
}));

import {
  runVoiceCastCommand,
  registerVoiceCast,
} from "./voice-cast-command.js";
import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { Command } from "commander";

const ARTICLE = `---
project: demo
language: zh-CN
duration_target_sec: 12
voice: zh-CN-YunjianNeural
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
    duration: 7
    caption: 二
    visual: 屏幕录制
    narration: 第二场的话。
\`\`\`
`;

const PROPOSAL = "voice-cast-proposal.json";
const ARTICLE_SHA = createHash("sha256").update(ARTICLE).digest("hex");

let consoleOutput: string[] = [];
let consoleErrors: string[] = [];
const origLog = console.log;
const origErr = console.error;
let fixtureRoot: string | undefined;

beforeEach(() => {
  consoleOutput = [];
  consoleErrors = [];
  applyRewrite.mockReset();
  applyRewrite.mockImplementation(async () => []);
  createChat.mockReset();
  createChat.mockImplementation(() => async () => "chat");
  proposeRewrites.mockReset();
  proposeRewrites.mockImplementation(async () => ({}));
  captureConsole();
});
afterEach(() => {
  console.log = origLog;
  console.error = origErr;
  process.exitCode = undefined;
  if (fixtureRoot !== undefined) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = undefined;
  }
});

function captureConsole() {
  console.log = (...a: unknown[]) => {
    consoleOutput.push(a.join(" "));
  };
  console.error = (...a: unknown[]) => {
    consoleErrors.push(a.join(" "));
  };
}

/** A project with a valid article.md under <root>/projects/demo, plus an
 *  empty backlog store so the production gates pass. */
function mkFixture(): { root: string; proj: string } {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "video-voice-cast-"));
  const proj = path.join(fixtureRoot, "projects", "demo");
  mkdirSync(proj, { recursive: true });
  writeFileSync(path.join(proj, "article.md"), ARTICLE, "utf8");
  // state.yaml keeps the directory a project root even when article.md
  // is removed by an error-path test.
  writeFileSync(path.join(proj, "state.yaml"), "status: DRAFT\n");
  seedBacklogFromYaml(fixtureRoot, "schema: backlog/1\nideas: []\n");
  return { root: fixtureRoot, proj };
}

/** Same project, but the backlog marks it an unreviewed novel adaptation. */
function mkNovelFixture(): { root: string; proj: string } {
  const f = mkFixture();
  seedBacklogFromYaml(
    f.root,
    [
      "schema: backlog/1",
      "ideas:",
      "  - id: 2026-12-01-demo-novel",
      "    topic: demo novel",
      "    status: drafting",
      "    kind: novel",
      "    project: demo",
      "    created: 2026-12-01",
    ].join("\n"),
  );
  return f;
}

/** The store is fail-closed input: a db file that is not a database. */
function mkCorruptStoreFixture(): { root: string; proj: string } {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "video-voice-cast-"));
  const proj = path.join(fixtureRoot, "projects", "demo");
  mkdirSync(path.join(fixtureRoot, "data"), { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(path.join(proj, "article.md"), ARTICLE, "utf8");
  writeFileSync(path.join(fixtureRoot, "data", "factory.db"), "not a database");
  return { root: fixtureRoot, proj };
}

function writeProposal(proj: string, proposal: unknown): void {
  writeFileSync(
    path.join(proj, PROPOSAL),
    typeof proposal === "string" ? proposal : JSON.stringify(proposal, null, 2),
    "utf8",
  );
}

describe("runVoiceCastCommand — project and article validation", () => {
  it("returns 1 and lists the available projects when none match", async () => {
    const { root } = mkFixture();
    const code = await runVoiceCastCommand("no-such", { cwd: root });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/no project matching "no-such"/);
    expect(proposeRewrites).not.toHaveBeenCalled();
  });

  it("returns 1 when the project has no article.md", async () => {
    const { root, proj } = mkFixture();
    rmSync(path.join(proj, "article.md"));
    const code = await runVoiceCastCommand("demo", { cwd: root });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/^voice-cast: /);
    expect(proposeRewrites).not.toHaveBeenCalled();
  });

  it("returns 1 when article.md frontmatter is malformed", async () => {
    const { root, proj } = mkFixture();
    writeFileSync(
      path.join(proj, "article.md"),
      "---\nproject: demo\n---\n\n# 没有语言设置\n",
      "utf8",
    );
    const code = await runVoiceCastCommand("demo", { cwd: root });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/^voice-cast: /);
    expect(proposeRewrites).not.toHaveBeenCalled();
  });
});

describe("runVoiceCastCommand — proposing (the default pass)", () => {
  it("saves a proposal keyed to the article revision", async () => {
    const { root, proj } = mkFixture();
    proposeRewrites.mockResolvedValue({ scene_1: "新的第一场。" });
    const code = await runVoiceCastCommand("demo", { cwd: root });
    expect(code).toBe(0);
    expect(createChat).toHaveBeenCalledTimes(1);
    expect(proposeRewrites).toHaveBeenCalledTimes(1);
    const [calledRoot, article, chat] = proposeRewrites.mock.calls[0]!;
    expect(calledRoot).toBe(proj);
    expect(article.scenes.map((s) => s.id)).toEqual(["scene_1", "scene_2"]);
    expect(chat).toBe(createChat.mock.results[0]?.value);

    const file = path.join(proj, PROPOSAL);
    expect(existsSync(file)).toBe(true);
    // The file was written by the command itself this run, so its JSON
    // shape is the contract the module just honored.
    const saved = JSON.parse(readFileSync(file, "utf8")) as {
      sourceSha256: string;
      narrations: Record<string, string>;
    };
    expect(saved.sourceSha256).toBe(ARTICLE_SHA);
    expect(saved.narrations).toEqual({ scene_1: "新的第一场。" });
  });

  it("prints a before/after diff only for the proposed scenes", async () => {
    const { root } = mkFixture();
    proposeRewrites.mockResolvedValue({ scene_1: "新的第一场。" });
    await runVoiceCastCommand("demo", { cwd: root });
    const out = consoleOutput.join("\n");
    expect(out).toContain("scene_1");
    expect(out).toContain("- 第一场的话。");
    expect(out).toContain("+ 新的第一场。");
    expect(out).not.toContain("第二场");
    expect(out).toMatch(/rerun this command with --apply/);
  });

  it("still writes the proposal and says so when nothing is proposed", async () => {
    const { root, proj } = mkFixture();
    proposeRewrites.mockResolvedValue({});
    const code = await runVoiceCastCommand("demo", { cwd: root });
    expect(code).toBe(0);
    expect(consoleOutput.join("\n")).toMatch(/No narration edits proposed\./);
    const saved = JSON.parse(
      readFileSync(path.join(proj, PROPOSAL), "utf8"),
    ) as { narrations: Record<string, string> };
    expect(saved.narrations).toEqual({});
  });

  it("returns 2 and never proposes while the novel gates are pending", async () => {
    const { root } = mkNovelFixture();
    const code = await runVoiceCastCommand("demo", { cwd: root });
    expect(code).toBe(2);
    const err = consoleErrors.join("\n");
    expect(err).toMatch(/小说改编未过审批门/);
    expect(err).toMatch(/voice-cast 不执行/);
    expect(err).toMatch(/video backlog record demo/);
    expect(proposeRewrites).not.toHaveBeenCalled();
    expect(createChat).not.toHaveBeenCalled();
  });

  it("fails closed when the backlog store is unreadable", async () => {
    const { root } = mkCorruptStoreFixture();
    const code = await runVoiceCastCommand("demo", { cwd: root });
    expect(code).toBe(2);
    expect(consoleErrors.join("\n")).toMatch(/backlog store unreadable/);
    expect(proposeRewrites).not.toHaveBeenCalled();
  });
});

describe("runVoiceCastCommand — applying (--apply)", () => {
  it("applies a reviewed proposal without talking to any provider", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, {
      sourceSha256: ARTICLE_SHA,
      narrations: { scene_1: "改后的旁白。" },
    });
    const code = await runVoiceCastCommand("demo", { cwd: root, apply: true });
    expect(code).toBe(0);
    expect(createChat).not.toHaveBeenCalled();
    expect(proposeRewrites).not.toHaveBeenCalled();
    expect(applyRewrite).toHaveBeenCalledTimes(1);
    const [calledRoot, , narrations] = applyRewrite.mock.calls[0]!;
    expect(calledRoot).toBe(proj);
    expect(narrations).toEqual({ scene_1: "改后的旁白。" });
    expect(consoleOutput.join("\n")).toMatch(/Applied 1 narration edit\(s\)/);
    expect(consoleOutput.join("\n")).toMatch(/article\.md\.bak/);
  });

  it("refuses a proposal written against a different article revision", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, {
      sourceSha256: "not-the-article-digest",
      narrations: { scene_1: "改后的旁白。" },
    });
    const code = await runVoiceCastCommand("demo", { cwd: root, apply: true });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/article\.md changed/);
    expect(applyRewrite).not.toHaveBeenCalled();
  });

  it("refuses a proposal that is not valid JSON", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, "{ broken");
    const code = await runVoiceCastCommand("demo", { cwd: root, apply: true });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/^voice-cast: /);
    expect(applyRewrite).not.toHaveBeenCalled();
  });

  it("refuses a proposal missing the narrations map", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, { sourceSha256: ARTICLE_SHA });
    const code = await runVoiceCastCommand("demo", { cwd: root, apply: true });
    expect(code).toBe(1);
    expect(consoleErrors.join("\n")).toMatch(/Invalid proposal/);
    expect(applyRewrite).not.toHaveBeenCalled();
  });

  it("refuses a proposal whose root is not an object", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, null);
    expect(await runVoiceCastCommand("demo", { cwd: root, apply: true })).toBe(
      1,
    );
    expect(consoleErrors.join("\n")).toMatch(/Invalid proposal/);

    writeProposal(proj, "just a string");
    expect(await runVoiceCastCommand("demo", { cwd: root, apply: true })).toBe(
      1,
    );
    expect(consoleErrors.join("\n")).toMatch(/Invalid proposal/);
    expect(applyRewrite).not.toHaveBeenCalled();
  });

  it("refuses narration edits that are whitespace-only or a list", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, {
      sourceSha256: ARTICLE_SHA,
      narrations: { scene_1: "   " },
    });
    expect(await runVoiceCastCommand("demo", { cwd: root, apply: true })).toBe(
      1,
    );
    expect(consoleErrors.join("\n")).toMatch(/Invalid proposal/);

    writeProposal(proj, {
      sourceSha256: ARTICLE_SHA,
      narrations: ["第一场的话。"],
    });
    expect(await runVoiceCastCommand("demo", { cwd: root, apply: true })).toBe(
      1,
    );
    expect(consoleErrors.join("\n")).toMatch(/Invalid proposal/);
    expect(applyRewrite).not.toHaveBeenCalled();
  });

  it("reports an empty proposal and applies nothing", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, { sourceSha256: ARTICLE_SHA, narrations: {} });
    const code = await runVoiceCastCommand("demo", { cwd: root, apply: true });
    expect(code).toBe(0);
    expect(consoleOutput.join("\n")).toMatch(/no narration edits/i);
    expect(applyRewrite).not.toHaveBeenCalled();
  });
});

describe("registerVoiceCast — CLI wiring", () => {
  it("registers the voice-cast command with its options", () => {
    const program = new Command();
    registerVoiceCast(program);
    const cmd = program.commands.find((c) => c.name() === "voice-cast");
    expect(cmd).toBeDefined();
    for (const opt of ["--cwd", "--apply"]) {
      expect(cmd?.options.map((o) => o.long)).toContain(opt);
    }
  });

  it("runs end to end: applies the proposal and sets the exit code", async () => {
    const { root, proj } = mkFixture();
    writeProposal(proj, {
      sourceSha256: ARTICLE_SHA,
      narrations: { scene_2: "第二场的新说法。" },
    });
    const program = new Command();
    registerVoiceCast(program);
    await program.parseAsync(["voice-cast", "demo", "--cwd", root, "--apply"], {
      from: "user",
    });
    expect(applyRewrite).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });
});
