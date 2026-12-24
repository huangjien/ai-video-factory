import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

const {
  renderPreviewProjectMock,
  loadOrCompileStoryboardMock,
  renderPlanToVideoMock,
  faststartMock,
  closeSharedBrowserMock,
  writeQaArtifactsMock,
  loadAudioConfigMock,
  mixOptionsFromAudioConfigMock,
  mixProjectMock,
} = vi.hoisted(() => ({
  renderPreviewProjectMock: vi.fn(),
  loadOrCompileStoryboardMock: vi.fn(),
  renderPlanToVideoMock: vi.fn(),
  faststartMock: vi.fn(),
  closeSharedBrowserMock: vi.fn(),
  writeQaArtifactsMock: vi.fn(),
  loadAudioConfigMock: vi.fn(),
  mixOptionsFromAudioConfigMock: vi.fn(),
  mixProjectMock: vi.fn(),
}));

// The renderer and QA are the seams: ffmpeg/Chrome/network stay out of
// the test; workflow (state.yaml, runs, transitions) runs REAL against a
// temp project so the command's orchestration is exercised end to end.
vi.mock("@video/video-renderer", () => ({
  renderPreviewProject: renderPreviewProjectMock,
  loadOrCompileStoryboard: loadOrCompileStoryboardMock,
  renderPlanToVideo: renderPlanToVideoMock,
  faststart: faststartMock,
  closeSharedBrowser: closeSharedBrowserMock,
}));
vi.mock("@video/qa", () => ({ writeQaArtifacts: writeQaArtifactsMock }));
vi.mock("@video/make", () => ({
  loadAudioConfig: loadAudioConfigMock,
  mixOptionsFromAudioConfig: mixOptionsFromAudioConfigMock,
  mixProject: mixProjectMock,
}));

import {
  registerFinal,
  registerPreview,
  runFinal,
  runPreview,
  type FinalOptions,
} from "./render-command.js";

let workspace: string;
let spied: ReturnType<typeof vi.spyOn>[];
/** Everything the command printed to a given console stream this test. */
function printed(stream: 0 | 1 | 2): string {
  return (spied[stream]!.mock.calls as unknown[][])
    .map((call) => call.map(String).join(" "))
    .join("\n");
}
beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "video-render-command-"));
  spied = (["error", "log", "warn"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  renderPreviewProjectMock.mockReset().mockResolvedValue({
    ok: true,
    lines: [],
    warnings: [],
    error: "",
  });
  loadOrCompileStoryboardMock
    .mockReset()
    .mockResolvedValue({ renderPlan: { id: "plan-1" } });
  renderPlanToVideoMock.mockReset().mockResolvedValue(undefined);
  faststartMock.mockReset().mockResolvedValue(undefined);
  closeSharedBrowserMock.mockReset().mockResolvedValue(undefined);
  writeQaArtifactsMock.mockReset().mockResolvedValue({
    ok: true,
    findings: [],
  });
  loadAudioConfigMock.mockReset().mockResolvedValue({});
  mixOptionsFromAudioConfigMock.mockReset().mockResolvedValue({});
  mixProjectMock.mockReset().mockResolvedValue({
    ok: true,
    lines: [],
    warnings: [],
    error: "",
  });
});
afterEach(() => {
  for (const s of spied) s.mockRestore();
  rmSync(workspace, { recursive: true, force: true });
});

function makeProject(name: string, state?: object): string {
  const root = path.join(workspace, "projects", name);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    path.join(root, "state.yaml"),
    state === undefined
      ? "status: APPROVED\ncurrent_stage: review\ncheckpoint: { id: cp-1, status: APPROVED }\nhistory_tail: []\n"
      : (() => {
          throw new Error("use writeState for custom states");
        })(),
    "utf8",
  );
  return root;
}

function writeState(root: string, state: object): void {
  writeFileSync(path.join(root, "state.yaml"), JSON.stringify(state), "utf8");
}

function approvedProject(name = "my-film"): string {
  const root = makeProject(name);
  mkdirSync(path.join(root, "output"), { recursive: true });
  writeFileSync(path.join(root, "output", "preview.mp4"), "", "utf8");
  return root;
}

const okReport = { ok: true, findings: [] };
const errorReport = {
  ok: false,
  findings: [
    {
      level: "error" as const,
      check: "duration",
      message: "duration drifts 2.4s",
      fix: "trim scene 3",
    },
    {
      level: "warn" as const,
      check: "blackFrames",
      message: "0.5s black at 3s",
    },
  ],
};

