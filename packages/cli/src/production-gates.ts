import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { findRepoRoot } from "./repo-root.js";
import { projectRootUnderProjects } from "./project-path.js";
import {
  loadBacklogStore,
  novelGatesPending,
  type BacklogEntry,
} from "./backlog-store.js";

export interface ProductionGateOptions {
  /** Backlog store key: the canonical project root's basename. */
  projectSlug: string;
  repoRoot: string;
  /** Name as typed on the command line, shown in the fix hint. */
  projectArg?: string;
  /** CLI command name, shown in the messages ("make", "resume", ...). */
  command: string;
}

/** Approval and receipts share the master project's identity and store. */
export function productionProjectContext(projectRoot: string, cwd?: string) {
  const physicalRoot = realpathSync(projectRoot);
  const physicalMaster = projectRootUnderProjects(physicalRoot);
  const logicalMaster = projectRootUnderProjects(projectRoot);
  const masterRoot = physicalMaster ?? logicalMaster;
  const resolvedRoot =
    physicalMaster === undefined && logicalMaster !== undefined
      ? path.resolve(projectRoot)
      : physicalRoot;
  const workspace = findRepoRoot(masterRoot ?? resolvedRoot);
  const repoRoot = existsSync(path.join(workspace, "pnpm-workspace.yaml"))
    ? workspace
    : masterRoot === undefined
      ? findRepoRoot(cwd ?? process.cwd())
      : path.dirname(path.dirname(masterRoot));
  return {
    repoRoot,
    projectSlug: path.basename(masterRoot ?? resolvedRoot),
    editionPath:
      masterRoot === undefined
        ? []
        : path
            .relative(masterRoot, resolvedRoot)
            .split(path.sep)
            .filter(Boolean),
  };
}

/**
 * The production approval gates every paid pipeline entry must clear:
 * a malformed backlog.yaml fails closed (an unreadable store cannot prove
 * the project is not a novel — 2026-12-08), and a fiction adaptation must
 * carry its human-approval receipts (novelGatesPending — 2026-12-07).
 *
 * Returns null when production may run. When blocked, prints the reason
 * and returns 2: pending human action, nothing spent. Shared by `make`
 * and the standalone `resume` article-flow entry.
 */
export function enforceProductionGates(opts: ProductionGateOptions): 2 | null {
  const projectArg = opts.projectArg ?? opts.projectSlug;
  let entry: BacklogEntry | undefined;
  try {
    entry = loadBacklogStore(opts.repoRoot).ideas.find(
      (candidate) => candidate.project === opts.projectSlug,
    );
  } catch (err) {
    // FAIL CLOSED (2026-12-08): a malformed backlog.yaml cannot prove
    // the project is not a novel, and a novel needs its approval
    // receipts before any paid render. An unreadable store is not
    // evidence of "no gates pending" — so stop here, spend nothing.
    console.error(
      `✗ backlog.yaml 无法解析（backlog store unreadable）— ${opts.command} 不执行，未产生任何花费`,
    );
    console.error(`  原因：${(err as Error).message}`);
    console.error(
      `  修复：修复 backlog.yaml（使其可被 YAML 解析）后重新运行 \`video ${opts.command} ${projectArg}\``,
    );
    return 2;
  }
  const missing = entry === undefined ? [] : novelGatesPending(entry);
  if (missing.length > 0) {
    console.error(
      `✗ 小说改编未过审批门（缺 ${missing.join(" + ")}）— ${opts.command} 不执行，未产生任何花费`,
    );
    console.error(
      `  顺序：原文对照（逐节拍对照表）→ 人物定妆；每道经用户裁决后 video backlog record ${opts.projectSlug} ${missing.join(" ")}`,
    );
    return 2;
  }
  return null;
}
