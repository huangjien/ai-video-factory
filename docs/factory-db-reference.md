# Factory database reference

Reference for `data/factory.db`, the SQLite database of the
`ai-video-factory` monorepo. It is written for the consumer of the data:
a website that reads the database and renders what it holds. Every table
and column below matches the live schema (`schema_version = 3`,
2026-12-14). The schema's home is
`packages/cli/src/backlog-db.ts` in the monorepo; ask there when a
column's meaning is unclear.

## The model in one paragraph

The database is a mirror of what the factory does, plus one authority:
the backlog. A backlog idea (a topic worth filming) lives in the
`ideas` table. Producing a film runs through stages (make, translate,
publish), and each stage stamps a row: a run step when it ran, a receipt
when a video was published, an event when the idea's state moved. A
channel pull records every published video and its daily numbers. A
judge run ranks ideas and stores what it found. One table per source,
and `video db import` rebuilds the non-idea tables from the files on
disk, idempotently.

## How the website gets the data

| Channel | Shape | Good for |
|---|---|---|
| `data/factory.db` in the repo | a SQLite file | reading directly in CI or a build step |
| `video db export --jsonl` | one JSON object per row, `{"table": ..., "row": ...}` per line | diffing, partial loads |
| `video db export --sqlite` | a byte copy | a standalone snapshot |
| the data API's assets namespace | `assets/db/factory-<YYYY-MM-DD>.db` and `.jsonl` | a build that cannot reach the repo |
| the data API's factory mirror | the `ideas` and `links` rows in D1, served as JSON by `GET /api/v1/factory/ideas` | the website's admin tab, live |

The `--push` flag of `video db export` uploads to the assets namespace.
A build in another repo can fetch the latest `factory-<date>.db` and
open it with any SQLite driver (WAL is not needed; the copy is
self-contained).

`video db push` fills the factory mirror: it reads the mirror's
manifest (`GET /api/v1/factory/schema`), exports exactly the manifest's
tables and columns, and PUTs them to `PUT /api/v1/factory/import` as the
NDJSON above. Each declared table converges on the payload exactly, one
transaction per table, and the import records the source
`schema_version` — a mirror written by a newer schema than the reader
implements is refused, on import and on read alike. Until the mirror is
pushed, `GET /api/v1/factory/ideas` reports no state and no ideas.

## Tables

### `ideas` — the backlog (the authority)

One row per idea: a topic the factory might film. This is the only
table whose content is authoritative; everything else is derived from
files on disk or from observations.

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | `YYYY-MM-DD-<slug>`, stable |
| `topic` | TEXT NOT NULL | the working title, one line |
| `status` | TEXT NOT NULL | `proposed → idea → drafting → drafted`, or `dropped` |
| `project` | TEXT | the project slug once drafting started |
| `source` | TEXT | where the idea came from (e.g. `manual`, `harvest`) |
| `created` | TEXT | ISO date |
| `judge_score` | INTEGER | the latest panel score, 0–100; NULL until judged |
| `judge_rank` | INTEGER | its place in the latest ranking |
| `judge_eligible` | INTEGER | 1 when the panel cleared it for drafting |
| `judged_at` | TEXT | ISO date of that judgment |
| `ordinal` | INTEGER | display order (0-based); the website should `ORDER BY ordinal` |
| `payload` | TEXT NOT NULL | the full entry as JSON (see below) |

The payload is the complete record; the columns above are its derived,
queryable form. Keys seen in practice:

```jsonc
{
  "id": "2026-12-11-demo-1",
  "topic": "…",
  "status": "drafted",
  "source": "manual",
  "created": "2026-12-11",
  "note": "…",                 // optional
  "anchors": ["…"],            // canonical sources, optional
  "content": "…",              // the full brief, when drafted
  "lang": "zh",
  "project": "demo-1",
  "drafting_at": "2026-12-11", // when drafting started
  "drafted_at": "2026-12-12",  // when it finished
  "links": { "yt-zh": "https://…" },   // lane → URL
  "judge": { "score": 88, "rank": 2, "eligible": true, "reason": "…" },
  "quality": { "sfx": "real" }         // optional flags
}
```

Counts as of 2026-12-14: 151 ideas
(drafted 64, dropped 43, proposed 42, idea 2).

### `links` — where an idea was published

One row per lane an idea published to.

| Column | Type | Meaning |
|---|---|---|
| `idea_id` | TEXT PK part | → `ideas.id` |
| `lane` | TEXT PK part | the publishing lane, e.g. `yt-zh`, `bili`, `wechat` |
| `url` | TEXT NOT NULL | the video's public URL |
| `platform` | TEXT | derived from the URL (`youtube`, `bilibili`, `wechat`) |
| `video_id` | TEXT | derived from the URL → joins to `videos` |

232 rows. This table joins an idea to its published videos: the
website's "watch it" link and the "how did it do" numbers come from
here.

### `videos` — every published video

