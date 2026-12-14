import type { DatabaseSync } from "node:sqlite";

/**
 * The three questions the backlog could not answer before the
 * connection key existed (design §2.2), plus the list of links whose
 * key is still missing.
 *
 * Everything here is a pure function of the database: no file I/O, no
 * CLI state, one shape in and one shape out. The SQL lives here
 * rather than in the command so a reviewer can run it and check the
 * numbers against the design.
 *
 * Two honesty rules the queries follow:
 *
 *  - **Reach is project-granular.** A video reaches a project through
 *    `ideas → links → videos`; the provider that ran the steps for
 *    that project inherits the project's reach. Nothing in the data
 *    ties a provider to the videos it made, so the `films` and `views`
 *    columns of the provider table are the reach of the projects that
 *    provider worked on — not that provider's own output.
 *  - **The gap is counted, never filled.** A link whose platform id
 *    is unknown stays in the gap list. There is no title-matching
 *    fallback: a title changes, an id does not.
 */

/** The connection key: the platform and the platform's own video id. */
export interface LinkRef {
  idea_id: string;
  lane: string;
  platform: string | null;
  video_id: string | null;
}

/** Question 5 — how much a published video played in its first days. */
export interface ReachWindow {
  /** Observation rows in the window. */
  rows: number;
  /** Distinct videos behind those rows. */
  videos: number;
}

/** Question 6 — what a project cost, and how much it reached. */
export interface ProjectCost {
  project: string;
  cost: number;
  films: number;
  views: number;
}

/** Question 7 — how a provider's spend compares. */
export interface ProviderPerformance {
  provider: string;
  cost: number;
  steps: number;
  projects: number;
  films: number;
  views: number;
}

/** The links whose platform video id is still unknown. */
export interface UnresolvedLane {
  platform: string | null;
  lane: string;
  count: number;
}

/** Spend the inner joins above cannot attribute to a published video:
 *  what a provider spent on projects that published nothing, and what
 *  those projects cost in total. */
export interface UnattributedSpend {
  projects: { project: string; cost: number }[];
  providers: { provider: string; cost: number | null; steps: number }[];
}

/** The latest observation of every video — a video's last counters
 *  are the ones that matter for "how much did it play". */
const LATEST = `
  SELECT m.platform, m.video_id, m.views
  FROM video_metrics m
  WHERE m.observed_at = (
    SELECT max(x.observed_at) FROM video_metrics x
    WHERE x.platform = m.platform AND x.video_id = m.video_id
  )`;

/** Which project each published video belongs to. A video counts once
 *  per project even when several ideas link to it. */
const REACH = `
  WITH vp AS (
    SELECT DISTINCT i.project AS project, v.platform AS platform, v.video_id AS video_id
    FROM ideas i
    JOIN links l ON l.idea_id = i.id
    JOIN videos v ON v.platform = l.platform AND v.video_id = l.video_id
  )
  SELECT vp.project AS project, count(*) AS films, sum(lt.views) AS views
  FROM vp
  JOIN (${LATEST}) lt ON lt.platform = vp.platform AND lt.video_id = vp.video_id
  GROUP BY vp.project`;

function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

/**
 * Question 5 — the plays of a published video in the first three
 * days after it went live.
 *
 * The window is the day after publication through the third day
 * after it, measured on the observation dates.
 */
export function publishReach(db: DatabaseSync): ReachWindow {
  const row = db
    .prepare(
      `SELECT count(*) AS rows,
              count(DISTINCT v.platform || '/' || v.video_id) AS videos
       FROM links l
       JOIN videos v ON v.platform = l.platform AND v.video_id = l.video_id
       JOIN video_metrics m ON m.platform = v.platform AND m.video_id = v.video_id
       WHERE m.observed_at > v.published_at
         AND m.observed_at <= date(v.published_at, '+3 days')`,
    )
    .get();
  return { rows: num(row?.["rows"]), videos: num(row?.["videos"]) };
}

/**
 * Question 6 — what each project cost, and how much it reached.
 *
 * A project with cost but no published video does not appear: it has
 * no reach to report. `unattributedSpend` lists those separately.
 */
export function projectCosts(db: DatabaseSync): ProjectCost[] {
  const rows = db
    .prepare(
      `WITH cost AS (
         SELECT project, sum(estimated_cost_usd) AS cost
         FROM run_steps
         WHERE project IS NOT NULL AND project <> ''
         GROUP BY project
       )
       SELECT c.project AS project, round(c.cost, 4) AS cost,
              r.films AS films, r.views AS views
       FROM cost c
       JOIN (${REACH}) r ON r.project = c.project
       WHERE c.cost > 0
       ORDER BY c.cost DESC`,
    )
    .all();
  return rows.map((row) => ({
    project: text(row["project"]),
    cost: num(row["cost"]),
    films: num(row["films"]),
    views: num(row["views"]),
  }));
}

