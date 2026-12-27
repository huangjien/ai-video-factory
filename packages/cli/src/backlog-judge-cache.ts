import { sha256Hex } from "@video/shared";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { evidenceText } from "./backlog-db.js";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import {
  judgeableEntries,
  type BacklogEntry,
  type BacklogStore,
} from "./backlog-store.js";

export const JUDGE_CACHE_SCHEMA = "backlog-judge/2";
export const JUDGE_CACHE_FILENAME = "backlog-judge.yaml";
/** The panel judge keeps its own snapshot: two editors' orders and the
 *  videos each idea was said to re-tell, where the legacy judge has one
 *  list. */
export const PANEL_JUDGE_CACHE = "backlog-judge-panel.yaml";
/** Bumped whenever the judge's instructions change, so a ranking cached
 *  under the old ones is never served. "2": the report grew engagement and
 *  topic-lane evidence, and the prompt learned how to read them. */
export const JUDGE_PROMPT_VERSION = "3";

/** What the panel decided about ONE idea, written next to its rank so
 *  every reader (the HTML report, the auto-producer) sees the grounds
 *  and not only an order. */
export interface PanelCard {
  /** The idea's place under each answering editor, 1 = best. An editor
   *  that did not answer has no entry. */
  panel: Record<string, number>;
  /** In EVERY answering editor's top five. */
  stable: boolean;
  /** `open` — no editor matched it to a finished film; `verify` — some
   *  did; `duplicate` — every answering editor did. */
  status: "open" | "verify" | "duplicate";
  /** The finished films it was said to re-tell — the slug, the title,
   *  the editors that named it and their one-line reasons. Absent when
   *  the idea is open. */
  retells?: { slug: string; title: string; by: string[]; why: string }[];
  /** The objective production-value score: the mean of every answering
   *  editor's anchored 0-100 rubric (five dimensions × 20), each
   *  editor's own score, and the max-min spread. Unlike the place-derived
   *  rank this is comparable across runs. Absent when no editor scored
   *  it (a pre-v3 reply). */
  absolute?: { mean: number; by: Record<string, number>; spread: number };
}

export interface JudgeRank {
  id: string;
  rank: number;
  reason: string;
  eligible?: boolean;
  panel?: PanelCard;
}

export interface JudgeFailure {
  message: string;
  raw_reply?: string;
  /** True when NOT ONE editor answered — an outage (no key, no credits,
   *  a dead call), which is the only judge failure a caller may continue
   *  past. Anything else is a broken run. */
  no_judge?: boolean;
}

/** An editor the ranking ran WITHOUT. The panel asks two and ranks with
 *  whichever answered (2026-11-28), so a ranking can be complete and
 *  still be missing one editor's order. */
export interface JudgeDegradation {
  judge: string;
  reason: string;
}

export interface JudgeCacheRecord {
  schema: string;
  fingerprint: string;
  provider: string;
  created: string;
  ranking?: JudgeRank[];
  failure?: JudgeFailure;
  degraded?: JudgeDegradation[];
}

export function judgeCachePath(
  repoRoot: string,
  filename = JUDGE_CACHE_FILENAME,
): string {
  return path.join(repoRoot, "runs", filename);
}

export function latestAnalyticsReport(
  repoRoot: string,
): { date: string; content: string } | null {
  const dir = path.join(repoRoot, "docs", "analytics");
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}-report\.md$/.test(name))
    .sort()
    .at(-1);
  if (file === undefined) return null;
  return {
    date: file.slice(0, 10),
    content: readFileSync(path.join(dir, file), "utf8"),
  };
}

