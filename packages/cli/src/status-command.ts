import type { Command } from "commander";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  formatActiveDuration,
  loadCheckpoint,
  readProjectState,
  refreshProjectProgress,
  V01_STAGES,
} from "@video/workflow";
import { resolveProjectDir, resolveProjectRoot } from "./project-path.js";
import { findRepoRoot } from "./repo-root.js";
import {
  collectFacts,
  formatAge,
  listProjectRoots,
  loadBacklogEntries,
  nextActionFor,
  stageRows,
} from "./status-overview.js";
import { makeProgress } from "@video/make";
import {
  MARK_FAIL,
  MARK_NOW,
  MARK_OK,
  MARK_TODO,
  MARK_WARN,
  brandBannerLine,
  channelHeader,
} from "./ui.js";

const STAGE_MARK: Record<string, string> = {
  approved: MARK_OK,
  rejected: MARK_FAIL,
  invalidated: MARK_FAIL,
  in_progress: MARK_NOW,
};

export async function runStatus(
  projectName?: string,
  cwd?: string,
): Promise<number> {
  let root: string;
  if (projectName) {
    const resolved = resolveProjectDir(projectName, cwd);
    if (!resolved.ok) {
      console.error(resolved.message);
      return 1;
    }
    root = resolved.root;
  } else {
    const resolved = resolveProjectRoot(cwd);
    if (!resolved.ok) {
      console.error(resolved.message);
      return 1;
    }
    root = resolved.root;
  }
  const repoRoot = findRepoRoot(root);
  await refreshProjectProgress(root).catch(() => null);
  const state = await readProjectState(root);
  if (!state) {
    // A project the state machine never saw — an agent-drafted film, a
    // legacy tree. It used to exit 1 with NOTHING printed, which is the
    // worst answer: the operator cannot tell "no such project" from
    // "this project is invisible". Derive the view from the artifacts.
    return runDerivedStatus(root, repoRoot);
  }

  // Channel-home header: operator sees project + current checkpoint at a
  // glance, then a vertical timeline, then a QA footer.
  console.log(brandBannerLine());
  console.log(channelHeader(path.basename(root), state.checkpoint.id));
  console.log("");
  console.log("Pipeline");
  console.log("────────");
  for (const stage of V01_STAGES) {
    const cp = await loadCheckpoint(root, stage);
    let mark = MARK_TODO;
    if (cp) {
      const key =
        cp.status === "approved" ||
        cp.status === "rejected" ||
        cp.status === "invalidated"
          ? cp.status
          : "in_progress";
      mark = STAGE_MARK[key] ?? MARK_TODO;
    }
    const isCurrent = state.current_stage === stage;
    const indicator = isCurrent ? "▷" : " ";
    console.log(`${indicator} ${mark} ${stage}`);
  }
  console.log("");
  console.log(`Status: ${state.status}`);
  if (state.progress !== undefined) {
    const p = state.progress;
    const span =
      p.span_sec !== undefined
        ? ` · span ${formatActiveDuration(p.span_sec)}`
        : "";
    const current =
      p.current !== undefined
        ? ` · current ${p.current.stage} (${p.current.status})`
        : "";
    console.log(
      `Time: ${formatActiveDuration(p.active_sec)} active${span}${current}`,
    );
  }

  // v0.4 (T7): surface the latest QA finding count so users see what's
  // blocking `video final` without manually running `video qa`. We read
  // qa/render-report.json (the on-disk artifact written by `video final` /
  // `video preview`); fall back to the latest qa run record when the JSON
  // file is missing.
  const reportPath = path.join(root, "qa", "render-report.json");
  if (existsSync(reportPath)) {
    try {
      const raw = readFileSync(reportPath, "utf8");
      const parsed = parseYaml(raw) as {
        findings?: { level?: string }[];
        ok?: boolean;
      };
      const findings = parsed.findings ?? [];
      const errors = findings.filter((f) => f.level === "error").length;
      const warnings = findings.filter((f) => f.level === "warn").length;
      const errMark = errors > 0 ? MARK_FAIL : MARK_OK;
      const warnMark = warnings > 0 ? MARK_WARN : MARK_OK;
      console.log(
        `QA: ${errMark} ${errors} error${errors === 1 ? "" : "s"}, ${warnMark} ${warnings} warning${warnings === 1 ? "" : "s"}`,
      );
      if (errors > 0) {
        console.log(
          `  run \`video qa <project>\` to inspect, or \`video final --force\` to override`,
        );
      }
    } catch (err) {
      // A corrupt report used to print NOTHING — while `video final` still
      // gates on this same file. Name the problem and the fix instead.
      console.log(
        `QA: ⚠ report unreadable (${(err as Error).message.slice(0, 80)}) — run \`video qa ${path.basename(root)}\``,
      );
    }
  }

  // The one next command for this project (2026-12-08): the operator
  // should never have to guess which verb moves the film forward.
  const facts = await collectFacts(root);
  const entries = loadBacklogEntries(repoRoot);
  console.log("");
  console.log(`Next: ${nextActionFor(facts, entries.get(facts.slug))}`);
  return 0;
}

