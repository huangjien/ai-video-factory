import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { listRuns, type RunRecord } from "@video/workflow";
import {
  loadBacklogStore,
  novelGatesPending,
  type BacklogEntry,
} from "./backlog-store.js";
import { hasRenderedFilm, isProjectRoot } from "./project-path.js";

/**
 * Cross-project progress facts + the next command for one project.
 *
 * `video status` shows ONE project; `video status --all` shows every
 * project in the repo. Both answers must come from artifacts on disk —
 * a project that was never created by `video new` (an agent-drafted film,
 * a legacy tree) has no state.yaml, so the state machine cannot describe
 * it. Disk + the backlog store can.
 */

export interface ProjectFacts {
  slug: string;
  root: string;
  /** article.md — the human-edited source. */
  article: boolean;
  /** storyboard/storyboard.yaml — derived from the article. */
  storyboard: boolean;
  /** output/final-mixed.mp4 — the landscape master. */
  master: boolean;
  /** vertical/output/final-mixed.mp4 — the portrait edition. */
  vertical: boolean;
  /** vertical/youtube/shorts.mp4 — the Short cut. */
  shorts: boolean;
  /** bilibili/bvid.txt — the Chinese master is on Bilibili. */
  published: boolean;
  /** The operator closed this project: no more work will be invested. */
  closed: boolean;
  /** youtube/upload.json — the master is on YouTube. */
  uploaded: boolean;
  /** Newest run record under the project's runs/ dir. */
  lastRun?: RunRecord | undefined;
  /** Master render age in ms — "how stale is this film". */
  masterAgeMs?: number | undefined;
}

const exists = (p: string): boolean => existsSync(p);

export async function collectFacts(projectRoot: string): Promise<ProjectFacts> {
  const root = path.resolve(projectRoot);
  const master = path.join(root, "output", "final-mixed.mp4");
  const masterAgeMs = exists(master)
    ? Date.now() - statSync(master).mtimeMs
    : undefined;
  return {
    slug: path.basename(root),
    root,
    article: exists(path.join(root, "article.md")),
    storyboard: exists(path.join(root, "storyboard", "storyboard.yaml")),
    // A film counts whichever pipeline made it: the CLI's own master is
    // output/final-mixed.mp4, a Python pipeline's film has its own name.
    master: exists(master) || hasRenderedFilm(root),
    vertical: exists(path.join(root, "vertical", "output", "final-mixed.mp4")),
    shorts: exists(path.join(root, "vertical", "youtube", "shorts.mp4")),
    published: exists(path.join(root, "bilibili", "bvid.txt")),
    closed: exists(path.join(root, "closed")),
    uploaded: exists(path.join(root, "youtube", "upload.json")),
    lastRun: await newestRun(root),
    masterAgeMs,
  };
}

/** The newest run record under <root>/runs — the last thing that ran.
 *  A malformed record must not take the whole view down. */
async function newestRun(root: string): Promise<RunRecord | undefined> {
  try {
    const records = await listRuns(root);
    return records.length === 0 ? undefined : records[records.length - 1];
  } catch {
    return undefined;
  }
}

/** Every project directory in the repo — the tree is the roster.
 *
 *  The same rule the CLI resolves projects with (`isProjectRoot`), so
 *  the overview and the single-project view never disagree about what
 *  a project is — including the trees a Python pipeline produced, which
 *  have a rendered film but no storyboard. */
export function listProjectRoots(repoRoot: string): string[] {
  const dir = path.join(repoRoot, "projects");
  if (!exists(dir)) return [];
  return readdirSync(dir)
    .filter((name) => isProjectRoot(path.join(dir, name)))
    .map((name) => path.join(dir, name))
    .sort();
}

/**
 * The ONE next command for a project, in pipeline order: draft → make →
 * publish → vertical → shorts. The order mirrors `video backlog status`
 * so both surfaces name the same step.
 *
 * A novel adaptation stops at its human approval gates first — the
 * gates are recorded in the backlog store, not on disk.
 */
export function nextActionFor(
  facts: ProjectFacts,
  entry: BacklogEntry | undefined,
): string {
  const slug = facts.slug;
  // The operator closed it — no more work will be invested. Every other
  // suggestion would be noise.
  if (facts.closed || entry?.progress?.closed !== undefined) {
    return "done — 已完结（不再投入）";
  }
  if (entry !== undefined && entry.kind === "novel") {
    const gates = novelGatesPending(entry);
    const gate = gates[0];
    if (gate !== undefined) {
      return `等待审批：${gate} — 通过后 video backlog record ${slug} ${gate}`;
    }
  }
  if (!facts.article) {
    // A finished film with no source article: it came from another
    // pipeline (a Python script, an older tool). Advising a draft would
    // be wrong — there is nothing to draft from, and the CLI pipeline
    // has no part in it.
    if (facts.master) {
      return "这个项目的成片由外部管线产出（没有 article.md）— CLI 流水线对它无事可做";
    }
    return `video draft ${slug}`;
  }
  if (!facts.storyboard) return `video draft ${slug}`;
  if (!facts.master) return `video make ${slug}`;
  if (!facts.published) {
    return `upload by hand (bilibili: python3 scripts/bilibili-upload.py ${slug}; zhihu: 创作中心)`;
  }
  if (!facts.uploaded) {
    return `video youtube ${slug} --upload --privacy private`;
  }
  if (!facts.vertical) return `video vertical ${slug}`;
  if (!facts.shorts) {
    return `video shorts projects/${slug}/vertical --upload`;
  }
  return "done — nothing to continue";
}

/** The backlog entries, keyed by project slug.
 *
 * The store is ONE file — parsing it once per project turned a 227KB
 * YAML into 38 parses for a repo-wide view. A malformed store must not
 * break the status view — the disk facts still describe the project. */
export function loadBacklogEntries(
  repoRoot: string,
): Map<string, BacklogEntry> {
  const entries = new Map<string, BacklogEntry>();
  try {
    for (const entry of loadBacklogStore(repoRoot).ideas) {
      if (entry.project !== undefined) entries.set(entry.project, entry);
    }
  } catch {
    return entries;
  }
  return entries;
}

/** "3d ago" / "2h ago" — a concrete age beats a bare timestamp. */
export function formatAge(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** The pipeline stages a project shows, in pipeline order — the same
 *  vocabulary the backlog checklist uses, so both surfaces read alike. */
export function stageRows(
  facts: ProjectFacts,
): { label: string; done: boolean }[] {
  return [
    { label: "draft", done: facts.article && facts.storyboard },
    { label: "make", done: facts.master },
    // "publish" covers both lanes (bilibili + youtube), like the backlog
    // checklist: a mark that meant one lane would contradict the next
    // command.
    { label: "publish", done: facts.published && facts.uploaded },
    { label: "vertical", done: facts.vertical },
    { label: "shorts", done: facts.shorts },
  ];
}
