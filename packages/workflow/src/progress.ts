import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  listCheckpoints,
  readProjectState,
  writeProjectState,
  type ProjectState,
} from "./project.js";
import { listRuns, type RunRecord } from "./runs.js";

/**
 * Fine-grained progress + time accounting, stored inside the project's
 * `state.yaml` under `progress:` so one file answers "where is this film,
 * which gate is it at, and how much machine time went into each stage" —
 * instead of the caller having to join state.yaml, checkpoints/*.yaml,
 * runs/*.yaml, backlog.yaml and production/production-log.md by hand.
 */

export type FineStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "failed"
  | "blocked"
  | "skipped";

export interface FineSubstep {
  id: string;
  status: FineStatus;
  runs: number;
  started_at?: string | undefined;
  finished_at?: string | undefined;
  duration_sec: number;
}

export interface FineStage {
  id: string;
  status: FineStatus;
  runs: number;
  duration_sec: number;
  started_at?: string | undefined;
  finished_at?: string | undefined;
  recorded_at?: string | undefined;
  substeps?: FineSubstep[] | undefined;
}

export interface ProgressInvocation {
  at: string;
  verb: string;
  stage: string;
  status: "succeeded" | "failed";
  duration_sec: number;
}

export interface ProgressApproval {
  status: string;
  approved_at?: string | undefined;
  id?: string | undefined;
  notes?: string | undefined;
}

export interface ProjectProgress {
  schema: "progress/1";
  project: string;
  updated_at: string;
  /** Sum of measured top-level command/run durations (wall time, seconds). */
  active_sec: number;
  /** First evidence → last evidence (seconds); includes human idle time. */
  span_sec?: number | undefined;
  by_stage: Record<string, number>;
  current?: { stage: string; status: FineStatus; at?: string | undefined };
  stages: FineStage[];
  approvals: Record<string, ProgressApproval>;
  links?: Record<string, string> | undefined;
  invocations: ProgressInvocation[];
  backfilled_from_runs?: boolean | undefined;
}

export interface ProgressInvocationInput {
  /** Wall-clock start of the invocation (ISO). */
  at: string;
  verb: string;
  stage: string;
  status: "succeeded" | "failed";
  duration_sec: number;
}

/** Ordered catalogue of fine stages. Stages seen in receipts/runs that are
 *  not listed here are appended after these (e.g. extra publish lanes). */
export const FINE_STAGE_ORDER = [
  "scaffold",
  "draft",
  "script-review",
  "characters",
  "storyboard-frames",
  "approve-storyboard-frames",
  "approve-storyboard",
  "audio",
  "make-zh",
  "review",
  "approve-review",
  "final",
  "translate-en",
  "make-en",
  "vertical",
  "shorts",
  "youtube-package",
  "thumbnail",
  "publish-bili-zh",
  "publish-yt-zh",
  "publish-wechat-zh",
  "publish-douyin-zh",
] as const;

const roundSec = (sec: number): number => Math.round(sec * 1000) / 1000;

/** Run stages that are children of a top-level command — they are folded
 *  into `substeps` and never counted twice in the wall-time total. */
function parentStageOfRun(stage: string): string | undefined {
  if (stage.startsWith("draft-")) return "draft";
  if (stage.startsWith("make-")) return "make-zh";
  return undefined;
}

/** Map a historical run's free-form stage label to a fine pipeline stage. */
export function fineStageForRunStage(stage: string): string {
  const map: Record<string, string> = {
    draft: "draft",
    research: "research",
    script: "script",
    storyboard: "storyboard",
    make: "make-zh",
    review: "review",
    final: "final",
    render: "render-preview",
    "audio-mix": "audio-mix",
    "voice-cast": "voice-cast",
    bilibili: "publish-bili-zh",
    douyin: "publish-douyin-zh",
    wechat: "publish-wechat-zh",
    youtube: "youtube-package",
    thumbnail: "thumbnail",
    translate: "translate-en",
    vertical: "vertical",
    shorts: "shorts",
  };
  return map[stage] ?? stage;
}

