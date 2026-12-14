import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  backlogDbPath,
  MIRROR_DIGEST_KEY,
  ideasCarryOrder,
  openBacklogDb,
  patchIdeas,
  pruneIdeas,
  readIdeas,
  readMeta,
  removeIdeas,
  upsertIdeas,
  type IdeaPatch,
} from "./backlog-db.js";
import {
  applyMerge,
  asMergeDocument,
  diffStore,
  type StoreIntent,
} from "./backlog-patch.js";
import path from "node:path";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import { slugifyProjectName } from "./project-path.js";

/**
 * `backlog.yaml` — the repo-root idea store (design:
 * docs/plans/2026-11-18-backlog-feature-design.md). The ONLY stored
 * state is this file; scores, ordering and stats are derived at read
 * time and never written back.
 */

export const BACKLOG_SCHEMA = "backlog/1";
export const BACKLOG_FILE = "backlog.yaml";

export type BacklogStatus =
  "proposed" | "idea" | "drafting" | "drafted" | "dropped";

export const BACKLOG_STATUSES: BacklogStatus[] = [
  "proposed",
  "idea",
  "drafting",
  "drafted",
  "dropped",
];

/** One platform upload, as the publisher recorded it: the short title,
 *  the body, the topics, the frame, the collection and the visibility.
 *  `links` keeps the URL — this keeps the rest of the publish record
 *  with the idea (2026-12-10: the WeChat Channels backfill — the
 *  backlog must say WHAT was published, not only where to find it). */
export interface PublishReceipt {
  /** Short title on the platform. */
  title: string;
  /** The post body. */
  description?: string;
  /** Hashtags / topics, in the order they were posted. */
  topics?: string[];
  durationSec?: number;
  width?: number;
  height?: number;
  /** The collection the post belongs to (WeChat Channels). */
  collection?: string;
  /** Visibility as the platform numbers it: 1 = everyone can see. */
  visible?: number;
  /** Where the post was published (e.g. the source video id). */
  source?: string;
  /** When it went live (ISO). */
  publishedAt?: string;
  /** The platform's own id for THIS post — the key that joins the
   *  publication to a row in `videos`. Only platforms whose link does
   *  not carry the id need it (wechat's link is a short share code);
   *  for the others the id is read from the link. */
  videoId?: string;
}

export interface BacklogEntry {
  /** Stable slug, never reused: `<yyyy-mm-dd>-<topic-slug>`. */
  id: string;
  topic: string;
  note?: string;
  /** Research anchors (people, places, systems) feeding the overlap scan. */
  anchors?: string[];
  /** Optional long-form context (brainstorm/research dump). Passed to the
   *  drafter as supplementary context via `--from-backlog`; no size cap. */
  content?: string;
  /** Draft target in seconds. Set it on a work to be adapted whole — a
   *  short story, a full-length essay — and `video draft --from-backlog`
   *  and the auto-producer draft to this length instead of the drafter's
   *  360-second default. An explicit `--duration` on the command line
   *  still wins. */
  duration?: number;
  status: BacklogStatus;
  /** Backfilled with the project slug once a draft succeeds. */
  project?: string;
  /** "manual" | "harvest:<relpath>" */
  source: string;
  /** yyyy-mm-dd */
  created: string;
  /** When the entry entered `drafting` — drives stale-drafting warnings. */
  drafting_at?: string;
  /** Why the idea was dropped (`video backlog drop --reason`). */
  drop_reason?: string;
  /** When the draft succeeded. */
  drafted_at?: string;
  lang?: "zh-CN" | "en-US";
  /** Adaptation kind. "novel" = a fiction adaptation (2026-12-07
   *  operator mandate): the pipeline stops for the human approval gates
   *  in NOVEL_GATES before any paid production. Stamped by `video backlog
   *  add --kind novel` / `video backlog record <target> --kind novel`;
   *  the auto-producer stops after the draft, and `video make` refuses to
   *  run while a gate receipt is missing. */
  kind?: "novel";
  /** Open visual/audio defects worth fixing when quota allows — appended
   *  by `video backlog record <target> --defect "…"`, resolved with
   *  --defect-resolve <n>. Rendered on `backlog status`. */
  defects?: string[];
  /** Output-quality markers the pipeline upserts after a successful make —
   *  unlike the write-once progress receipts these describe the CURRENT
   *  state and flip when a later make improves it (mock SFX → real). */
  quality?: {
    sfx?: "real" | "mock";
    voice?: "single" | "split";
    at?: string;
  };
  /** Publish links, keyed by lane (`bili-zh`, `yt-en`, `douyin-zh`, …).
   *  Stamped by the auto-producer's publish loop from the upload
   *  receipts; an existing link is never overwritten. */
  links?: Record<string, string>;
  /** What each lane's upload wrote, keyed by lane (`wechat-zh`,
   *  `yt-zh`, …). Stamped next to the link from the upload receipt. */
  publish?: Record<string, PublishReceipt>;
  /** Stage receipts the pipeline records on success — `make-zh`,
   *  `translate-en`, `publish-zh`, … → ISO timestamp. `backlog status`
   *  reads these instead of probing the projects/ tree, so a deleted
   *  project directory cannot change what the store says (2026-12-06:
   *  the operator mandate — the store is the source of truth). */
  progress?: Record<string, string>;
  /** The panel judge's verdict, stamped by `video backlog judge`. An
   *  entry with a score is never re-judged — the panel only ranks the
   *  unjudged ones (`video backlog judge --refresh` clears the scores
   *  first). Score 1–100, higher is better (mean panel place inverted);
   *  `rank` is the place in that judge run's own ordering. */
  judge?: {
    score: number;
    rank: number;
    eligible: boolean;
    judged_at: string;
  };
}

