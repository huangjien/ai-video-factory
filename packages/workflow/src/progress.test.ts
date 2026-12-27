import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  formatActiveDuration,
  refreshProjectProgress,
  readProjectState,
  initState,
  writeProjectState,
  writeRun,
} from "./index.js";
import type { RunRecord } from "./index.js";

function run(
  id: string,
  stage: string,
  status: "succeeded" | "failed",
  createdAt: string,
  durationMs: number,
): RunRecord {
  return {
    run_id: id,
    stage,
    status,
    actor: "tool",
    tool: "test",
    input_commit: "abc",
    input_files: [],
    output_files: [],
    created_at: createdAt,
    duration_ms: durationMs,
  };
}

describe("refreshProjectProgress", () => {
  let root: string;
  let project: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vf-progress-"));
    project = path.join(root, "projects", "demo");
    await mkdir(path.join(project, "runs"), { recursive: true });
    await mkdir(path.join(project, "checkpoints"), { recursive: true });
    await writeProjectState(project, initState("demo"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it("consolidates runs, checkpoints, receipts, links and sub-steps into one progress block", async () => {
    await writeRun(project, run("draft-1", "draft", "succeeded", "2026-12-25T10:00:00.000Z", 10_000));
    await writeRun(project, run("draft-2", "draft", "succeeded", "2026-12-25T10:10:00.000Z", 5_000));
    await writeRun(project, run("draft-research-1", "draft-research", "succeeded", "2026-12-25T10:00:01.000Z", 4_000));
    await writeRun(project, run("make-1", "make", "succeeded", "2026-12-25T11:00:00.000Z", 100_000));
    await writeRun(project, run("make-tts-1", "make-tts", "succeeded", "2026-12-25T11:00:01.000Z", 30_000));
    await writeRun(project, run("make-render-preview-1", "make-render-preview", "succeeded", "2026-12-25T11:01:00.000Z", 60_000));
    await writeRun(project, run("review-1", "review", "succeeded", "2026-12-25T12:00:00.000Z", 20_000));
    await writeFile(
      path.join(project, "checkpoints", "storyboard.yaml"),
      `id: storyboard-1
stage: storyboard
status: approved
created_at: 2026-12-25T10:30:00.000Z
approved_at: 2026-12-25T10:30:00.000Z
human_changes: []
notes: approved
`,
      "utf8",
    );
    await writeFile(
      path.join(project, "checkpoints", "visuals.yaml"),
      `schema: visuals-checkpoint/1
approved_at: "2026-12-25T10:40:00.000Z"
scenes: {}
`,
      "utf8",
    );
    await writeFile(
      path.join(root, "backlog.yaml"),
      `schema: backlog/1
ideas:
  - id: 2026-12-20-demo
    topic: Demo
    status: drafted
    source: manual
    created: "2026-12-20"
    project: demo
    progress:
      script-review: "2026-12-25T10:20:00.000Z"
    links:
      bili-zh: "https://example.test/BV1"
`,
      "utf8",
    );

    const state = await refreshProjectProgress(project);
    expect(state?.progress).toBeDefined();
    const progress = state?.progress;
    if (progress === undefined) throw new Error("progress missing");

    // Top-level invocations only; nested draft-*/make-* runs are sub-steps.
    expect(progress.invocations.map((i) => i.stage)).toEqual([
      "draft",
      "draft",
      "make-zh",
      "review",
    ]);
    expect(progress.backfilled_from_runs).toBe(true);
    expect(progress.active_sec).toBeCloseTo(135, 3);

    const stage = (id: string) =>
      progress.stages.find((s) => s.id === id);
    expect(stage("draft")?.status).toBe("done");
    expect(stage("draft")?.duration_sec).toBeCloseTo(15, 3);
    expect(stage("draft")?.substeps?.[0]?.id).toBe("draft-research");
    expect(stage("make-zh")?.status).toBe("done");
    expect(stage("make-zh")?.duration_sec).toBeCloseTo(100, 3);
    expect(
      stage("make-zh")?.substeps?.map((s) => s.id),
    ).toEqual(["make-tts", "make-render-preview"]);
    expect(stage("script-review")?.status).toBe("done");
    expect(stage("script-review")?.recorded_at).toBe(
      "2026-12-25T10:20:00.000Z",
    );
    expect(progress.approvals["storyboard"]?.status).toBe("approved");
    expect(progress.approvals["storyboard-frames"]?.status).toBe("approved");
    expect(stage("approve-storyboard")?.status).toBe("done");
    expect(stage("approve-storyboard-frames")?.status).toBe("done");
    expect(progress.links?.["bili-zh"]).toBe("https://example.test/BV1");
    expect(progress.current?.stage).toBe("review");
    expect(progress.span_sec).toBeGreaterThan(0);
  });

  it("appends a later invocation without re-backfilling the runs", async () => {
    await writeRun(project, run("make-1", "make", "succeeded", "2026-12-25T11:00:00.000Z", 100_000));
    await refreshProjectProgress(project);
    const next = await refreshProjectProgress(project, {
      invocation: {
        at: "2026-12-25T13:00:00.000Z",
        verb: "approve storyboard",
        stage: "approve-storyboard",
        status: "succeeded",
        duration_sec: 2.5,
      },
    });
    const progress = next?.progress;
    if (progress === undefined) throw new Error("progress missing");
    expect(progress.invocations).toHaveLength(2);
    expect(progress.invocations[1]?.verb).toBe("approve storyboard");
    expect(progress.active_sec).toBeCloseTo(102.5, 3);
    expect(progress.stages.find((s) => s.id === "make-zh")?.duration_sec).toBeCloseTo(100, 3);
  });

  it("records a first invocation on a brand-new project and formats time", async () => {
    const state = await refreshProjectProgress(project, {
      invocation: {
        at: "2026-12-25T09:00:00.000Z",
        verb: "new",
        stage: "scaffold",
        status: "succeeded",
        duration_sec: 1.25,
      },
    });
    expect(state?.progress?.invocations).toHaveLength(1);
    expect(state?.progress?.stages.find((s) => s.id === "scaffold")?.status).toBe("done");
    expect(state?.progress?.active_sec).toBeCloseTo(1.25, 3);
    expect(formatActiveDuration(0)).toBe("0s");
    expect(formatActiveDuration(59.6)).toBe("1m");
    expect(formatActiveDuration(3725)).toBe("1h 02m");
  });

  it("returns null when the project has no state.yaml", async () => {
    const empty = path.join(root, "projects", "nostate");
    await mkdir(empty, { recursive: true });
    expect(await refreshProjectProgress(empty)).toBeNull();
    expect(await readProjectState(empty)).toBeNull();
  });
});