/** Depth-first search for the backlog export(s) above the project dir. */
async function readBacklogEntry(
  projectRoot: string,
  slug: string,
): Promise<Record<string, unknown> | undefined> {
  let dir = path.resolve(projectRoot);
  for (let depth = 0; depth < 6; depth += 1) {
    for (const filename of ["backlog.yaml", "backlog-archive.yaml"]) {
      const file = path.join(dir, filename);
      const text = await readFile(file, "utf8").catch(() => null);
      if (text === null) continue;
      let parsed: unknown;
      try {
        parsed = parseYaml(text);
      } catch {
        continue;
      }
      if (parsed === null || typeof parsed !== "object" || !("ideas" in parsed)) {
        continue;
      }
      const ideas = parsed.ideas;
      if (!Array.isArray(ideas)) continue;
      for (const idea of ideas) {
        if (
          idea !== null &&
          typeof idea === "object" &&
          "project" in idea &&
          idea.project === slug
        ) {
          return idea as Record<string, unknown>;
        }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

async function readVisualsApproval(
  projectRoot: string,
): Promise<{ status: string; approved_at?: string | undefined } | undefined> {
  const file = path.join(projectRoot, "checkpoints", "visuals.yaml");
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  if (
    "approved_at" in parsed &&
    typeof parsed.approved_at === "string" &&
    parsed.approved_at !== ""
  ) {
    return { status: "approved", approved_at: parsed.approved_at };
  }
  return { status: "in_progress" };
}

function emptyStage(id: string): FineStage {
  return { id, status: "pending", runs: 0, duration_sec: 0 };
}

/** Build the consolidated progress block from the evidence on disk. */
export async function refreshProjectProgress(
  projectRoot: string,
  options: { invocation?: ProgressInvocationInput | undefined } = {},
): Promise<ProjectState | null> {
  const state = await readProjectState(projectRoot);
  if (state === null) return null;
  const slug = path.basename(projectRoot);
  const existing = state.progress;
  const invocations: ProgressInvocation[] = [...(existing?.invocations ?? [])];
  let backfilled = existing?.backfilled_from_runs === true;

  const runs = await listRuns(projectRoot).catch(() => [] as RunRecord[]);

  if (!backfilled) {
    for (const run of runs) {
      if (parentStageOfRun(run.stage) !== undefined) continue;
      if (run.stage === "make" && runs.some((r) => r.stage.startsWith("make-"))) {
        // The summary plus the steps both exist; the summary is the
        // measured wall time of the whole command.
      }
      const duration = roundSec((run.duration_ms ?? 0) / 1000);
      if (duration === 0 && run.status !== "succeeded") continue;
      invocations.push({
        at: run.created_at,
        verb: run.stage,
        stage: fineStageForRunStage(run.stage),
        status: run.status === "succeeded" ? "succeeded" : "failed",
        duration_sec: duration,
      });
    }
    backfilled = true;
  }
  if (options.invocation !== undefined) {
    invocations.push({
      at: options.invocation.at,
      verb: options.invocation.verb,
      stage: options.invocation.stage,
      status: options.invocation.status,
      duration_sec: roundSec(options.invocation.duration_sec),
    });
  }
  invocations.sort((a, b) => a.at.localeCompare(b.at));

  const stages = new Map<string, FineStage>();
  for (const id of FINE_STAGE_ORDER) stages.set(id, emptyStage(id));
  const ensureStage = (id: string): FineStage => {
    const known = stages.get(id);
    if (known !== undefined) return known;
    const created = emptyStage(id);
    stages.set(id, created);
    return created;
  };

  const spanBounds: number[] = [];
  const noteTime = (iso: string | undefined, endMs?: number): void => {
    if (iso === undefined) return;
    const start = Date.parse(iso);
    if (!Number.isNaN(start)) spanBounds.push(start);
    if (endMs !== undefined && !Number.isNaN(endMs)) spanBounds.push(endMs);
  };
  const endMsOfRun = (run: RunRecord): number => {
    const start = Date.parse(run.created_at);
    return Number.isNaN(start) ? NaN : start + (run.duration_ms ?? 0);
  };

  // 1. Measured invocations: wall time per stage + latest status.
  const latestInvocationStatus = new Map<string, "succeeded" | "failed">();
  for (const inv of invocations) {
    const stage = ensureStage(inv.stage);
    stage.duration_sec = roundSec(stage.duration_sec + inv.duration_sec);
    stage.runs += 1;
    const endMs = Date.parse(inv.at) + inv.duration_sec * 1000;
    if (stage.started_at === undefined || inv.at < stage.started_at) {
      stage.started_at = inv.at;
    }
    const finished = new Date(endMs).toISOString();
    if (stage.finished_at === undefined || finished > stage.finished_at) {
      stage.finished_at = finished;
    }
    latestInvocationStatus.set(inv.stage, inv.status);
    noteTime(inv.at, endMs);
  }
  for (const [stageId, status] of latestInvocationStatus) {
    const stage = ensureStage(stageId);
    stage.status = status === "succeeded" ? "done" : "failed";
  }

  // 2. Backlog receipts + publish links — the store's truth.
  const entry = await readBacklogEntry(projectRoot, slug);
  let links: Record<string, string> | undefined;
  if (entry !== undefined) {
    const progress = entry.progress;
    if (progress !== null && typeof progress === "object") {
      for (const [stageId, at] of Object.entries(
        progress as Record<string, unknown>,
      )) {
        if (typeof at !== "string") continue;
        const stage = ensureStage(stageId);
        stage.status = "done";
        stage.recorded_at = at;
        if (stage.finished_at === undefined || at > stage.finished_at) {
          stage.finished_at = at;
        }
        noteTime(at);
      }
    }
    const rawLinks = entry.links;
    if (rawLinks !== null && typeof rawLinks === "object") {
      links = {};
      for (const [k, v] of Object.entries(rawLinks as Record<string, unknown>)) {
        if (typeof v === "string") links[k] = v;
      }
    }
  }

  // 3. Checkpoints (human gates).
  const approvals: Record<string, ProgressApproval> = {};
  for (const cp of await listCheckpoints(projectRoot)) {
    approvals[cp.stage] = {
      status: cp.status,
      ...(cp.approved_at !== undefined ? { approved_at: cp.approved_at } : {}),
      id: cp.id,
      ...(cp.notes !== "" ? { notes: cp.notes } : {}),
    };
    if (cp.status === "approved") {
      const stageId =
        cp.stage === "storyboard"
          ? "approve-storyboard"
          : cp.stage === "review"
            ? "approve-review"
            : `approve-${cp.stage}`;
      const stage = ensureStage(stageId);
      stage.status = "done";
      const at = cp.approved_at ?? cp.created_at;
      stage.recorded_at = at;
      if (stage.finished_at === undefined || at > stage.finished_at) {
        stage.finished_at = at;
      }
      noteTime(at);
    }
  }
  const visualsApproval = await readVisualsApproval(projectRoot);
  if (visualsApproval !== undefined) {
    approvals["storyboard-frames"] = {
      status: visualsApproval.status,
      ...(visualsApproval.approved_at !== undefined
        ? { approved_at: visualsApproval.approved_at }
        : {}),
    };
    if (visualsApproval.status === "approved") {
      const stage = ensureStage("approve-storyboard-frames");
      stage.status = "done";
      stage.recorded_at = visualsApproval.approved_at;
      if (visualsApproval.approved_at !== undefined) {
        stage.finished_at = visualsApproval.approved_at;
        noteTime(visualsApproval.approved_at);
      }
    }
  }

  // 4. Run evidence for stages without a matching invocation (e.g. a run
  //    written by a command that died before the hook could record it).
  for (const run of runs) {
    if (parentStageOfRun(run.stage) !== undefined) continue;
    const stageId = fineStageForRunStage(run.stage);
    const stage = ensureStage(stageId);
    const finished = endMsOfRun(run);
    const finishedIso = Number.isNaN(finished)
      ? undefined
      : new Date(finished).toISOString();
    if (stage.started_at === undefined) stage.started_at = run.created_at;
    if (
      finishedIso !== undefined &&
      (stage.finished_at === undefined || finishedIso > stage.finished_at)
    ) {
      stage.finished_at = finishedIso;
    }
    if (stage.status !== "done" && stage.status !== "failed") {
      stage.status =
        run.status === "succeeded"
          ? "done"
          : run.status === "failed"
            ? "failed"
            : "in_progress";
    }
    noteTime(run.created_at, Number.isNaN(finished) ? undefined : finished);
    // Run wall time already counted via invocation backfill; ensure a stage
    // that has runs but no invocation still gets the evidence attached.
    if (stage.runs === 0) {
      stage.duration_sec = roundSec(
        stage.duration_sec + (run.duration_ms ?? 0) / 1000,
      );
      stage.runs = 1;
    }
  }

  // 5. Substep breakdown (make-*/draft-* runs) — never added to totals.
  const substepsByParent = new Map<string, Map<string, FineSubstep>>();
  for (const run of runs) {
    const parent = parentStageOfRun(run.stage);
    if (parent === undefined) continue;
    const parentSteps =
      substepsByParent.get(parent) ?? new Map<string, FineSubstep>();
    substepsByParent.set(parent, parentSteps);
    const existingStep = parentSteps.get(run.stage);
    const finished = endMsOfRun(run);
    const finishedIso = Number.isNaN(finished)
      ? undefined
      : new Date(finished).toISOString();
    const status: FineStatus =
      run.status === "succeeded"
        ? "done"
        : run.status === "failed"
          ? "failed"
          : "in_progress";
    if (existingStep === undefined) {
      parentSteps.set(run.stage, {
        id: run.stage,
        status,
        runs: 1,
        duration_sec: roundSec((run.duration_ms ?? 0) / 1000),
        ...(run.created_at !== undefined
          ? { started_at: run.created_at }
          : {}),
        ...(finishedIso !== undefined ? { finished_at: finishedIso } : {}),
      });
    } else {
      existingStep.runs += 1;
      existingStep.duration_sec = roundSec(
        existingStep.duration_sec + (run.duration_ms ?? 0) / 1000,
      );
      if (
        existingStep.started_at === undefined ||
        run.created_at < existingStep.started_at
      ) {
        existingStep.started_at = run.created_at;
      }
      if (
        finishedIso !== undefined &&
        (existingStep.finished_at === undefined ||
          finishedIso > existingStep.finished_at)
      ) {
        existingStep.finished_at = finishedIso;
      }
      if (existingStep.status !== "done") existingStep.status = status;
    }
  }
  for (const [parentId, substeps] of substepsByParent) {
    const parent = ensureStage(parentId);
    parent.substeps = [...substeps.values()].sort((a, b) =>
      (a.started_at ?? "").localeCompare(b.started_at ?? ""),
    );
  }

  const stageList = [...stages.values()];
  const byStage: Record<string, number> = {};
  let activeSec = 0;
  for (const stage of stageList) {
    if (stage.duration_sec > 0) byStage[stage.id] = stage.duration_sec;
    activeSec += stage.duration_sec;
  }
  const latestInvocation = invocations[invocations.length - 1];
  const spanSec =
    spanBounds.length > 0
      ? roundSec((Math.max(...spanBounds) - Math.min(...spanBounds)) / 1000)
      : undefined;

  const progress: ProjectProgress = {
    schema: "progress/1",
    project: slug,
    updated_at: new Date().toISOString(),
    active_sec: roundSec(activeSec),
    ...(spanSec !== undefined ? { span_sec: spanSec } : {}),
    by_stage: byStage,
    ...(latestInvocation !== undefined
      ? {
          current: {
            stage: latestInvocation.stage,
            status:
              latestInvocation.status === "succeeded" ? "done" : "failed",
            at: latestInvocation.at,
          },
        }
      : {}),
    stages: stageList,
    approvals,
    ...(links !== undefined ? { links } : {}),
    invocations,
    backfilled_from_runs: true,
  };

  state.progress = progress;
  state.updated_at = progress.updated_at;
  await writeProjectState(projectRoot, state);
  return state;
}

/** Format seconds for the status line (`2m 57s`, `1h 02m`). */
export function formatActiveDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0.05) return "0s";
  const total = Math.round(sec);
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s === 0 ? `${m}m` : `${m}m ${s}s`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