/** The status of a project without a state.yaml — derived from the
 *  artifacts on disk, in the same vocabulary the backlog checklist uses.
 *
 *  This is where the two state sources meet: the backlog store says a
 *  film was made, the journal says the last make died at the render.
 *  Both are true, and the operator must see the conflict instead of
 *  one source quietly winning. */
async function runDerivedStatus(
  root: string,
  repoRoot: string,
): Promise<number> {
  const facts = await collectFacts(root);
  const slug = facts.slug;
  console.log(brandBannerLine());
  console.log(channelHeader(slug, "no state.yaml"));
  console.log("");
  console.log(
    "这个项目没有 state.yaml（不是 `video new` 建的）— 下面的阶段由磁盘上的产物推断",
  );
  console.log("Pipeline");
  console.log("────────");
  for (const row of stageRows(facts)) {
    console.log(`  ${row.done ? MARK_OK : MARK_TODO} ${row.label}`);
  }
  console.log("");
  const entries = loadBacklogEntries(repoRoot);
  const entry = entries.get(slug);
  const progress = await makeProgress(root);
  if (entry !== undefined && progress !== undefined) {
    const receipt = entry.progress?.["make-zh"];
    if (receipt !== undefined && !progress.finished) {
      console.log(
        `⚠ 冲突：backlog 记录 make-zh 已完成（${receipt}），但最后一次 make 停在 ${progress.stoppedAt ?? "未知步骤"}`,
      );
    } else if (receipt === undefined && progress.finished) {
      console.log(
        `⚠ 冲突：最后一次 make 全部完成，但 backlog 没有回执 — video backlog record ${slug} make-zh`,
      );
    }
  }
  console.log("");
  console.log(`Next: ${nextActionFor(facts, entry)}`);
  return 0;
}

/**
 * `video status --all` — every project in the repo on one screen, most
 * recently touched first. A project that was never created by
 * `video new` has no state.yaml, so the per-project view cannot show it
 * at all; the disk facts can.
 */
export async function runStatusOverview(cwd?: string): Promise<number> {
  const repoRoot = findRepoRoot(cwd ?? process.cwd());
  const roots = listProjectRoots(repoRoot);
  if (roots.length === 0) {
    console.error(`no projects under ${path.join(repoRoot, "projects")}`);
    return 1;
  }
  const entries = loadBacklogEntries(repoRoot);
  const rows = [];
  for (const root of roots) {
    const facts = await collectFacts(root);
    rows.push({ facts, next: nextActionFor(facts, entries.get(facts.slug)) });
  }
  // Most recently touched first: the project you were just working on
  // is the one you need to see.
  rows.sort((a, b) => {
    const byRun = (b.facts.lastRun?.created_at ?? "").localeCompare(
      a.facts.lastRun?.created_at ?? "",
    );
    if (byRun !== 0) return byRun;
    return a.facts.slug.localeCompare(b.facts.slug);
  });
  console.log(brandBannerLine());
  console.log(`Projects (${rows.length})`);
  console.log("──────────────");
  for (const { facts, next } of rows) {
    const mark = (done: boolean) => (done ? MARK_OK : MARK_TODO);
    const last =
      facts.lastRun === undefined
        ? "no runs"
        : `last ${facts.lastRun.stage} ${facts.lastRun.status} ${formatAge(
            Date.now() - new Date(facts.lastRun.created_at).getTime(),
          )}`;
    const parts = [
      `▷ ${facts.slug}`,
      `${mark(facts.article)}draft`,
      `${mark(facts.master)}make`,
      // "publish" covers both lanes (bilibili + youtube) — the next
      // action chain publishes to Bilibili, then to YouTube, so a mark
      // that meant only one lane would contradict the next command.
      `${mark(facts.published && facts.uploaded)}publish`,
      `${mark(facts.vertical)}vertical`,
      `${mark(facts.shorts)}shorts`,
      last,
      facts.masterAgeMs === undefined
        ? undefined
        : `master ${formatAge(facts.masterAgeMs)}`,
      `next: ${next}`,
    ].filter((part): part is string => part !== undefined);
    console.log(parts.join(" · "));
  }
  return 0;
}

export function registerStatus(program: Command): void {
  program
    .command("status")
    .argument("[project]", "project name (slug) — optional")
    .option("--cwd <dir>", "project root")
    .option("--all", "list every project in the repo")
    .action(
      async (
        project: string | undefined,
        opts: { cwd?: string; all?: boolean },
      ) => {
        process.exitCode = opts.all
          ? await runStatusOverview(opts.cwd)
          : await runStatus(project, opts.cwd);
      },
    );
}