export interface BacklogStore {
  schema: string;
  ideas: BacklogEntry[];
}

export function backlogPath(repoRoot: string): string {
  return path.join(repoRoot, BACKLOG_FILE);
}

/** The harvester files a keyword-overlap advisory into a note under this
 *  marker (backlog-harvest.ts). It is bookkeeping about the catalogue —
 *  shingle hits, not the idea — so nothing that reads a note as the idea
 *  (the drafter, the judge, the page) carries it along. */
export const OVERLAP_ADVISORY = "⚠ possible overlap:";

/** The note in the idea's own words: everything before the harvester's
 *  overlap advisory, with the " — " that introduced it. "" when the entry
 *  has no note, or nothing but the advisory. */
export function noteWithoutOverlap(note: string | undefined): string {
  if (note === undefined) return "";
  const advisory = note.indexOf(OVERLAP_ADVISORY);
  if (advisory < 0) return note.trim();
  return note
    .slice(0, advisory)
    .replace(/\s*—\s*$/, "")
    .trim();
}

/**
 * Load the store. A MISSING file reads as empty (read verbs report
 * nothing; write verbs init). A CORRUPT file throws with path + parser
 * message — it is never silently rewritten (design: fail fast).
 *
 * The database mirror (`data/factory.db`, phase 1b) sits behind this:
 * when the file has not moved, the database answers; when the file HAS
 * moved — a hand edit, or an import — the file wins and the database
 * catches up. A hand edit must never disappear, so the file is never
 * overwritten by a stale mirror.
 */
export function loadBacklogStore(repoRoot: string): BacklogStore {
  const file = backlogPath(repoRoot);
  if (!existsSync(file)) {
    return remember({ schema: BACKLOG_SCHEMA, ideas: [] }, undefined);
  }
  const text = readFileSync(file, "utf8");
  return remember(readThroughMirror(repoRoot, file, text), fileDigest(text));
}

/** What the writer saw when it loaded the store. The store object is
 *  the key: a writer mutates the store in place and saves that same
 *  object, so the object it holds is the only place the "before" state
 *  can live. */
interface Baseline {
  /** the file's digest when the writer loaded it — the file has not
   *  moved when the digest still matches */
  digest: string | undefined;
  /** the entries as they were then */
  entries: BacklogEntry[];
}

const baselines = new WeakMap<BacklogStore, Baseline>();

/** Remember what the writer saw, so the save can say what it changed. */
function remember(
  store: BacklogStore,
  digest: string | undefined,
): BacklogStore {
  baselines.set(store, { digest, entries: structuredClone(store.ideas) });
  return store;
}

/** The file as the store — parsed and validated, with no mirror in the
 *  way. `video db verify` compares the database against exactly this. */