export function judgeFingerprint(
  repoRoot: string,
  store: BacklogStore,
  route: { primary: string; fallback?: string },
): string {
  const open = judgeableEntries(store)
    .map((entry) => ({
      id: entry.id,
      topic: entry.topic,
      note: entry.note?.trim().slice(0, 200) ?? "",
      anchors: entry.anchors ?? [],
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const produced = store.ideas
    .filter((entry) => entry.status === "drafted")
    .map((entry) => ({ topic: entry.topic, project: entry.project ?? "" }))
    .sort(
      (a, b) =>
        a.topic.localeCompare(b.topic) || a.project.localeCompare(b.project),
    );
  // The evidence the judge reads, and nothing else: a cache may only be
  // reused when the evidence behind it is the same evidence.
  const evidence = evidenceText(repoRoot);
  const input = {
    schema: JUDGE_CACHE_SCHEMA,
    promptVersion: JUDGE_PROMPT_VERSION,
    route,
    open,
    produced,
    evidence,
  };
  return sha256Hex(JSON.stringify(input));
}

export function validCachedRanking(
  record: JudgeCacheRecord | null,
  fingerprint: string,
  expectedIds: string[],
): JudgeRank[] | null {
  if (
    record === null ||
    record.schema !== JUDGE_CACHE_SCHEMA ||
    typeof record.fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(record.fingerprint) ||
    record.fingerprint !== fingerprint ||
    typeof record.provider !== "string" ||
    typeof record.created !== "string" ||
    !Number.isFinite(Date.parse(record.created)) ||
    !Array.isArray(record.ranking) ||
    record.ranking.length !== expectedIds.length
  ) {
    return null;
  }
  if (new Set(expectedIds).size !== expectedIds.length) return null;
  const ids = new Set<string>();
  const ranks = new Set<number>();
  for (const row of record.ranking) {
    if (
      typeof row?.id !== "string" ||
      typeof row.rank !== "number" ||
      !Number.isInteger(row.rank) ||
      row.rank < 1 ||
      typeof row.reason !== "string" ||
      ids.has(row.id) ||
      ranks.has(row.rank)
    ) {
      return null;
    }
    ids.add(row.id);
    ranks.add(row.rank);
  }
  if (expectedIds.some((id) => !ids.has(id))) return null;
  if (ranks.size !== expectedIds.length) return null;
  for (let rank = 1; rank <= expectedIds.length; rank++) {
    if (!ranks.has(rank)) return null;
  }
  return [...record.ranking].sort((a, b) => a.rank - b.rank);
}

export function readJudgeCache(
  repoRoot: string,
  filename?: string,
): JudgeCacheRecord | null {
  const file = judgeCachePath(repoRoot, filename);
  if (!existsSync(file)) return null;
  try {
    const parsed = parseYaml(
      readFileSync(file, "utf8"),
    ) as JudgeCacheRecord | null;
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJudgeCache(
  repoRoot: string,
  record: JudgeCacheRecord,
  filename?: string,
): void {
  const target = judgeCachePath(repoRoot, filename);
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, yamlStringify(record) + "\n", "utf8");
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Remove only artifacts produced by the previous hash-per-cache format. */
export function removeLegacyJudgeCaches(repoRoot: string): void {
  const dir = path.join(repoRoot, "runs");
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir)) {
    if (/^backlog-judge-[0-9a-f]{64}(?:-failed)?\.yaml$/.test(file)) {
      unlinkSync(path.join(dir, file));
    }
  }
}

export function judgeRoute(
  config: { review: { primary: string; fallback?: string | undefined } },
  preferred?: string,
): { primary: string; fallback?: string } {
  const primary = preferred ?? config.review.primary;
  const fallback =
    primary === config.review.primary
      ? config.review.fallback
      : primary === config.review.fallback
        ? config.review.primary
        : undefined;
  return { primary, ...(fallback !== undefined ? { fallback } : {}) };
}

export function makeJudgeCacheRecord(args: {
  fingerprint: string;
  provider: string;
  created: string;
  ranking?: JudgeRank[];
  failure?: JudgeFailure;
  degraded?: JudgeDegradation[];
}): JudgeCacheRecord {
  return {
    schema: JUDGE_CACHE_SCHEMA,
    fingerprint: args.fingerprint,
    provider: args.provider,
    created: args.created,
    ...(args.ranking !== undefined ? { ranking: args.ranking } : {}),
    ...(args.failure !== undefined ? { failure: args.failure } : {}),
    ...(args.degraded !== undefined ? { degraded: args.degraded } : {}),
  };
}

export function expectedJudgeIds(store: BacklogStore): string[] {
  return judgeableEntries(store).map((entry) => entry.id);
}
