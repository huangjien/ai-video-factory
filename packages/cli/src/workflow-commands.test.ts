import { initBacklogStore } from "./backlog-store.js";
import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import {
  appendCheckpoint,
  initState,
  writeProjectState,
} from "@video/workflow";
import {
  registerWorkflow,
  runApprove,
  runReject,
  runResume,
  runReset,
  runRollback,
} from "./workflow-commands.js";

let projectsRoot: string;

beforeAll(async () => {
  projectsRoot = await mkdtemp(path.join(tmpdir(), "vf-wf-cli-"));
  initBacklogStore(projectsRoot);
});

afterAll(async () => {
  await rm(projectsRoot, { recursive: true, force: true }).catch(() => {});
  vi.restoreAllMocks();
});

async function makeProject(name: string): Promise<string> {
  const proj = path.join(projectsRoot, "projects", name);
  await mkdir(path.join(proj, "storyboard"), { recursive: true });
  await writeProjectState(proj, initState(name));
  return proj;
}

async function atReviewGate(proj: string): Promise<void> {
  const state = initState(path.basename(proj));
  state.status = "WAITING_REVIEW";
  state.current_stage = "storyboard";
  await writeProjectState(proj, state);
  await writeFile(
    path.join(proj, "storyboard", "storyboard.yaml"),
    'schema_version: "0.1"\n',
    "utf8",
  );
  await appendCheckpoint(proj, {
    id: "storyboard-test",
    stage: "storyboard",
    status: "approved",
    created_at: new Date().toISOString(),
    approved_at: new Date().toISOString(),
    human_changes: [],
    notes: "",
  });
}

describe("workflow verb wrappers — resolution failures", () => {
  it("runApprove / runReject / runRollback / runResume fail on an unknown project", async () => {
    for (const fn of [
      (cwd: string) => runApprove("ghost", "storyboard", cwd, false),
      (cwd: string) => runReject("ghost", "wrong-content", cwd),
      (cwd: string) => runRollback("ghost", "some-id", cwd),
      (cwd: string) => runResume("ghost", cwd),
      (cwd: string) => runReset("ghost", "init", cwd, false),
    ]) {
      expect(await fn(projectsRoot)).toBe(1);
    }
  });
});

describe("workflow verb wrappers — happy paths", () => {
  it("runApprove approves a WAITING_REVIEW storyboard gate", async () => {
    const proj = await makeProject("wf-approve");
    await atReviewGate(proj);
    expect(await runApprove("wf-approve", "storyboard", projectsRoot)).toBe(0);
  });

  it("runReject records the reason on the checkpoint", async () => {
    const proj = await makeProject("wf-reject");
    await atReviewGate(proj);
    expect(await runReject("wf-reject", "wrong-pacing", projectsRoot)).toBe(0);
  });

  it("runReset rewinds to DRAFT", async () => {
    const proj = await makeProject("wf-reset");
    await atReviewGate(proj);
    await runApprove("wf-reset", "storyboard", projectsRoot);
    expect(await runReset("wf-reset", "storyboard", projectsRoot)).toBe(0);
  });

  it("runRollback rejects an unknown checkpoint id via the wrapper", async () => {
    await makeProject("wf-rb");
    expect(await runRollback("wf-rb", "no-such-checkpoint", projectsRoot)).toBe(
      1,
    );
  });
});

describe("runResume — cli-flow branches", () => {
  it("prints the next-command hint for a storyboard-stage project", async () => {
    const proj = await makeProject("wf-resume");
    const state = initState("wf-resume");
    state.current_stage = "storyboard";
    await writeProjectState(proj, state);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
      logs.push(String(m));
    });
    expect(await runResume("wf-resume", projectsRoot)).toBe(0);
    expect(logs.join("\n")).toContain("video make");
  });

  it("reports nothing to resume for a FINAL_APPROVED project", async () => {
    const proj = await makeProject("wf-final");
    const state = initState("wf-final");
    state.status = "FINAL_APPROVED";
    await writeProjectState(proj, state);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
      logs.push(String(m));
    });
    expect(await runResume("wf-final", projectsRoot)).toBe(0);
    expect(logs.join("\n")).toContain("nothing to resume");
  });
});

describe("registerWorkflow — commander one-argument forms", () => {
  // The one-arg forms auto-discover the project, so each test gets its own
  // isolated root holding exactly one project.
  async function soloRoot(name: string): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), `vf-wf-solo-${name}-`));
    initBacklogStore(root);
    const proj = path.join(root, "projects", name);
    await mkdir(path.join(proj, "storyboard"), { recursive: true });
    await writeProjectState(proj, initState(name));
    await atReviewGate(proj);
    return root;
  }

  function program(): Command {
    const p = new Command();
    p.exitOverride(); // never process.exit on help/errors
    registerWorkflow(p);
    return p;
  }

  it("`video reject <reason>` shuffles the arg into the reason slot", async () => {
    const root = await soloRoot("solo");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
      logs.push(String(m));
    });
    const p = program();
    await p.parseAsync([
      "node",
      "video",
      "reject",
      "wrong-content",
      "--cwd",
      root,
    ]);
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("rejected: wrong-content");
    process.exitCode = 0;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it("`video reject` without any argument errors", async () => {
    const err = vi
      .spyOn(console, "error")
      .mockImplementation((m?: unknown) => void String(m));
    const p = program();
    await p.parseAsync(["node", "video", "reject", "--cwd", projectsRoot]);
    expect(process.exitCode).toBe(1);
    expect(err.mock.calls.flat().join(" ")).toContain("missing reason");
    process.exitCode = 0;
  });

  it("`video rollback <id>` shuffles the arg into the checkpoint slot", async () => {
    const root = await soloRoot("solorb");
    const err = vi
      .spyOn(console, "error")
      .mockImplementation((m?: unknown) => void String(m));
    const p = program();
    await p.parseAsync([
      "node",
      "video",
      "rollback",
      "definitely-missing",
      "--cwd",
      root,
    ]);
    expect(process.exitCode).toBe(1);
    expect(err.mock.calls.flat().join(" ")).toContain(
      'unknown checkpoint "definitely-missing"',
    );
    process.exitCode = 0;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
});

