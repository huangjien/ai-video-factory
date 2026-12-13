import path from "node:path";

import { findRepoRoot } from "./repo-root.js";
import {
  loadBacklogStore,
  novelGatesPending,
  type BacklogEntry,
} from "./backlog-store.js";

export interface ProductionGateOptions {
  /** Backlog store key: the canonical project root's basename. */
  projectSlug: string;
  /** Name as typed on the command line, shown in the fix hint. */
  projectArg?: string;
  /** The command's cwd — anchors repo-root resolution for the store. */
  cwd: string | undefined;
  /** CLI command name, shown in the messages ("make", "resume", ...). */
  command: string;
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
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  const projectArg = opts.projectArg ?? opts.projectSlug;
  let entry: BacklogEntry | undefined;
  try {
    entry = loadBacklogStore(repoRoot).ideas.find(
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
      `  顺序：原文对照（逐节拍对照表）→ 人物定妆；每道经用户裁决后 video backlog record ${projectArg} ${missing.join(" ")}`,
    );
    return 2;
  }
  return null;
}

/** Backlog store key for a resolved project root. */
export function projectSlugOf(root: string): string {
  return path.basename(root);
}
