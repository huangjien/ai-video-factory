import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initState, readProjectState, writeProjectState } from "@video/workflow";
import {
  countsAsWork,
  recordCliProgress,
  resolveProjectForHook,
  stageForArgv,
} from "./progress-hook.js";

describe("stageForArgv", () => {
  it("maps work verbs to fine stages", () => {
    expect(stageForArgv(["new", "demo"])).toEqual({
      stage: "scaffold",
      verb: "new",
    });
    expect(stageForArgv(["make", "demo"])).toEqual({
      stage: "make-zh",
      verb: "make",
    });
    expect(stageForArgv(["visuals", "demo"])).toEqual({
      stage: "storyboard-frames",
      verb: "visuals",
    });
    expect(stageForArgv(["approve", "storyboard", "demo"])).toEqual({
      stage: "approve-storyboard",
      verb: "approve storyboard",
    });
    expect(stageForArgv(["approve", "visuals", "demo"])).toEqual({
      stage: "approve-storyboard-frames",
      verb: "approve visuals",
    });
    expect(
      stageForArgv(["backlog", "record", "demo", "script-review"]),
    ).toEqual({ stage: "script-review", verb: "backlog record" });
  });

  it("does not charge read-only verbs or dry-runs to a stage", () => {
    expect(stageForArgv(["status", "demo"]).stage).toBeUndefined();
    expect(stageForArgv(["backlog", "list"]).stage).toBeUndefined();
    expect(countsAsWork(["status", "demo"])).toBe(false);
    expect(countsAsWork(["make", "demo", "--dry-run"])).toBe(false);
    expect(countsAsWork(["make", "demo"])).toBe(true);
  });
});

describe("resolveProjectForHook", () => {
  let root: string;
  let project: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vf-hook-"));
    project = path.join(root, "projects", "demo");
    await mkdir(project, { recursive: true });
    await writeProjectState(project, initState("demo"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it("resolves an explicit project argument and the single-project fallback", () => {
    expect(resolveProjectForHook(["make", "demo"], root, Date.now())).toBe(
      project,
    );
    expect(resolveProjectForHook(["make"], root, Date.now())).toBe(project);
    expect(
      resolveProjectForHook(["status", "demo"], project, Date.now()),
    ).toBe(project);
  });

  it("returns undefined when no project matches and several exist", async () => {
    const other = path.join(root, "projects", "other");
    await mkdir(other, { recursive: true });
    await writeProjectState(other, initState("other"));
    expect(
      resolveProjectForHook(["backlog", "list"], root, Date.now()),
    ).toBeUndefined();
  });

  it("records an invocation into state.yaml and adds elapsed time", async () => {
    await recordCliProgress(["visuals", "demo"], root, Date.now() - 1500, 0);
    const state = await readProjectState(project);
    const progress = state?.progress;
    expect(progress?.invocations).toHaveLength(1);
    expect(progress?.invocations[0]?.stage).toBe("storyboard-frames");
    expect(progress?.invocations[0]?.status).toBe("succeeded");
    expect(progress?.active_sec).toBeGreaterThan(1);
    expect(
      progress?.stages.find((s) => s.id === "storyboard-frames")?.status,
    ).toBe("done");
  });

  it("does not record dry-runs but still refreshes", async () => {
    await recordCliProgress(
      ["make", "demo", "--dry-run"],
      root,
      Date.now() - 1000,
      0,
    );
    const state = await readProjectState(project);
    expect(state?.progress?.invocations).toHaveLength(0);
    expect(state?.progress?.backfilled_from_runs).toBe(true);
  });
});
