import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { findRepoRoot } from "./repo-root.js";
import {
  assertTransition,
  initBacklogStore,
  isStaleDrafting,
  loadBacklogStore,
  nextBacklogId,
  NOVEL_GATES,
  saveBacklogStore,
  type BacklogEntry,
  type BacklogStore,
  type BacklogStatus,
} from "./backlog-store.js";
import { nearDuplicateOf, scanOverlap } from "./backlog-overlap.js";
import { sortForList } from "./backlog-score.js";
import { addHarvestCommand } from "./backlog-harvest.js";
import { addStatsCommand } from "./backlog-stats.js";
import { addScheduleCommand } from "./backlog-schedule.js";
import { addJudgeCommand } from "./backlog-judge-panel.js";
import { regenerateBacklogPage, writeBacklogHtml } from "./backlog-html.js";
import { addAutoCommand } from "./backlog-auto.js";
import { addStatusCommand } from "./backlog-status.js";
import { registerBacklogSync } from "./backlog-cloud.js";

/**
 * `video backlog` — the idea store (design:
 * docs/plans/2026-11-18-backlog-feature-design.md).
 *
 *   video backlog add "<topic>"     store an idea (overlap preflight)
 *   video backlog list              what could be made next
 *   video backlog approve/drop/reset
 *   video draft --from-backlog <id> pick an idea → draft (see backlog-draft.ts)
 *   video backlog harvest / stats / score / schedule (sibling files)
 */

export interface BacklogAddOptions {
  topic: string;
  note?: string;
  anchors?: string[];
  contentFile?: string;
  lang?: "zh-CN" | "en-US";
  /** Draft target in seconds; stored on the entry. */
  duration?: number;
  /** Adaptation kind — "novel" marks a fiction adaptation for the two
   *  approval gates (script-review, characters). */
  kind?: string;
  force?: boolean;
  cwd?: string;
}