/**
 * Question 7 — how the providers compare.
 *
 * Every number in a row describes the same projects: the ones that
 * published a video. A provider's spend on a project that published
 * nothing is reported by `unattributedSpend` instead, so the two
 * halves of the answer add up.
 *
 * `films` and `views` are the reach of those projects. Two providers
 * on the same project report the same reach — the data cannot split
 * it further.
 */
export function providerPerformance(db: DatabaseSync): ProviderPerformance[] {
  const rows = db
    .prepare(
      `WITH reached AS (SELECT DISTINCT project FROM (${REACH})),
       cost AS (
         SELECT s.provider AS provider, sum(s.estimated_cost_usd) AS cost,
                count(*) AS steps
         FROM run_steps s
         JOIN reached r ON r.project = s.project
         WHERE s.provider IS NOT NULL AND s.provider <> ''
         GROUP BY s.provider
       ),
       pp AS (
         SELECT DISTINCT s.provider AS provider, s.project AS project
         FROM run_steps s
         JOIN reached r ON r.project = s.project
         WHERE s.provider IS NOT NULL AND s.provider <> ''
       )
       SELECT c.provider AS provider, round(c.cost, 4) AS cost, c.steps AS steps,
              count(DISTINCT pp.project) AS projects,
              sum(r.films) AS films, sum(r.views) AS views
       FROM cost c
       JOIN pp ON pp.provider = c.provider
       JOIN (${REACH}) r ON r.project = pp.project
       GROUP BY c.provider
       ORDER BY c.cost DESC`,
    )
    .all();
  return rows.map((row) => ({
    provider: text(row["provider"]),
    cost: num(row["cost"]),
    steps: num(row["steps"]),
    projects: num(row["projects"]),
    films: num(row["films"]),
    views: num(row["views"]),
  }));
}

/**
 * The links whose platform video id is unknown, grouped by lane.
 *
 * These are the honest gap: the link exists, the id does not. They
 * are counted here rather than guessed at.
 */
export function unresolvedLanes(db: DatabaseSync): UnresolvedLane[] {
  const rows = db
    .prepare(
      `SELECT platform, lane, count(*) AS count
       FROM links
       WHERE video_id IS NULL
       GROUP BY platform, lane
       ORDER BY count DESC, lane`,
    )
    .all();
  return rows.map((row) => ({
    platform: typeof row["platform"] === "string" ? row["platform"] : null,
    lane: text(row["lane"]),
    count: num(row["count"]),
  }));
}

/** Every unresolved link, one row each — the gap list itself. */
export function unresolvedLinks(db: DatabaseSync): LinkRef[] {
  const rows = db
    .prepare(
      `SELECT idea_id, lane, platform, video_id
       FROM links
       WHERE video_id IS NULL
       ORDER BY lane, idea_id`,
    )
    .all();
  return rows.map((row) => ({
    idea_id: text(row["idea_id"]),
    lane: text(row["lane"]),
    platform: typeof row["platform"] === "string" ? row["platform"] : null,
    video_id: null,
  }));
}

/**
 * The spend the payoff queries cannot attribute to a published
 * video.
 *
 * Two lists, because the two halves of the answer must add up:
 *
 *  - the projects that cost money but published nothing reachable;
 *  - every provider's spend on such projects — a provider can be
 *    listed here even when it also worked on a reached project.
 *
 * The provider rows carry the spend on unreached projects only, so
 * `providerPerformance` plus this list is each provider's total.
 */
export function unattributedSpend(db: DatabaseSync): UnattributedSpend {
  const projects = db
    .prepare(
      `WITH cost AS (
         SELECT project, sum(estimated_cost_usd) AS cost
         FROM run_steps
         WHERE project IS NOT NULL AND project <> ''
         GROUP BY project
       ),
       reached AS (SELECT DISTINCT project FROM (${REACH}))
       SELECT c.project AS project, round(c.cost, 4) AS cost
       FROM cost c
       LEFT JOIN reached r ON r.project = c.project
       WHERE r.project IS NULL AND c.cost > 0
       ORDER BY c.cost DESC`,
    )
    .all();
  const providers = db
    .prepare(
      `WITH reached AS (SELECT DISTINCT project FROM (${REACH})),
       per AS (
         SELECT s.provider AS provider, s.project AS project,
                sum(s.estimated_cost_usd) AS cost, count(*) AS steps
         FROM run_steps s
         WHERE s.provider IS NOT NULL AND s.provider <> ''
         GROUP BY s.provider, s.project
       )
       SELECT p.provider AS provider,
              round(sum(p.cost), 4) AS cost, sum(p.steps) AS steps
       FROM per p
       LEFT JOIN reached r ON r.project = p.project
       WHERE r.project IS NULL
       GROUP BY p.provider
       ORDER BY cost DESC`,
    )
    .all();
  return {
    projects: projects.map((row) => ({
      project: text(row["project"]),
      cost: num(row["cost"]),
    })),
    providers: providers.map((row) => ({
      provider: text(row["provider"]),
      cost: row["cost"] === null ? null : num(row["cost"]),
      steps: num(row["steps"]),
    })),
  };
}