export function readBacklogFile(repoRoot: string): BacklogStore {
  const file = backlogPath(repoRoot);
  if (!existsSync(file)) return { schema: BACKLOG_SCHEMA, ideas: [] };
  return parseBacklogFile(file, readFileSync(file, "utf8"));
}

/** The YAML as the store — parsed and validated. */
function parseBacklogFile(file: string, text: string): BacklogStore {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    throw new Error(`${file} is malformed: ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(
      `${file} is malformed: expected a YAML mapping at top level`,
    );
  }
  const store = parsed as Partial<BacklogStore>;
  if (store.schema !== BACKLOG_SCHEMA) {
    throw new Error(
      `${file}: unsupported schema ${String(store.schema)} (expected ${BACKLOG_SCHEMA})`,
    );
  }
  if (store.ideas !== undefined && !Array.isArray(store.ideas)) {
    throw new Error(`${file} is malformed: "ideas" must be a list`);
  }
  const ideas = (store.ideas ?? []).map((raw, index): BacklogEntry => {
    const e = raw as Partial<BacklogEntry>;
    if (typeof e.id !== "string" || e.id === "") {
      throw new Error(`${file} is malformed: ideas[${index}] has no id`);
    }
    if (typeof e.topic !== "string" || e.topic.trim() === "") {
      throw new Error(
        `${file} is malformed: ideas[${index}] (${e.id}) has no topic`,
      );
    }
    if (!BACKLOG_STATUSES.includes(e.status as BacklogStatus)) {
      throw new Error(
        `${file} is malformed: ideas[${index}] (${e.id}) has unknown status ${String(e.status)}` +
          ` — expected one of ${BACKLOG_STATUSES.join("|")}`,
      );
    }
    return { ...(e as BacklogEntry), status: e.status as BacklogStatus };
  });
  return { schema: BACKLOG_SCHEMA, ideas };
}

function fileDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The mirror, when there is one. No database yet means no mirror: the
 *  YAML-only behaviour the repo has always had. A database that cannot
 *  be opened is reported and skipped — in this phase the FILE is still
 *  the source, so a broken mirror must not stop the pipeline. */
function openMirror(repoRoot: string): DatabaseSync | undefined {
  if (!existsSync(backlogDbPath(repoRoot))) return undefined;
  try {
    return openBacklogDb(repoRoot);
  } catch (err) {
    console.error(
      `! backlog database mirror unavailable: ${(err as Error).message}`,
    );
    return undefined;
  }
}

/** Serve the store from the database when the file has not moved; when
 *  it has, the file wins and the database catches up. */
function readThroughMirror(
  repoRoot: string,
  file: string,
  text: string,
): BacklogStore {
  const db = openMirror(repoRoot);
  if (db === undefined) return parseBacklogFile(file, text);
  try {
    const digest = fileDigest(text);
    try {
      // Only a previously validated snapshot can have this digest.
      db.exec("BEGIN");
      try {
        if (readMeta(db, MIRROR_DIGEST_KEY) === digest && ideasCarryOrder(db)) {
          return { schema: BACKLOG_SCHEMA, ideas: readIdeas(db) };
        }
      } finally {
        db.exec("COMMIT");
      }
    } catch (err) {
      console.error(
        `! backlog database mirror could not be read: ${(err as Error).message}`,
      );
      return parseBacklogFile(file, text);
    }
    const store = parseBacklogFile(file, text);
    try {
      upsertIdeas(db, store.ideas, digest);
    } catch (err) {
      console.error(
        `! backlog database mirror not updated: ${(err as Error).message}`,
      );
    }
    return store;
  } finally {
    db.close();
  }
}

function titleKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export interface CompletedProject {
  slug: string;
  /** The article's H1; "" when the project has no article.md. */
  title: string;
}

/** Every project that is a finished film — a rendered master or a
 *  publish record — with its article title. Films come in editions
 *  (landscape, Shorts, languages), so several slugs can share a title. */
export function completedProjects(repoRoot: string): CompletedProject[] {
  const projectsDir = path.join(repoRoot, "projects");
  if (!existsSync(projectsDir)) return [];
  const out: CompletedProject[] = [];
  for (const dir of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const project = path.join(projectsDir, dir.name);
    if (
      !existsSync(path.join(project, "output", "final-mixed.mp4")) &&
      !existsSync(path.join(project, "PUBLISHED.md"))
    )
      continue;
    const article = path.join(project, "article.md");
    out.push({
      slug: dir.name,
      title: existsSync(article)
        ? (readFileSync(article, "utf8").match(/^# ([^\r\n]+)$/m)?.[1] ?? "")
        : "",
    });
  }
  return out;
}

/** Resolve stale open entries for candidate selection without rewriting the store. */
export function loadBacklogForJudging(repoRoot: string): BacklogStore {
  const store = loadBacklogStore(repoRoot);
  const completed = new Set<string>();
  const byTitle = new Map<string, Set<string>>();
  for (const { slug, title } of completedProjects(repoRoot)) {
    completed.add(slug);
    for (const name of [slug, title]) {
      const key = titleKey(name);
      if (!key) continue;
      const matches = byTitle.get(key) ?? new Set<string>();
      matches.add(slug);
      byTitle.set(key, matches);
    }
  }
  return {
    ...store,
    ideas: store.ideas.map((entry) => {
      if (entry.status !== "idea" && entry.status !== "proposed") return entry;
      if (entry.project) {
        return completed.has(entry.project)
          ? { ...entry, status: "drafted" }
          : entry;
      }
      const headline = entry.topic.split(/[:：]/u, 1)[0]!;
      const work = headline.match(
        /《([^》]+)》\s*([\p{Script=Latin}\p{N} .’'&-]*)$/u,
      );
      const aliases = work ? [work[2]!, work[1]!] : [entry.topic, headline];
      for (const alias of aliases) {
        const matches = byTitle.get(titleKey(alias));
        if (matches?.size !== 1) continue;
        return { ...entry, status: "drafted", project: [...matches][0]! };
      }
      return entry;
    }),
  };
}

/** Write the store back. Callers own the read-modify-write cycle
 *  (single-user convention, last writer wins — same as state.yaml).
 *
 *  The write says what the writer CHANGED, not what it happens to hold:
 *  the store it holds is the store as it was when it loaded, plus its
 *  own edits, and writing that whole copy would drop a field another
 *  writer changed in between. So the write lands on the file's current
 *  content — field by field — and two writers that changed different
 *  fields of the same entry both survive. The same field is still
 *  last writer wins: the later write says what that field is now.
 *
 *  The file is still the source in this phase; the database mirror is
 *  written beside it. A mirror failure is reported, never swallowed and
 *  never allowed to break the write path — the file is what the commands
 *  read, and `video db verify` shows the drift. */
export function saveBacklogStore(repoRoot: string, store: BacklogStore): void {
  const file = backlogPath(repoRoot);
  const baseline = baselines.get(store);
  if (baseline === undefined || !existsSync(file)) {
    // Nobody loaded this store, or the file is gone: the store in hand
    // is the whole truth, and it is written as it is.
    const text = yamlStringify(store) + "\n";
    writeFileSync(file, text, "utf8");
    writeWholeStore(repoRoot, store);
    remember(store, fileDigest(text));
    return;
  }
  const intent = diffStore(baseline.entries, store.ideas);
  // The file has not moved since the writer loaded it: the store in
  // hand IS the file plus this writer's changes, and it is written as
  // it is — the same bytes as before, byte for byte. When it HAS moved,
  // the write lands on the file's current content, so a change another
  // writer made to a different field survives.
  const moved = fileDigest(readFileSync(file, "utf8")) !== baseline.digest;
  const merged = moved ? mergeIntoFile(file, intent) : store;
  const text = yamlStringify(merged) + "\n";
  writeFileSync(file, text, "utf8");
  writeMirrorPatch(repoRoot, intent, merged);
  remember(store, fileDigest(text));
}

/** The file as it stands now, with this writer's changes merged onto it.
 *  An entry the file no longer has stays gone; an entry this writer
 *  added is appended. */
function mergeIntoFile(
  file: string,
  intent: StoreIntent<BacklogEntry>,
): BacklogStore {
  const onDisk = parseBacklogFile(file, readFileSync(file, "utf8"));
  const removed = new Set(intent.removed);
  const merged: BacklogEntry[] = [];
  for (const entry of onDisk.ideas) {
    if (removed.has(entry.id)) continue;
    const fields = intent.changed.get(entry.id);
    if (fields === undefined) {
      merged.push(entry);
      continue;
    }
    const patched = structuredClone(entry);
    applyMerge(patched as unknown as Record<string, unknown>, fields);
    merged.push(patched);
  }
  for (const entry of intent.added) {
    if (merged.some((present) => present.id === entry.id)) continue;
    merged.push(structuredClone(entry));
  }
  return { schema: BACKLOG_SCHEMA, ideas: merged };
}

/** Put this writer's changes into the mirror — field by field, so a
 *  change another writer made to a different field of the same entry
 *  survives there too. */
function writeMirrorPatch(
  repoRoot: string,
  intent: StoreIntent<BacklogEntry>,
  merged: BacklogStore,
): void {
  const db = openMirror(repoRoot);
  if (db === undefined) return;
  try {
    const ordinals = new Map(
      merged.ideas.map((entry, index) => [entry.id, index]),
    );
    const patches: IdeaPatch[] = [];
    for (const [id, fields] of intent.changed) {
      const ordinal = ordinals.get(id);
      // The file dropped this entry in the meantime: the file won.
      if (ordinal === undefined) continue;
      patches.push({ id, fields, ordinal });
    }
    for (const entry of intent.added) {
      // An entry this writer added is in the merged file by construction.
      patches.push({
        id: entry.id,
        fields: asMergeDocument(entry as unknown as Record<string, unknown>),
        ordinal: ordinals.get(entry.id)!,
      });
    }
    patchIdeas(db, patches);
    removeIdeas(db, intent.removed);
    pruneIdeas(db, new Set(merged.ideas.map((entry) => entry.id)));
  } catch (err) {
    console.error(
      `! backlog database mirror not updated: ${(err as Error).message}`,
    );
  } finally {
    db.close();
  }
}

/** Put the whole store into the mirror — the store in hand is the whole
 *  truth, because nobody loaded it or the file is gone. */
function writeWholeStore(repoRoot: string, store: BacklogStore): void {
  const db = openMirror(repoRoot);
  if (db === undefined) return;
  try {
    upsertIdeas(db, store.ideas);
  } catch (err) {
    console.error(
      `! backlog database mirror not updated: ${(err as Error).message}`,
    );
  } finally {
    db.close();
  }
}

/** Stamp publish links on the entry whose project slug matches. Only
 *  keys not recorded yet are written — a re-upload never moves the live
 *  URL. No entry carries that project → false, nothing written.
 *  The caller syncs to Cloudflare afterwards, same as recordProgress. */
export function recordLinks(
  repoRoot: string,
  project: string,
  links: Record<string, string>,
): boolean {
  const store = loadBacklogStore(repoRoot);
  const entry = store.ideas.find((candidate) => candidate.project === project);
  if (entry === undefined) return false;
  entry.links ??= {};
  let changed = false;
  for (const [key, url] of Object.entries(links)) {
    if (url === "" || entry.links[key] !== undefined) continue;
    entry.links[key] = url;
    changed = true;
  }
  if (changed) saveBacklogStore(repoRoot, store);
  return changed;
}

/** Stamp a publish receipt on the entry — matched by project slug or
 *  entry id. Write-once per lane, like the links: a later upload never
 *  overwrites the record of what the audience already sees. */
export function recordPublish(
  repoRoot: string,
  target: string,
  lane: string,
  receipt: PublishReceipt,
): boolean {
  const store = loadBacklogStore(repoRoot);
  const entry = store.ideas.find(
    (candidate) => candidate.project === target || candidate.id === target,
  );
  if (entry === undefined) return false;
  entry.publish ??= {};
  if (entry.publish[lane] !== undefined) return false;
  entry.publish[lane] = receipt;
  saveBacklogStore(repoRoot, store);
  return true;
}

/** The approval gates a novel adaptation must clear before any paid
 *  production, in order: the script-vs-original comparison first (it can
 *  still rewrite the article for free), then the character designs, then
 *  the storyboard first/last frames. */
export const NOVEL_GATES = [
  "script-review",
  "characters",
  "storyboard-frames",
] as const;

/** Gate receipts not yet stamped on a novel entry, in gate order. A
 *  non-novel entry has no gates. */
export function novelGatesPending(entry: BacklogEntry): string[] {
  if (entry.kind !== "novel") return [];
  return NOVEL_GATES.filter(
    (stage) => typeof entry.progress?.[stage] !== "string",
  );
}

/** Stamp stage receipts on the entry whose project slug — or entry id —
 *  matches (the gates stamp pre-draft entries that have no project yet).
 *  Only stages not recorded yet are written — the FIRST completion keeps
 *  its timestamp. No entry carries that project (a film made outside the
 *  backlog, `video draft <topic>`) → false, nothing written.
 *
 *  The caller syncs the store to Cloudflare afterwards (backlog-cloud);
 *  recording and syncing are deliberately separate so tests and offline
 *  runs can record without a network. */
export function recordProgress(
  repoRoot: string,
  project: string,
  stages: string[],
  now = new Date().toISOString(),
): boolean {
  const store = loadBacklogStore(repoRoot);
  const entry = store.ideas.find(
    (candidate) => candidate.project === project || candidate.id === project,
  );
  if (entry === undefined) return false;
  entry.progress ??= {};
  let changed = false;
  for (const stage of stages) {
    if (entry.progress[stage] !== undefined) continue;
    entry.progress[stage] = now;
    changed = true;
  }
  if (changed) saveBacklogStore(repoRoot, store);
  return changed;
}

/** Upsert the CURRENT-state quality markers on the entry whose project
 *  slug matches. Unlike the write-once progress receipts these describe
 *  the state as of NOW — a later make that re-synthesizes real SFX flips
 *  sfx from "mock" to "real". Fields left undefined keep their value.
 *  No entry carries that project → false, nothing written. */
export function recordQuality(
  repoRoot: string,
  project: string,
  patch: { sfx?: "real" | "mock"; voice?: "single" | "split" },
  now = new Date().toISOString(),
): boolean {
  const store = loadBacklogStore(repoRoot);
  const entry = store.ideas.find(
    (candidate) => candidate.project === project || candidate.id === project,
  );
  if (entry === undefined) return false;
  entry.quality = {
    ...entry.quality,
    ...patch,
    at: now,
  };
  saveBacklogStore(repoRoot, store);
  return true;
}

/** How far the last make got, stamped on the entry.
 *
 *  The per-step journal is local to one machine; the STORE is what
 *  syncs to Cloudflare, so it is what another operator sees. A make
 *  that crashed after the images were generated left no receipt at all
 *  (the whole-make receipt only lands on success), so the second
 *  machine read "not made" for a film whose scenes were already paid
 *  for. This carries the partial state: the steps that completed and
 *  the one that stopped the run.
 *
 *  It is a CURRENT-state field, not a write-once receipt — a re-run
 *  replaces it. */
export interface MakePartial {
  /** The steps that completed, in pipeline order. */
  done: string[];
  /** The step the run stopped in — the first that failed. */
  stopped?: string;
  /** When the run started. */
  at?: string;
}

/** Stamp (or replace) the partial make state on an entry. */
export function recordMakePartial(
  repoRoot: string,
  project: string,
  lane: string,
  partial: MakePartial,
  now = new Date().toISOString(),
): boolean {
  const store = loadBacklogStore(repoRoot);
  const entry = store.ideas.find(
    (candidate) => candidate.project === project || candidate.id === project,
  );
  if (entry === undefined) return false;
  entry.progress ??= {};
  entry.progress[`make-${lane}.partial`] = JSON.stringify({
    ...partial,
    at: partial.at ?? now,
  });
  saveBacklogStore(repoRoot, store);
  return true;
}

/** The partial make state stamped on an entry, if any. */
export function readMakePartial(
  entry: BacklogEntry,
  lane: string,
): MakePartial | undefined {
  const raw = entry.progress?.[`make-${lane}.partial`];
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw) as MakePartial;
    return Array.isArray(parsed.done) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The open entry with the highest judge score — the pick the
 *  auto-producer makes straight from the store, without asking the panel
 *  again (an entry with a score is never re-judged). */
export function topJudgeScored(store: BacklogStore): BacklogEntry | undefined {
  return store.ideas
    .filter(
      (entry) =>
        (entry.status === "idea" || entry.status === "proposed") &&
        entry.judge !== undefined,
    )
    .sort(
      (a, b) => b.judge!.score - a.judge!.score || a.id.localeCompare(b.id),
    )[0];
}

/** The pick among entries the panel marked eligible — a retell/duplicate
 *  verdict parks an idea, but a lower-scoring eligible idea must still be
 *  picked over it (a duplicate can out-rank every real idea, because the
 *  score is a within-run rank, not an absolute judgement). */
export function topEligibleScored(
  store: BacklogStore,
): BacklogEntry | undefined {
  return store.ideas
    .filter(
      (entry) =>
        (entry.status === "idea" || entry.status === "proposed") &&
        entry.judge !== undefined &&
        entry.judge.eligible !== false,
    )
    .sort(
      (a, b) => b.judge!.score - a.judge!.score || a.id.localeCompare(b.id),
    )[0];
}

/** True when open, scored entries exist but every one of them was judged
 *  a retell or duplicate — the backlog is empty of producible ideas. */
export function hasScoredEntries(store: BacklogStore): boolean {
  return store.ideas.some(
    (entry) =>
      (entry.status === "idea" || entry.status === "proposed") &&
      entry.judge !== undefined,
  );
}

/** The entries a judge run may still score: open ideas (idea/proposed)
 *  that carry no judge score yet. An entry with a score is never
 *  re-computed — `video backlog judge` ranks only these, and the
 *  fingerprints and cache validity of every judge reader follow the same
 *  set (2026-12-06 operator mandate). */
export function judgeableEntries(store: BacklogStore): BacklogEntry[] {
  return store.ideas.filter(
    (entry) =>
      (entry.status === "idea" || entry.status === "proposed") &&
      entry.judge === undefined,
  );
}

/** Guarantee the file exists before a write verb mutates it. */
export function initBacklogStore(repoRoot: string): BacklogStore {
  const store = loadBacklogStore(repoRoot);
  if (!existsSync(backlogPath(repoRoot))) saveBacklogStore(repoRoot, store);
  return store;
}

export function loadBacklogEntry(
  repoRoot: string,
  id: string,
): BacklogEntry | undefined {
  return loadBacklogStore(repoRoot).ideas.find((e) => e.id === id);
}

/** `<yyyy-mm-dd>-<slug>`, deduped with -2/-3 suffixes; ids never reused. */
export function nextBacklogId(
  topic: string,
  ideas: BacklogEntry[],
  today: string,
): string {
  const base = `${today}-${slugifyProjectName(topic)}`;
  const taken = new Set(ideas.map((e) => e.id));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const TRANSITIONS: Record<BacklogStatus, BacklogStatus[]> = {
  proposed: ["idea", "dropped"],
  idea: ["drafting", "dropped"],
  drafting: ["drafted", "dropped"],
  drafted: [],
  dropped: [],
};

export function canTransition(
  from: BacklogStatus,
  to: BacklogStatus,
  viaReset = false,
): boolean {
  if (viaReset && from === "drafting" && to === "idea") return true;
  return TRANSITIONS[from].includes(to);
}

/** Throw a readable error instead of returning a flag — callers are CLI
 *  verbs that want to print why the transition is illegal. */
export function assertTransition(
  entry: BacklogEntry,
  to: BacklogStatus,
  viaReset = false,
): void {
  if (!canTransition(entry.status, to, viaReset)) {
    throw new Error(
      `cannot move "${entry.id}" ${entry.status} → ${to}` +
        (viaReset
          ? ""
          : ` — legal from ${entry.status}: ${TRANSITIONS[entry.status].join("|") || "(none)"}`),
    );
  }
}

const STALE_DRAFTING_MS = 24 * 60 * 60 * 1000;

/** A crash mid `draft --from-backlog` leaves `drafting` behind. Older
 *  than a day = almost certainly stale; verbs warn and `reset` is the
 *  manual escape. */
export function isStaleDrafting(
  entry: BacklogEntry,
  now = Date.now(),
): boolean {
  if (entry.status !== "drafting" || entry.drafting_at === undefined)
    return false;
  const started = Date.parse(entry.drafting_at);
  return Number.isFinite(started) && now - started > STALE_DRAFTING_MS;
}