/** Local yyyy-mm-dd — ids are day-scoped, not UTC-scoped. */
export function backlogToday(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function entryLine(e: BacklogEntry): string {
  const bits = [`${e.status}`, e.source];
  if (e.project !== undefined) bits.push(`→ ${e.project}`);
  if (e.drop_reason !== undefined) bits.push(`(dropped: ${e.drop_reason})`);
  // What each lane actually published — the title the audience saw.
  for (const [lane, receipt] of Object.entries(e.publish ?? {})) {
    bits.push(`published ${lane}《${receipt.title}》`);
  }
  return `${e.id}  ${e.topic}  [${bits.join(", ")}]`;
}

function findEntryOrReport(
  store: BacklogStore,
  id: string,
): BacklogEntry | null {
  const entry = store.ideas.find((e) => e.id === id);
  if (entry !== undefined) return entry;
  const available = store.ideas.map((e) => e.id).join(", ") || "(none)";
  console.error(`✗ no backlog entry "${id}" — ids: ${available}`);
  return null;
}

/** Shared read-modify-write: load, locate, transition, mutate, save. */
function mutateEntry(
  repoRoot: string,
  id: string,
  mutate: (entry: BacklogEntry) => void,
): number {
  let store: BacklogStore;
  try {
    store = initBacklogStore(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  const entry = findEntryOrReport(store, id);
  if (entry === null) return 1;
  try {
    mutate(entry);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  saveBacklogStore(repoRoot, store);
  // The page mirrors the pool — keep it in step with the store.
  regenerateBacklogPage(repoRoot);
  console.log(`✓ ${entry.id} — ${entryLine(entry)}`);
  return 0;
}

export async function runBacklogAdd(opts: BacklogAddOptions): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  if (
    opts.duration !== undefined &&
    (!Number.isInteger(opts.duration) || opts.duration <= 0)
  ) {
    console.error("--duration must be a whole number of seconds");
    return 1;
  }
  if (opts.kind !== undefined && opts.kind !== "novel") {
    console.error(
      `✗ --kind: unknown kind "${opts.kind}" — only "novel" is defined`,
    );
    return 1;
  }
  let content: string | undefined;
  if (opts.contentFile !== undefined) {
    const p = path.resolve(opts.contentFile);
    if (!existsSync(p)) {
      console.error(`--content-file not found: ${p}`);
      return 1;
    }
    content = readFileSync(p, "utf8");
    if (content.trim() === "") {
      console.error(`--content-file is empty: ${p}`);
      return 1;
    }
  }

  // Overlap preflight: soft gate, --force overrules (design §CLI).
  const hits = scanOverlap(repoRoot, {
    topic: opts.topic,
    ...(opts.note !== undefined ? { note: opts.note } : {}),
    ...(opts.anchors !== undefined ? { anchors: opts.anchors } : {}),
    ...(content !== undefined ? { content } : {}),
  });
  if (hits.length > 0 && opts.force !== true) {
    console.error(
      `✗ overlap with the existing catalog — re-run with --force to add anyway:`,
    );
    for (const hit of hits) {
      console.error(
        `  ${hit.project}: matched ${hit.keywords
          .slice(0, 5)
          .map((k) => `"${k}"`)
          .join(", ")}`,
      );
    }
    return 1;
  }
  if (hits.length > 0) {
    console.log(
      `  ! ${hits.length} overlap warning(s) overridden by --force (first: ${hits[0]?.project})`,
    );
  }

  // Backlog-internal near-duplicate: a reworded twin of an idea already
  // queued or produced. Soft gate like catalog overlap — a human may have
  // a genuinely different angle in mind, --force keeps it.
  const store = initBacklogStore(repoRoot);
  const twinTopic = nearDuplicateOf(
    opts.topic,
    store.ideas.map((e) => e.topic),
  );
  if (twinTopic !== null && opts.force !== true) {
    console.error(
      `✗ near-duplicate of existing backlog entry "${twinTopic}" — re-run with --force to add anyway (or extend that entry's content instead)`,
    );
    return 1;
  }
  if (twinTopic !== null) {
    console.log(
      `  ! near-duplicate warning overridden by --force (twin of "${twinTopic}")`,
    );
  }

  const entry: BacklogEntry = {
    id: nextBacklogId(opts.topic, store.ideas, backlogToday()),
    topic: opts.topic.trim(),
    status: "idea",
    source: "manual",
    created: backlogToday(),
    ...(opts.note !== undefined ? { note: opts.note } : {}),
    ...(opts.anchors !== undefined && opts.anchors.length > 0
      ? { anchors: opts.anchors }
      : {}),
    ...(content !== undefined ? { content } : {}),
    ...(opts.lang !== undefined ? { lang: opts.lang } : {}),
    ...(opts.duration !== undefined ? { duration: opts.duration } : {}),
    ...(opts.kind !== undefined ? { kind: "novel" as const } : {}),
  };
  store.ideas.push(entry);
  saveBacklogStore(repoRoot, store);
  regenerateBacklogPage(repoRoot);
  console.log(`✓ added ${entry.id}`);
  console.log(`  ${entryLine(entry)}`);
  return 0;
}

export interface BacklogListOptions {
  status?: BacklogStatus;
  json?: boolean;
  all?: boolean;
  cwd?: string;
}

export async function runBacklogList(
  opts: BacklogListOptions,
): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  const store = loadBacklogStore(repoRoot);
  const visible = store.ideas.filter((e) => {
    if (opts.all === true) return true;
    if (opts.status !== undefined) return e.status === opts.status;
    return e.status !== "dropped";
  });
  // Score desc (BL-05, deterministic only); ties break on recency.
  const sorted = sortForList(visible);
  if (opts.json === true) {
    console.log(JSON.stringify({ schema: store.schema, ideas: sorted }));
    return 0;
  }
  for (const e of sorted) {
    if (isStaleDrafting(e)) {
      console.log(
        `  ! ${e.id} stuck in drafting since ${e.drafting_at} — reset it with \`video backlog reset ${e.id}\``,
      );
    }
  }
  if (sorted.length === 0) {
    console.log(
      store.ideas.length === 0
        ? 'backlog is empty — add ideas with `video backlog add "<topic>"`'
        : "no entries in this view — `--all` shows dropped ones too",
    );
    return 0;
  }
  for (const e of sorted) console.log(entryLine(e));
  return 0;
}

export async function runBacklogApprove(opts: {
  id: string;
  cwd?: string;
}): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  return mutateEntry(repoRoot, opts.id, (entry) => {
    assertTransition(entry, "idea");
    entry.status = "idea";
  });
}

export async function runBacklogDrop(opts: {
  id: string;
  reason?: string;
  cwd?: string;
}): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  return mutateEntry(repoRoot, opts.id, (entry) => {
    assertTransition(entry, "dropped");
    entry.status = "dropped";
    if (opts.reason !== undefined) entry.drop_reason = opts.reason;
  });
}