describe("runPreview — project resolution", () => {
  it("resolves an explicit project name under <cwd>/projects/ and returns the renderer's outcome", async () => {
    const root = makeProject("my-film");
    const code = await runPreview("my-film", workspace);
    expect(code).toBe(0);
    expect(renderPreviewProjectMock).toHaveBeenCalledWith(
      root,
      expect.objectContaining({ log: expect.any(Function) }),
    );
  });

  it("auto-discovers the single project when no name is given", async () => {
    const root = makeProject("only-one");
    const code = await runPreview(undefined, workspace);
    expect(code).toBe(0);
    expect(renderPreviewProjectMock).toHaveBeenCalledWith(
      root,
      expect.anything(),
    );
  });

  it("fails with 1 when the name matches nothing", async () => {
    makeProject("my-film");
    const code = await runPreview("no-such-film", workspace);
    expect(code).toBe(1);
    expect(renderPreviewProjectMock).not.toHaveBeenCalled();
    expect(printed(0)).toContain("no project matching");
  });

  it("fails with 1 when there is no project to auto-discover", async () => {
    const code = await runPreview(undefined, workspace);
    expect(code).toBe(1);
    expect(renderPreviewProjectMock).not.toHaveBeenCalled();
  });

  it("fails with 1 for an empty project argument", async () => {
    const code = await runPreview("  ", workspace);
    expect(code).toBe(1);
    expect(renderPreviewProjectMock).not.toHaveBeenCalled();
  });
});

describe("runPreview — options and outcome plumbing", () => {
  it("passes force and draft through to the renderer", async () => {
    makeProject("my-film");
    await runPreview("my-film", workspace, true, { draft: true });
    expect(renderPreviewProjectMock).toHaveBeenCalledWith(
      path.join(workspace, "projects", "my-film"),
      expect.objectContaining({ force: true, draft: true }),
    );
  });

  it("omits the keys when the flags are absent", async () => {
    makeProject("my-film");
    await runPreview("my-film", workspace, false, {});
    const call = renderPreviewProjectMock.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect("force" in call).toBe(false);
    expect("draft" in call).toBe(false);
  });

  it("prints output lines on success and returns 0", async () => {
    makeProject("my-film");
    renderPreviewProjectMock.mockResolvedValue({
      ok: true,
      lines: ["rendered scene 1"],
      warnings: ["missing bgm"],
      error: "",
    });
    const code = await runPreview("my-film", workspace);
    expect(code).toBe(0);
    expect(printed(1)).toContain("rendered scene 1");
    expect(printed(2)).toContain("missing bgm");
  });

  it("routes the renderer's lines to stderr and returns 1 on failure", async () => {
    makeProject("my-film");
    renderPreviewProjectMock.mockResolvedValue({
      ok: false,
      lines: ["compile failed"],
      warnings: [],
      error: "Remotion bundle error",
    });
    const code = await runPreview("my-film", workspace);
    expect(code).toBe(1);
    expect(printed(0)).toContain("compile failed");
    expect(printed(0)).toContain("Remotion bundle error");
  });
});

describe("runFinal — preconditions", () => {
  it("fails when no project can be resolved", async () => {
    const opts: FinalOptions = { cwd: workspace };
    expect(await runFinal(opts)).toBe(1);
    expect(loadOrCompileStoryboardMock).not.toHaveBeenCalled();
  });

  it("fails and explains when the project has no state.yaml", async () => {
    // A storyboard alone makes it a project, but without state.yaml the
    // state machine knows nothing about it.
    const root = path.join(workspace, "projects", "my-film");
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(
      path.join(root, "storyboard", "storyboard.yaml"),
      "scenes: []\n",
      "utf8",
    );
    const code = await runFinal({ cwd: workspace });
    expect(code).toBe(1);
    expect(printed(0)).toMatch(/no state.yaml/);
    expect(existsSync(path.join(root, "runs"))).toBe(false);
  });

  it("fails when the workflow is not at an APPROVED review checkpoint", async () => {
    const root = approvedProject("my-film");
    writeState(root, {
      status: "DRAFT_APPROVED",
      current_stage: "review",
      checkpoint: { id: "cp-1", status: "DRAFT_APPROVED" },
      history_tail: [],
    });
    expect(await runFinal({ cwd: workspace })).toBe(1);
    expect(printed(0)).toMatch(/requires review checkpoint APPROVED/);
    expect(renderPlanToVideoMock).not.toHaveBeenCalled();
  });
});