One row per video the channel has published, keyed by platform.

| Column | Type | Meaning |
|---|---|---|
| `platform` | TEXT PK part | `youtube`, `bilibili`, `wechat` |
| `video_id` | TEXT PK part | the platform's id |
| `title` | TEXT | |
| `duration_sec` | REAL | |
| `published_at` | TEXT | ISO date |
| `lane` | TEXT | the channel's topic lane (e.g. `军制与战争史`); NULL falls back to `未分类` in the aggregates |
| `lang` | TEXT | `zh` or `en` |
| `is_short` | INTEGER | 1 for short-form |

665 rows (youtube 373, bilibili 204, wechat 88).

### `video_metrics` — the daily observations

One row per video per day observed: the channel pull's snapshot.

| Column | Type | Meaning |
|---|---|---|
| `platform`, `video_id` | TEXT PK | → `videos` |
| `observed_at` | TEXT PK | ISO date of the pull |
| `views`, `likes`, `comments`, `coins`, `favorites`, `shares`, `danmaku` | INTEGER | cumulative counts at that day |
| `retention_pct` | REAL | |
| `subscribers_gained` | INTEGER | |

2,832 rows; observed days run 2026-11-25 → 2026-12-13. The numbers are
cumulative, not deltas: a video's view curve is
`views WHERE observed_at >= published_at ORDER BY observed_at`.

Gotcha: the pull is snapshot-based, so the daily density depends on how
often pulls ran. Do not assume one row per day per video; query the
distinct `observed_at` values first.

### `publish_receipts` — what publishing stamped

One row per (idea, lane): the receipt a publish wrote.

| Column | Type | Meaning |
|---|---|---|
| `idea_id`, `lane` | TEXT PK | |
| `title`, `description`, `topics` | TEXT | what was uploaded |
| `duration_sec`, `width`, `height` | REAL/INT | |
| `collection` | TEXT | the platform collection, when set |
| `visible` | INTEGER | 1 when the video is public |
| `source` | TEXT | the stage that published it |
| `published_at` | TEXT | ISO date |
| `payload` | TEXT | the full receipt JSON |

65 rows. The post-publish story starts here: `published_at` anchors
"day 0" for the metrics curve.

### `run_steps` — what the factory did

One row per pipeline run (one make, one harvest): what ran, what it
cost.

| Column | Type | Meaning |
|---|---|---|
| `run_id` | TEXT PK | e.g. `make-zh-2026-12-11T09-00-00.000Z-001` |
| `project` | TEXT | the project it produced |
| `stage` | TEXT | the pipeline stage (e.g. `backlog-auto`, `backlog-harvest`) |
| `status` | TEXT | `ok` or the failure |
| `actor`, `tool` | TEXT | who drove it |
| `created_at` | TEXT | ISO timestamp |
| `duration_ms` | INTEGER | |
| `provider`, `model` | TEXT | the LLM provider and model of the run |
| `tokens_input`, `tokens_output` | INTEGER | |
| `estimated_cost_usd` | REAL | the run's model spend |
| `payload` | TEXT | the full record (input/output files, error text) |

99 rows. Cost per project or per provider is
`sum(estimated_cost_usd)` grouped accordingly.

### `judge_runs` and `judge_rankings` — what the panel decided

`judge_runs`: one row per judging run.

| Column | Type | Meaning |
|---|---|---|
| `run_id` | TEXT PK | the cache file's stem, or the panel run's directory name |
| `schema` | TEXT | e.g. `backlog-judge/2` |
| `fingerprint` | TEXT | hash of the exact inputs (prompts, evidence rows); equal fingerprints mean the inputs were identical |
| `provider` | TEXT | the seats, `+`-joined |
| `created` | TEXT | |

17 rows.

`judge_rankings`: one row per (run, idea).

| Column | Type | Meaning |
|---|---|---|
| `run_id`, `idea_id` | TEXT PK | |
| `rank`, `score`, `eligible` | INTEGER | the run's verdict for that idea |
| `reason` | TEXT | why it ranked there |
| `panel` | TEXT | JSON: per-seat verdicts; a seat may carry `retells: [{slug, title, by, why}]` — published films this idea would re-tell |
| `payload` | TEXT | the row as JSON |

1,401 rows. The retells answer "which ideas are duplicates of films we
already made": join to `links`/`videos` on the slug's platform and id.

### `lessons` — what the factory learned

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PK | |
| `scope` | TEXT | what the lesson applies to |
| `statement` | TEXT | the lesson itself |
| `seen_count` | INTEGER | how often it re-appeared |
| `first_seen_at`, `last_seen_at` | TEXT | |
| `high_confidence` | INTEGER | |
| `payload` | TEXT | full record (`projects` it was seen in) |

6 rows.

### `idea_events` — the idea's timeline

| Column | Type | Meaning |
|---|---|---|
| `idea_id`, `stage`, `at` | TEXT PK | an event per stage transition |
| (no other columns) | | the story is in the payload's dates |