export async function runBacklogReset(opts: {
  id: string;
  cwd?: string;
}): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  return mutateEntry(repoRoot, opts.id, (entry) => {
    assertTransition(entry, "idea", true);
    entry.status = "idea";
    delete entry.drafting_at;
  });
}

export interface BacklogRecordOptions {
  /** Entry id or project slug — the gates stamp both pre-draft entries
   *  (id, no project yet) and drafted ones (project slug). */
  target: string;
  /** Stage receipts to stamp (novel gates: script-review, characters). */
  stages: string[];
  /** Adaptation kind — "novel" marks the entry for the two-gate flow. */
  kind?: string;
  /** Project slug to link the entry to. The directory must exist — a
   *  typed slug that names nothing would make the board lie. */
  project?: string;
  /** Status to set. Only "drafted" — the reconciliation path for a film
   *  produced outside the backlog. */
  status?: string;
  /** Append an open defect (`--defect "scene_60 残留纹理"`). */
  defect?: string;
  /** Resolve an open defect by its 1-based position in `backlog status`. */
  defectResolve?: number;
  /** Scheduling hold: the pick paths and the judge skip the entry before
   *  this date (`--deferred-until 2027-01-21`). Any Date.parse-able value;
   *  a past date clears an existing hold. */
  deferredUntil?: string;
  cwd?: string;
}

/** `video backlog record` — stamp novel-gate receipts and the adaptation
 *  kind on an entry. The agent-side approvals (原文对照表, 人物定妆 HTML)
 *  live outside the CLI, so this verb is how their outcome reaches the
 *  store: the receipts decide what `backlog status` shows as pending and
 *  whether `video make` may run (2026-12-07 operator mandate). */