// PR 02 (video-build-migration): standalone `resume` for article projects
// must clear the same production approval gates as `make` before any paid
// pipeline work. runMake is mocked so the test pins the boundary (gate
// before pipeline) without spending or rendering.
vi.mock("@video/make", () => ({
  runMake: vi.fn(async () => ({ steps: [], outputFiles: [] })),
}));

import { runMake } from "@video/make";
import { seedBacklogFromYaml } from "./test-backlog-seed.js";

describe("runResume — article-flow production gates", () => {
  let gateRoot: string;
  const corruptStore = ":\n  - [unclosed\n";

  const ARTICLE = `---
project: wf-gate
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
\`\`\`
`;

  beforeAll(async () => {
    gateRoot = await mkdtemp(path.join(tmpdir(), "vf-wf-gates-"));
    initBacklogStore(gateRoot);
    const proj = path.join(gateRoot, "projects", "wf-gate");
    await mkdir(path.join(proj, "storyboard"), { recursive: true });
    await writeProjectState(proj, initState("wf-gate"));
    await writeFile(path.join(proj, "article.md"), ARTICLE, "utf8");
  });

  afterAll(async () => {
    await rm(gateRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("exits 2 on a corrupt backlog store and never reaches the pipeline", async () => {
    mkdirSync(path.join(gateRoot, "data"), { recursive: true });
    writeFileSync(
      path.join(gateRoot, "data", "factory.db"),
      "not a database",
      "utf8",
    );
    const err = vi
      .spyOn(console, "error")
      .mockImplementation((m?: unknown) => void String(m));
    try {
      const code = await runResume("wf-gate", gateRoot);
      expect(code).toBe(2);
      expect(err.mock.calls.flat().join(" ")).toContain(
        "backlog 数据库无法读取",
      );
      expect(vi.mocked(runMake)).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      // The broken database goes: the next test needs a store.
      rmSync(path.join(gateRoot, "data"), { recursive: true, force: true });
      initBacklogStore(gateRoot);
      await rm(path.join(gateRoot, "backlog.yaml"), { force: true });
    }
  });

  it("exits 2 when a novel entry is missing gate receipts", async () => {
    seedBacklogFromYaml(
      gateRoot,
      `schema: backlog/1\nideas:\n  - id: "2026-12-13-novel-gate"\n    topic: 测试小说\n    kind: novel\n    status: drafting\n    source: manual\n    created: "2026-12-13"\n    project: wf-gate\n`,
    );
    const err = vi
      .spyOn(console, "error")
      .mockImplementation((m?: unknown) => void String(m));
    try {
      const code = await runResume("wf-gate", gateRoot);
      expect(code).toBe(2);
      expect(err.mock.calls.flat().join(" ")).toContain("小说改编未过审批门");
      expect(vi.mocked(runMake)).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      // The broken database goes: the next test needs a store.
      rmSync(path.join(gateRoot, "data"), { recursive: true, force: true });
      initBacklogStore(gateRoot);
      await rm(path.join(gateRoot, "backlog.yaml"), { force: true });
    }
  });

  it("proceeds into the pipeline when no backlog entry matches (compat)", async () => {
    vi.mocked(runMake).mockClear();
    const code = await runResume("wf-gate", gateRoot);
    expect(code).toBe(0);
    expect(vi.mocked(runMake)).toHaveBeenCalledTimes(1);
  });

  it("resolves approval back to the master when resuming an edition", async () => {
    const edition = path.join(gateRoot, "projects", "wf-gate", "l10n", "en-US");
    await mkdir(edition, { recursive: true });
    await writeProjectState(edition, initState("wf-gate"));
    await writeFile(path.join(edition, "article.md"), ARTICLE, "utf8");
    seedBacklogFromYaml(
      gateRoot,
      `schema: backlog/1\nideas:\n  - id: "2026-12-13-novel-gate"\n    topic: 测试小说\n    kind: novel\n    status: drafting\n    source: manual\n    created: "2026-12-13"\n    project: wf-gate\n`,
    );
    vi.mocked(runMake).mockClear();
    try {
      const byPath = await runResume(edition, projectsRoot);
      const byCwd = await runResume(undefined, edition);
      expect([byPath, byCwd]).toEqual([2, 2]);
      expect(vi.mocked(runMake)).not.toHaveBeenCalled();
    } finally {
      await rm(path.join(gateRoot, "backlog.yaml"), { force: true });
    }
  });
});
