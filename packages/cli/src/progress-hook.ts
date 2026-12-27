import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { refreshProjectProgress } from "@video/workflow";
import { isProjectRoot, resolveProjectDir, slugifyProjectName } from "./project-path.js";

/** Commands that only read or report — they refresh the dashboard but are
 *  not charged to a stage's work time. */
const READ_ONLY_VERBS: Record<string, true> = {
  status: true,
  validate: true,
  db: true,
  corpus: true,
  prices: true,
  analytics: true,
  credits: true,
  prompts: true,
};

/** Verbs that operate on a project (used only for the single-project
 *  fallback inside `projects/`). */
const PROJECT_SCOPED_VERBS: Record<string, true> = {
  draft: true,
  research: true,
  script: true,
  story: true,
  make: true,
  "make-footage": true,
  review: true,
  character: true,
  visuals: true,
  audio: true,
  "audio-asset": true,
  "voice-cast": true,
  preview: true,
  qa: true,
  final: true,
  approve: true,
  reject: true,
  rollback: true,
  resume: true,
  reset: true,
  translate: true,
  vertical: true,
  shorts: true,
  publish: true,
  youtube: true,
  thumbnail: true,
  mix: true,
};

const VERB_STAGE: Record<string, string> = {
  new: "scaffold",
  draft: "draft",
  research: "research",
  script: "script",
  story: "story",
  "storyboard-migrate": "storyboard",
  review: "review",
  character: "characters",
  visuals: "storyboard-frames",
  audio: "audio",
  "audio-asset": "audio-assets",
  "voice-cast": "voice-cast",
  make: "make-zh",
  "make-footage": "make-zh",
  preview: "render-preview",
  qa: "qa",
  final: "final",
  translate: "translate-en",
  vertical: "vertical",
  shorts: "shorts",
  publish: "publish",
  youtube: "youtube-package",
  thumbnail: "thumbnail",
  reject: "review",
  rollback: "rollback",
  reset: "reset",
};

const APPROVE_STAGES: Record<string, string> = {
  storyboard: "approve-storyboard",
  review: "approve-review",
  visuals: "approve-storyboard-frames",
};

export interface HookStage {
  /** Fine stage to attribute the invocation to; undefined = do not count. */
  stage?: string | undefined;
  verb: string;
}

/** Map a CLI argv to a fine stage label and a short verb label. Pure. */
export function stageForArgv(argv: string[]): HookStage {
  const verb = argv[0] ?? "";
  const sub = argv.find((arg, i) => i > 0 && !arg.startsWith("-"));
  const shortVerb =
    verb === "approve" ||
    verb === "backlog" ||
    verb === "character"
      ? sub !== undefined
        ? `${verb} ${sub}`
        : verb
      : verb;
  if (verb === "" || verb === "--help" || verb === "-h" || verb === "--version") {
    return { verb: shortVerb };
  }
  if (verb === "backlog") {
    if (sub === "record") {
      // `video backlog record <project> <stage> [--kind novel]`
      const stage = argv[3];
      if (stage !== undefined && !stage.startsWith("-")) {
        return { stage, verb: shortVerb };
      }
    }
    return { verb: shortVerb };
  }
  if (verb === "approve") {
    if (sub !== undefined) {
      const mapped = APPROVE_STAGES[sub] ?? `approve-${sub}`;
      return { stage: mapped, verb: shortVerb };
    }
    return { stage: "approve", verb: shortVerb };
  }
  if (verb === "backlog" || verb in READ_ONLY_VERBS) {
    return { verb: shortVerb };
  }
  const stage = VERB_STAGE[verb];
  if (stage === undefined) return { verb: shortVerb };
  return { stage, verb: shortVerb };
}

/** Does argv ask for `--dry-run` (no state change, no work performed)? */
export function isDryRunArgv(argv: string[]): boolean {
  return argv.includes("--dry-run");
}

/** Is the invocation a work command worth adding to the time ledger? */
export function countsAsWork(argv: string[]): boolean {
  const mapped = stageForArgv(argv);
  if (mapped.stage === undefined) return false;
  if (isDryRunArgv(argv)) return false;
  return !((argv[0] ?? "") in READ_ONLY_VERBS);
}

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  return argv[index + 1];
}

function newestMtimeMs(projectRoot: string): number {
  let newest = 0;
  const candidates = [
    "state.yaml",
    "article.md",
    "storyboard/storyboard.yaml",
    "output/final-mixed.mp4",
    "runs",
    "assets/images",
  ];
  for (const rel of candidates) {
    const target = path.join(projectRoot, rel);
    try {
      newest = Math.max(newest, statSync(target).mtimeMs);
    } catch {
      /* missing candidate — ignore */
    }
  }
  return newest;
}

function projectsUnder(base: string): string[] {
  const dir = path.join(base, "projects");
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => path.join(dir, name))
      .filter((candidate) => isProjectRoot(candidate));
  } catch {
    return [];
  }
}

/** Find the project an invocation touched. Pure-ish sync resolution. */
export function resolveProjectForHook(
  argv: string[],
  cwd: string,
  startedMs: number,
): string | undefined {
  const verb = argv[0] ?? "";
  const flagCwd = optionValue(argv, "--cwd");
  const base = flagCwd !== undefined ? path.resolve(cwd, flagCwd) : path.resolve(cwd);

  if (isProjectRoot(base)) return base;

  // 1. Any positional argument naming a project (slug/path/topic/prefix).
  for (const token of argv.slice(1)) {
    if (token.startsWith("-")) continue;
    const resolved = resolveProjectDir(token, base);
    if (resolved.ok) return resolved.root;
    const slug = slugifyProjectName(token);
    const bySlug = path.join(base, "projects", slug);
    if (existsSync(bySlug) && isProjectRoot(bySlug)) return bySlug;
    const byOriginal = path.join(base, "projects", token);
    if (existsSync(byOriginal) && isProjectRoot(byOriginal)) return byOriginal;
  }

  // 2. The current directory is a project (approve/final/status called inside it).
  if (isProjectRoot(path.resolve(cwd))) return path.resolve(cwd);

  // 3. A project whose artifacts changed during this invocation (`new`, `draft`,
  //    or commands that auto-discover the only project).
  const candidates = projectsUnder(base);
  const touched = candidates.filter(
    (candidate) => newestMtimeMs(candidate) >= startedMs - 2000,
  );
  if (touched.length === 1) return touched[0];

  // 4. Exactly one project under `projects/` and the verb is project-scoped.
  if (verb in PROJECT_SCOPED_VERBS && candidates.length === 1) {
    return candidates[0];
  }
  return undefined;
}

/** Record one finished CLI invocation into the project's state.yaml progress.
 *  Best-effort: the hook must never turn a successful command into a failure. */
export async function recordCliProgress(
  argv: string[],
  cwd: string,
  startedMs: number,
  exitCode: number,
): Promise<void> {
  try {
    const root = resolveProjectForHook(argv, cwd, startedMs);
    if (root === undefined) return;
    const mapped = stageForArgv(argv);
    const invocation =
      countsAsWork(argv) && mapped.stage !== undefined
        ? {
            at: new Date(startedMs).toISOString(),
            verb: mapped.verb,
            stage: mapped.stage,
            status: (exitCode === 0 ? "succeeded" : "failed") as
              | "succeeded"
              | "failed",
            duration_sec: Math.max(0, (Date.now() - startedMs) / 1000),
          }
        : undefined;
    await refreshProjectProgress(root, {
      ...(invocation !== undefined ? { invocation } : {}),
    });
  } catch {
    /* progress recording is best-effort; never hide the command's own error */
  }
}