export async function runBacklogRecord(
  opts: BacklogRecordOptions,
): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  if (opts.kind !== undefined && opts.kind !== "novel") {
    console.error(
      `✗ --kind: unknown kind "${opts.kind}" — only "novel" is defined`,
    );
    return 1;
  }
  if (opts.status !== undefined && opts.status !== "drafted") {
    console.error(
      `✗ --status: only "drafted" can be set here — the other transitions belong to the pipeline`,
    );
    return 1;
  }
  if (opts.defectResolve !== undefined) {
    const index = Number(opts.defectResolve);
    if (!Number.isInteger(index) || index < 1) {
      console.error(
        `✗ --defect-resolve: 序号从 1 开始（收到 ${opts.defectResolve}）`,
      );
      return 1;
    }
  }
  if (
    opts.deferredUntil !== undefined &&
    !Number.isFinite(Date.parse(opts.deferredUntil))
  ) {
    console.error(
      `✗ --deferred-until: "${opts.deferredUntil}" 不是可解析日期 — 例：2027-01-21`,
    );
    return 1;
  }
  let store: BacklogStore;
  try {
    store = initBacklogStore(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }
  const entry =
    store.ideas.find((e) => e.id === opts.target) ??
    store.ideas.find((e) => e.project === opts.target);
  if (entry === undefined) {
    const available = store.ideas
      .map((e) => `${e.id}${e.project ? ` (${e.project})` : ""}`)
      .join(", ");
    console.error(
      `✗ no backlog entry matches "${opts.target}" by id or project — entries: ${available || "(none)"}`,
    );
    return 1;
  }
  let changed = false;
  // --project: the backlink. The directory must exist — a slug that
  // names nothing would make the board point at a film that isn't there.
  if (opts.project !== undefined) {
    const dir = path.join(repoRoot, "projects", opts.project);
    if (!existsSync(dir)) {
      console.error(
        `✗ --project: projects/${opts.project} does not exist — link the slug of a real project`,
      );
      return 1;
    }
    if (entry.project !== opts.project) {
      entry.project = opts.project;
      changed = true;
    }
  }
  // --status drafted: reconcile a film produced outside the backlog
  // (an ad-hoc session that never went through --from-backlog). Only an
  // OPEN entry may be reconciled, and only once it points at a project.
  if (opts.status !== undefined) {
    if (entry.status !== "idea" && entry.status !== "proposed") {
      console.error(
        `✗ --status: ${entry.id} is ${entry.status} — only an open entry (idea/proposed) can be reconciled`,
      );
      return 1;
    }
    if (entry.project === undefined) {
      console.error(
        `✗ --status: ${entry.id} has no project — pass --project <slug> so the record points at the film`,
      );
      return 1;
    }
    entry.status = "drafted";
    entry.drafted_at = new Date().toISOString();
    changed = true;
  }
  if (opts.defect !== undefined) {
    entry.defects ??= [];
    entry.defects.push(opts.defect);
    changed = true;
  }
  if (opts.defectResolve !== undefined) {
    const index = Number(opts.defectResolve) - 1;
    if (!entry.defects?.length || index >= entry.defects.length) {
      console.error(
        `✗ --defect-resolve: ${entry.id} 没有第 ${opts.defectResolve} 条缺陷 — 见 backlog status 的 defects 行`,
      );
      return 1;
    }
    const [resolved] = entry.defects.splice(index, 1);
    if (entry.defects.length === 0) delete entry.defects;
    console.log(`  已解决缺陷: ${resolved}`);
    changed = true;
  }
  if (opts.kind !== undefined && entry.kind !== opts.kind) {
    entry.kind = opts.kind;
    changed = true;
  }
  if (opts.deferredUntil !== undefined) {
    if (entry.status !== "idea" && entry.status !== "proposed") {
      console.error(
        `✗ --deferred-until: ${entry.id} is ${entry.status} — only an open entry can be held`,
      );
      return 1;
    }
    if (entry.deferred_until !== opts.deferredUntil) {
      entry.deferred_until = opts.deferredUntil;
      changed = true;
    }
  }
  // Novel gate receipts are only meaningful on a novel adaptation — a
  // stray `characters` stamp on an essay would flip its status view.
  const gateStamps = opts.stages.filter((stage) =>
    (NOVEL_GATES as readonly string[]).includes(stage),
  );
  if (gateStamps.length > 0 && entry.kind !== "novel") {
    console.error(
      `✗ ${entry.id}: ${gateStamps.join(", ")} 是小说审批闸门 — 先标 kind：video backlog record ${opts.target} --kind novel`,
    );
    return 1;
  }
  entry.progress ??= {};
  const now = new Date().toISOString();
  for (const stage of opts.stages) {
    if (typeof entry.progress[stage] === "string") continue; // first stamp wins
    entry.progress[stage] = now;
    changed = true;
  }
  if (!changed) {
    console.log(
      `  nothing to record — ${entry.id} already carries these receipts`,
    );
    return 0;
  }
  saveBacklogStore(repoRoot, store);
  regenerateBacklogPage(repoRoot);
  console.log(`✓ ${entry.id}${entry.project ? ` → ${entry.project}` : ""}`);
  if (opts.kind !== undefined) console.log(`  kind: ${entry.kind}`);
  if (opts.project !== undefined) console.log(`  project: ${entry.project}`);
  if (opts.status !== undefined) console.log(`  status: ${entry.status}`);
  for (const stage of opts.stages) {
    if (typeof entry.progress[stage] === "string") {
      console.log(`  ${stage}: ${entry.progress[stage]}`);
    }
  }
  return 0;
}

