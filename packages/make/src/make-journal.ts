import { existsSync } from "node:fs";
import path from "node:path";
import {
  formatRunId,
  listRuns,
  safeGitHead,
  writeRun,
  type RunRecord,
} from "@video/workflow";

/**
 * The step journal — a durable trace of what `video make` did.
 *
 * The MakeReport lives in memory: a killed process left no record of
 * where it died, so an interrupted render was indistinguishable from a
 * render that never started. Every step now writes a run record under
 * <projectRoot>/runs/ — "in_progress" BEFORE it runs, rewritten with the
 * outcome afterwards (the same run id means the same file). A process
 * killed mid-step leaves the "in_progress" record behind: that IS the
 * interruption trace, and it is what `--resume` reads.
 */

export interface JournalStep {
  runId: string;
  stage: string;
  /** When the step started — kept across the rewrite so the record's
   *  order still reflects the pipeline order. */
  createdAt: string;
}

export interface StepOutcome {
  status: "succeeded" | "failed";
  durationMs: number;
  error?: string | undefined;
  outputs?: string[] | undefined;
}

export interface StepJournal {
  /** Write the in_progress record for a step. */
  begin(step: string): Promise<JournalStep>;
  /** Rewrite that record with the step's outcome. */
  complete(entry: JournalStep, outcome: StepOutcome): Promise<void>;
}

/** The stage label a step's records carry — `make-<step>`. */
export function stageForStep(step: string): string {
  return `make-${step}`;
}

/** Only the outputs that are real files on disk — the descriptive lines
 *  a step prints are not resumable evidence, the files are. */
function fileOutputs(
  projectRoot: string,
  outputs: string[] | undefined,
): string[] {
  if (outputs === undefined) return [];
  const files: string[] = [];
  for (const output of outputs) {
    const candidate = path.isAbsolute(output)
      ? output
      : path.join(projectRoot, output);
    if (existsSync(candidate)) files.push(output);
  }
  return files;
}

export function createStepJournal(projectRoot: string): StepJournal {
  const gitHead = safeGitHead(projectRoot);
  return {
    async begin(step: string): Promise<JournalStep> {
      const stage = stageForStep(step);
      const runId = formatRunId(stage);
      const createdAt = new Date().toISOString();
      await writeRun(projectRoot, {
        run_id: runId,
        stage,
        status: "in_progress",
        actor: "tool",
        tool: "make",
        input_commit: gitHead,
        input_files: [],
        output_files: [],
        created_at: createdAt,
      });
      return { runId, stage, createdAt };
    },
    async complete(entry: JournalStep, outcome: StepOutcome): Promise<void> {
      await writeRun(projectRoot, {
        run_id: entry.runId,
        stage: entry.stage,
        status: outcome.status,
        actor: "tool",
        tool: "make",
        input_commit: gitHead,
        input_files: [],
        output_files: fileOutputs(projectRoot, outcome.outputs),
        created_at: entry.createdAt,
        duration_ms: outcome.durationMs,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      });
    },
  };
}

/** The whole-run summary — one record per `video make` invocation. */
export async function writeMakeSummary(
  projectRoot: string,
  outcome: {
    status: "succeeded" | "failed";
    durationMs: number;
    error?: string;
  },
): Promise<void> {
  await writeRun(projectRoot, {
    run_id: formatRunId("make"),
    stage: "make",
    status: outcome.status,
    actor: "tool",
    tool: "make",
    input_commit: safeGitHead(projectRoot),
    input_files: [],
    output_files: [],
    created_at: new Date().toISOString(),
    duration_ms: outcome.durationMs,
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
  });
}

export interface JournalView {
  /** The newest record per step stage (`make-<step>`). */
  steps: Map<string, RunRecord>;
  /** The step the last run died in — its newest failed or in_progress
   *  record. */
  stoppedAt?: RunRecord | undefined;
}

/** Read the journal: what ran, what finished, where it stopped. */
export async function readJournal(projectRoot: string): Promise<JournalView> {
  const records = await listRuns(projectRoot);
  const steps = new Map<string, RunRecord>();
  for (const record of records) {
    if (!record.stage.startsWith("make-")) continue;
    const known = steps.get(record.stage);
    if (known === undefined || record.created_at >= known.created_at) {
      steps.set(record.stage, record);
    }
  }
  const stopped = records
    .filter(
      (record) =>
        record.stage.startsWith("make-") &&
        (record.status === "failed" || record.status === "in_progress"),
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return { steps, stoppedAt: stopped };
}

/** True when the journal proves a step is done: its newest record says
 *  succeeded AND the files it produced are still on disk. */
export function stepAlreadyDone(
  projectRoot: string,
  view: JournalView,
  step: string,
): boolean {
  const record = view.steps.get(stageForStep(step));
  if (record === undefined) return false;
  if (record.status !== "succeeded") return false;
  if (record.output_files.length === 0) return false;
  return record.output_files.every((file) =>
    existsSync(path.isAbsolute(file) ? file : path.join(projectRoot, file)),
  );
}

/** How far the last make got, per the per-step journal.
 *
 *  A make that crashed after the images were generated left no receipt:
 *  the store only stamps `make-zh` when the WHOLE make succeeds. The
 *  journal is the evidence — one record per step, rewritten with the
 *  step's outcome. */
export interface MakeProgress {
  /** Steps the last run completed, in pipeline order. */
  completed: string[];
  /** Every step the last run touched, with its outcome and time — the
   *  raw material for the store's partial receipt. */
  steps: { name: string; status: string; at: string }[];
  /** The step the last run stopped in — the first that failed or never
   *  finished. */
  stoppedAt?: string | undefined;
  /** When the last run started. */
  at?: string | undefined;
  /** The run finished — every step it attempted succeeded. */
  finished: boolean;
}

/** Read the journal of a project and say how far the last make got. */
export async function makeProgress(
  projectRoot: string,
): Promise<MakeProgress | undefined> {
  const records = await listRuns(projectRoot).catch(() => [] as RunRecord[]);
  const steps = records.filter((record) => record.stage.startsWith("make-"));
  if (steps.length === 0) return undefined;
  // Newest record per step: a re-run rewrites the same step.
  const newest = new Map<string, RunRecord>();
  for (const record of steps) {
    const known = newest.get(record.stage);
    if (known === undefined || record.created_at >= known.created_at) {
      newest.set(record.stage, record);
    }
  }
  const ordered = [...newest.values()].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
  const completed = ordered
    .filter((record) => record.status === "succeeded")
    .map((record) => record.stage.slice("make-".length));
  const stopped = ordered.find((record) => record.status !== "succeeded");
  return {
    completed,
    steps: ordered.map((record) => ({
      name: record.stage.slice("make-".length),
      status: record.status,
      at: record.created_at,
    })),
    stoppedAt: stopped?.stage.slice("make-".length),
    at: ordered[0]?.created_at,
    finished: stopped === undefined,
  };
}