282 rows. For a richer timeline, read the dates inside `ideas.payload`
(`drafting_at`, `drafted_at`, `judged_at`) plus `links.published_at`.

### `meta`

| Column | Type | Meaning |
|---|---|---|
| `key` | TEXT PK | |
| `value` | TEXT NOT NULL | |

One row today: `backlog_yaml_sha256`, the digest of the two generated YAML
exports (`backlog.yaml` + `backlog-archive.yaml`) the database last wrote.

### `schema_version`

| Column | Type | Meaning |
|---|---|---|
| `version` | INTEGER NOT NULL | the schema's version; `3` today |

The website should read `schema_version` and refuse (unreadable) rather
than guess when it is higher than this document.

## Recipes

The queries the CLI itself runs (`video db stats`); the website can
reuse them directly.

**Ideas by status**

```sql
SELECT status, count(*) AS n FROM ideas
GROUP BY status ORDER BY n DESC;
```

**The channel's lanes, latest observation day** (the homepage table)

```sql
SELECT v.platform, coalesce(v.lane, '未分类') AS lane,
       count(*) AS films, sum(m.views) AS views,
       round(avg(m.views), 1) AS avg_views,
       round(avg(m.likes), 1) AS avg_likes,
       sum(v.is_short) AS shorts
FROM video_metrics m JOIN videos v
  ON v.platform = m.platform AND v.video_id = m.video_id
WHERE m.observed_at = (SELECT max(observed_at) FROM video_metrics)
GROUP BY v.platform, coalesce(v.lane, '未分类')
ORDER BY films DESC;
```

**Post-publish curve for one idea** (views since its video went out)

```sql
SELECT m.observed_at,
       m.views,
       cast(julianday(m.observed_at) - julianday(r.published_at) AS INT) AS day
FROM links l
JOIN publish_receipts r ON r.idea_id = l.idea_id AND r.lane = l.lane
JOIN video_metrics m ON m.platform = l.platform AND m.video_id = l.video_id
WHERE l.idea_id = :id
ORDER BY m.observed_at;
```

**Cost and reach per project**

```sql
SELECT rs.project,
       round(sum(rs.estimated_cost_usd), 2) AS cost_usd,
       count(*) AS runs
FROM run_steps rs
WHERE rs.project IS NOT NULL
GROUP BY rs.project;
```

**Provider spend**

```sql
SELECT provider, round(sum(estimated_cost_usd), 2) AS cost_usd,
       count(*) AS steps
FROM run_steps
WHERE provider IS NOT NULL
GROUP BY provider ORDER BY cost_usd DESC;
```

**Where production fails**

```sql
SELECT stage, status, count(*) AS n
FROM run_steps
WHERE status != 'ok'
GROUP BY stage, status ORDER BY n DESC;
```

**Ideas that would re-tell published films**

```sql
SELECT j.idea_id, j.score, j.panel
FROM judge_rankings j
WHERE j.panel LIKE '%"retells":[{%'
ORDER BY j.score DESC;
```

(Parses the retells out of the JSON in application code; SQLite's JSON
functions can do it too, but the LIKE keeps it portable.)

**An idea's page in one query set**

```sql
-- the idea
SELECT * FROM ideas WHERE id = :id;
-- its timeline
SELECT stage, at FROM idea_events WHERE idea_id = :id ORDER BY at;
-- where to watch it
SELECT lane, url, platform, video_id FROM links WHERE idea_id = :id ORDER BY lane;
-- how each video did since publication
SELECT v.platform, v.title, v.published_at,
       (SELECT views FROM video_metrics m
         WHERE m.platform = v.platform AND m.video_id = v.video_id
         ORDER BY observed_at DESC LIMIT 1) AS latest_views
FROM links l JOIN videos v
  ON v.platform = l.platform AND v.video_id = l.video_id
WHERE l.idea_id = :id;
```

## Caveats

- The `ideas` table is authoritative; every other table is a mirror of
  files on disk or of observations. `video db import` rebuilds them
  idempotently; if a source file is deleted, its rows go at the next
  import. Do not treat non-idea rows as permanent history.
- The idea pipeline is: `proposed → idea → drafting → drafted`, with
  `dropped` as an exit. `dropped` ideas keep their judge verdict and
  receipts; they are history, not garbage.
- `judge_rankings` keeps one row per (run, idea): two runs of the same
  idea are two rows. For "the current verdict" read
  `ideas.judge_score` instead.
- `video_metrics` is a snapshot per pull. The oldest observed day is
  2026-11-25; pulls before that do not exist, so curves start there.
- Bilibili and WeChat numbers include platform-specific counters
  (`coins`, `danmaku`); YouTube leaves them NULL. Compare within a
  platform.
- Costs (`estimated_cost_usd`) are model-spend estimates, not invoices.
- The backup channel's `assets/db/factory-<date>.db` is a byte copy; a
  build can treat it as immutable and cache it by date.