export function registerBacklog(program: Command): void {
  const backlog = program
    .command("backlog")
    .description(
      "idea backlog — store topic ideas, harvest candidates, pick one to draft (docs/plans/2026-11-18-backlog-feature-design.md)",
    );

  backlog
    .command("add")
    .argument("<topic>", 'the video topic, e.g. "为什么停火线能冻结几十年"')
    .option("--note <text>", "one-line mechanism summary")
    .option(
      "--anchor <kw>",
      "research anchor — people, places, systems (repeatable)",
      (kw: string, prev: string[] | undefined) => [...(prev ?? []), kw],
    )
    .option(
      "--content-file <path>",
      "path to a long-form note/brainstorm stored as the entry's content",
    )
    .option("--lang <lang>", "preferred narration language: zh-CN|en-US")
    .option(
      "--duration <seconds>",
      "draft target in seconds, stored on the entry (default: the drafter's 360)",
    )
    .option(
      "--kind <kind>",
      'adaptation kind — "novel" marks a fiction adaptation for the two approval gates (script-review, characters)',
    )
    .option(
      "--force",
      "add despite overlap warnings from the existing-catalog scan",
    )
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .action(async (topic: string, opts) => {
      process.exitCode = await runBacklogAdd({
        topic,
        ...(opts.note !== undefined ? { note: opts.note } : {}),
        ...(opts.anchor !== undefined ? { anchors: opts.anchor } : {}),
        ...(opts.contentFile !== undefined
          ? { contentFile: opts.contentFile }
          : {}),
        ...(opts.lang !== undefined ? { lang: opts.lang } : {}),
        ...(opts.duration !== undefined
          ? { duration: Number(opts.duration) }
          : {}),
        ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
        ...(opts.force === true ? { force: true } : {}),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      });
    });

  backlog
    .command("list")
    .option(
      "--status <status>",
      "filter: proposed|idea|drafting|drafted|dropped",
    )
    .option("--json", "machine-readable output")
    .option("--all", "include dropped entries")
    .option("--cwd <dir>")
    .action(async (opts) => {
      process.exitCode = await runBacklogList({
        ...(opts.status !== undefined
          ? { status: opts.status as BacklogStatus }
          : {}),
        ...(opts.json === true ? { json: true } : {}),
        ...(opts.all === true ? { all: true } : {}),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      });
    });

  backlog
    .command("html")
    .description(
      "render backlog.html — the open ideas in the judge's order, finished and dropped ones left out",
    )
    .option("--cwd <dir>")
    .option("--no-open", "do not open the page in a browser")
    .action(async (opts: { cwd?: string; open?: boolean }) => {
      const root = findRepoRoot(opts.cwd ?? process.cwd());
      const written = writeBacklogHtml(root);
      console.log(
        `✓ ${path.relative(root, written.path)} — ${written.ideas} 条待选，${written.scored} 条已评审`,
      );
      if (opts.open !== false && process.platform === "darwin")
        execFile("open", [written.path], () => {});
    });

  const withId = (name: string, description: string) =>
    backlog
      .command(name)
      .argument("<id>", "backlog entry id")
      .description(description)
      .option("--cwd <dir>");

  withId("approve", "proposed → idea (accept a harvested suggestion)").action(
    async (id: string, opts) => {
      process.exitCode = await runBacklogApprove({
        id,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      });
    },
  );

  withId("drop", "give up on an idea")
    .option("--reason <text>", "why it is dropped (recorded on the entry)")
    .action(async (id: string, opts) => {
      process.exitCode = await runBacklogDrop({
        id,
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      });
    });

  withId(
    "reset",
    "stuck drafting → idea (crash recovery for --from-backlog)",
  ).action(async (id: string, opts) => {
    process.exitCode = await runBacklogReset({
      id,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    });
  });

  backlog
    .command("record")
    .description(
      "stamp stage receipts / the adaptation kind on an entry — novel gates: `record <project> script-review characters` after each human approval; `--kind novel` marks a fiction adaptation",
    )
    .argument("<target>", "backlog entry id or project slug")
    .argument(
      "[stages...]",
      "stage receipts to stamp, e.g. script-review characters",
    )
    .option("--kind <kind>", 'adaptation kind — only "novel" is defined')
    .option(
      "--defect <text>",
      "append an open defect (rendered on backlog status)",
    )
    .option("--defect-resolve <n>", "resolve the n-th open defect (1-based)")
    .option(
      "--project <slug>",
      "link the entry to a produced project (projects/<slug> must exist)",
    )
    .option(
      "--status <status>",
      'set the status — only "drafted" (reconcile a film produced outside the backlog)',
    )
    .option(
      "--deferred-until <date>",
      "scheduling hold: the pick and the judge skip the entry before this date",
    )
    .option("--cwd <dir>")
    .action(async (target: string, stages: string[], opts) => {
      process.exitCode = await runBacklogRecord({
        target,
        stages,
        ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
        ...(opts.defect !== undefined ? { defect: opts.defect } : {}),
        ...(opts.defectResolve !== undefined
          ? { defectResolve: Number(opts.defectResolve) }
          : {}),
        ...(opts.project !== undefined ? { project: opts.project } : {}),
        ...(opts.status !== undefined ? { status: opts.status } : {}),
        ...(opts.deferredUntil !== undefined
          ? { deferredUntil: opts.deferredUntil }
          : {}),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      });
    });

  // Sibling modules own their flags and runners; the parent only mounts
  // them under `video backlog` so the verb stays one --help block.
  addHarvestCommand(backlog);
  addStatsCommand(backlog);
  addScheduleCommand(backlog);
  addJudgeCommand(backlog);
  addAutoCommand(backlog);
  addStatusCommand(backlog);
  registerBacklogSync(backlog);
}