describe("runFinal — QA gate", () => {
  it("fails when there is no preview artifact to QA and --force is absent", async () => {
    const root = makeProject("my-film");
    expect(await runFinal({ cwd: workspace })).toBe(1);
    expect(writeQaArtifactsMock).not.toHaveBeenCalled();
    expect(existsSync(path.join(root, "runs"))).toBe(false);
  });

  it("blocks on error-level findings and records a failed run", async () => {
    const root = approvedProject("my-film");
    writeQaArtifactsMock.mockResolvedValue(errorReport);
    const code = await runFinal({ cwd: workspace });
    expect(code).toBe(1);
    expect(renderPlanToVideoMock).not.toHaveBeenCalled();
    const stderr = printed(0);
    expect(stderr).toContain("[error] duration");
    expect(stderr).toContain("fix: trim scene 3");
    expect(stderr).toMatch(/blocked by the QA gate \(1 error/);
    const runFiles = readdirSync(path.join(root, "runs"));
    expect(runFiles).toHaveLength(1);
    const run = parseYaml(
      readFileSync(path.join(root, "runs", runFiles[0] ?? ""), "utf8"),
    ) as Record<string, unknown>;
    expect(run["status"]).toBe("failed");
    expect(run["tool"]).toBe("qa-gate");
    expect(String(run["error"])).toMatch(/1 error-level finding/);
  });

  it("renders past error-level findings only with force, warning [FORCE]", async () => {
    const root = approvedProject("my-film");
    writeQaArtifactsMock.mockResolvedValue(errorReport);
    const code = await runFinal({ cwd: workspace, force: true });
    expect(code).toBe(0);
    expect(printed(2)).toMatch(/\[FORCE\] rendering final despite 1 QA error/);
    expect(renderPlanToVideoMock).toHaveBeenCalledTimes(1);
    // The failed gate is still in the run history (the blocking path
    // never wrote one, so only the success run exists here).
    const runs = readdirSync(path.join(root, "runs"));
    expect(runs).toHaveLength(1);
  });

  it("prefers the faststart preview for QA when both exist", async () => {
    const root = approvedProject("my-film");
    writeFileSync(
      path.join(root, "output", "preview-faststart.mp4"),
      "",
      "utf8",
    );
    await runFinal({ cwd: workspace });
    expect(writeQaArtifactsMock).toHaveBeenCalledWith(
      root,
      expect.anything(),
      path.join(root, "output", "preview-faststart.mp4"),
    );
  });
});

describe("runFinal — success path", () => {
  it("renders, faststarts, refreshes QA, records a run and moves the state to FINAL_APPROVED", async () => {
    const root = approvedProject("my-film");
    const code = await runFinal({ cwd: workspace });
    expect(code).toBe(0);
    expect(loadOrCompileStoryboardMock).toHaveBeenCalledWith(root);
    expect(renderPlanToVideoMock).toHaveBeenCalledWith(
      expect.anything(),
      path.join(root, "output", "final.mp4"),
    );
    expect(faststartMock).toHaveBeenCalledWith(
      path.join(root, "output", "final.mp4"),
      path.join(root, "output", "final-faststart.mp4"),
    );
    // Pre-render gate + post-render refresh: both against writeQaArtifacts.
    expect(writeQaArtifactsMock).toHaveBeenCalledTimes(2);
    expect(closeSharedBrowserMock).toHaveBeenCalled();

    const state = parseYaml(
      readFileSync(path.join(root, "state.yaml"), "utf8"),
    ) as Record<string, unknown>;
    expect(state["status"]).toBe("FINAL_APPROVED");
    expect(state["current_stage"]).toBe("final");

    const runFiles = readdirSync(path.join(root, "runs"));
    const run = parseYaml(
      readFileSync(path.join(root, "runs", runFiles[0] ?? ""), "utf8"),
    ) as Record<string, unknown>;
    expect(run["status"]).toBe("succeeded");
    expect(run["tool"]).toBe("remotion");
    expect(run["output_files"]).toEqual([
      "output/final.mp4",
      "output/final-faststart.mp4",
    ]);
    expect(printed(1)).toContain("final-faststart.mp4");
  });

  it("closes the shared browser even when the render throws", async () => {
    approvedProject("my-film");
    renderPlanToVideoMock.mockRejectedValue(new Error("chrome died"));
    // The render error propagates to the caller — but the browser is
    // closed on the way out either way.
    await expect(runFinal({ cwd: workspace })).rejects.toThrow("chrome died");
    expect(closeSharedBrowserMock).toHaveBeenCalledTimes(1);
  });

  it("survives a failing post-render QA refresh — the final stays valid", async () => {
    const root = approvedProject("my-film");
    writeQaArtifactsMock
      .mockResolvedValueOnce(okReport)
      .mockRejectedValueOnce(new Error("ffprobe missing"));
    const code = await runFinal({ cwd: workspace });
    expect(code).toBe(0);
    expect(printed(0)).toMatch(/QA refresh failed/);
  });
});

describe("runFinal — mix step", () => {
  function mixMocks(result: Record<string, unknown>): void {
    mixProjectMock.mockResolvedValue(result);
  }

  it("mixes on request and reports the mixed artifact", async () => {
    approvedProject("my-film");
    mixMocks({
      ok: true,
      lines: ["[mix] 3 cues"],
      warnings: ["loudness -15 LUFS"],
    });
    const code = await runFinal({ cwd: workspace, mix: true });
    expect(code).toBe(0);
    expect(mixProjectMock).toHaveBeenCalledTimes(1);
    expect(loadAudioConfigMock).toHaveBeenCalledWith(
      path.join(workspace, "projects", "my-film"),
    );
    expect(printed(1)).toContain("[mix] 3 cues");
    expect(printed(0)).toContain("loudness -15 LUFS");
  });

  it("returns 1 when the mix fails but leaves the bare narration mp4", async () => {
    approvedProject("my-film");
    mixMocks({
      ok: false,
      lines: ["sox failed"],
      warnings: [],
      error: "no bgm file",
    });
    const code = await runFinal({ cwd: workspace, mix: true });
    expect(code).toBe(1);
    expect(printed(0)).toMatch(/✗ no bgm file/);
    expect(printed(0)).toMatch(/still at output\/final-faststart\.mp4/);
    // The render itself still happened and the state moved.
    expect(renderPlanToVideoMock).toHaveBeenCalledTimes(1);
  });

  it("returns 1 when the mix step throws", async () => {
    approvedProject("my-film");
    loadAudioConfigMock.mockRejectedValue(new Error("mix.yaml unreadable"));
    const code = await runFinal({ cwd: workspace, mix: true });
    expect(code).toBe(1);
    expect(printed(0)).toMatch(/mix step threw.*mix\.yaml unreadable/s);
  });
});

describe("runFinal — back-compat string cwd", () => {
  it("accepts a bare cwd string", async () => {
    approvedProject("my-film");
    expect(await runFinal(workspace)).toBe(0);
    expect(renderPlanToVideoMock).toHaveBeenCalledTimes(1);
  });
});

describe("command registration", () => {
  it("preview parses [project], --cwd, --force and --draft into runPreview", async () => {
    const root = makeProject("my-film");
    const program = new Command("video");
    registerPreview(program);
    await program.parseAsync(
      ["preview", "my-film", "--cwd", workspace, "--force", "--draft"],
      { from: "user" },
    );
    expect(renderPreviewProjectMock).toHaveBeenCalledWith(
      root,
      expect.objectContaining({ force: true, draft: true }),
    );
  });

  it("preview works without the optional project argument", async () => {
    makeProject("only-one");
    const program = new Command("video");
    registerPreview(program);
    await program.parseAsync(["preview", "--cwd", workspace], {
      from: "user",
    });
    expect(renderPreviewProjectMock).toHaveBeenCalledTimes(1);
  });

  it("final parses [project], --cwd, --mix and --force into runFinal", async () => {
    approvedProject("my-film");
    mixProjectMock.mockResolvedValue({
      ok: true,
      lines: [],
      warnings: [],
      error: "",
    });
    const program = new Command("video");
    registerFinal(program);
    await program.parseAsync(
      ["final", "my-film", "--cwd", workspace, "--mix", "--force"],
      { from: "user" },
    );
    expect(mixProjectMock).toHaveBeenCalledTimes(1);
    expect(renderPlanToVideoMock).toHaveBeenCalledTimes(1);
  });
});
