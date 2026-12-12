import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { Command } from "commander";
import { canonicalLanguage } from "@video/draft";
import { listRuns, type RunRecord } from "@video/workflow";
import { makeProgress, type MakeProgress } from "@video/make";
import { findRepoRoot } from "./repo-root.js";
import { slugifyProjectName } from "./project-path.js";
import {
  isStaleDrafting,
  loadBacklogStore,
  NOVEL_GATES,
  novelGatesPending,
  readMakePartial,
  type BacklogEntry,
  type MakePartial,
} from "./backlog-store.js";
import {
  schedulerState,
  type BacklogScheduleOptions,
} from "./backlog-schedule.js";
import { PANEL_JUDGE_CACHE, readJudgeCache } from "./backlog-judge-cache.js";
import { publishLink } from "./backlog-auto.js";
import { MARK_FAIL, MARK_NOW } from "./ui.js";

/**
 * `video backlog status` — one screen answering: is anything running, did
 * anything fail, and where does each produced/in-flight idea stand, so a
 * human (or the next agent turn) knows exactly how to continue.
 *
 * Everything is DERIVED: the store, project artifacts and runs/ records —
 * nothing here writes.
 */

export interface BacklogStatusOptions {
  cwd?: string;
  /** TEST SEAMS passed through to the scheduler query. */
  plistDir?: string;
  runLaunchctl?: (args: string[]) => Promise<number>;
}

interface EntryProgress {
  entry: BacklogEntry;
  /** The operator closed it — no more work will be invested. */
  closed: boolean;
  /** Stage checklist for produced/in-flight ideas. A row can carry a
   *  third state — a make that got halfway is neither done nor
   *  untouched — plus a note saying how far it got. */
  stages: {
    label: string;
    done: boolean;
    mark?: string;
    note?: string;
    /** When the stage completed — from the run records. */
    at?: string | undefined;
    /** How long the stage took — from the run record. */
    durationMs?: number | undefined;
  }[];
  youtube: string[];
  /** Publish links: lane → URL. From the store's receipts first; for a
   *  legacy entry with the project still on disk, the upload receipts
   *  the lanes wrote count too. */
  links: { lane: string; url: string }[];
  /** The next command to run to move this entry forward. */
  next: string;
}

function readYouTubeReceipt(dir: string, ...segments: string[]) {
  const file = path.join(dir, "youtube", ...segments, "upload.json");
  try {
    const receipt = JSON.parse(readFileSync(file, "utf8")) as {
      videoId?: string;
      locale?: string;
      privacy?: string;
    };
    return receipt?.videoId ? receipt : undefined;
  } catch {
    return undefined;
  }
}

/** The journal for a project tree, read once per tree. */
function journalProgress(
  journal: Map<string, Promise<MakeProgress | undefined>>,
  root: string,
): Promise<MakeProgress | undefined> {
  const cached = journal.get(root);
  if (cached !== undefined) return cached;
  const reading = makeProgress(root);
  journal.set(root, reading);
  return reading;
}

/** The make row: done, or — when a run got halfway — how far it got
 *  and where it stopped.
 *
 *  Two sources, in this order: the STORE's partial receipt (synced to
 *  Cloudflare — what another operator sees) and the local journal (richer,
 *  but only on this machine). */
function makeRow(
  label: string,
  done: boolean,
  progress: MakeProgress | undefined,
  partial?: MakePartial,
): { label: string; done: boolean; mark?: string; note?: string } {
  if (done) return { label, done };
  const doneSteps = partial?.done ?? progress?.completed;
  const stopped = partial?.stopped ?? progress?.stoppedAt;
  if (doneSteps === undefined) return { label, done };
  return {
    label,
    done: false,
    mark: MARK_NOW,
    note:
      stopped === undefined
        ? `${doneSteps.length} 步完成`
        : `${doneSteps.length} 步完成 · 停在 ${stopped}`,
  };
}

async function entryProgress(
  repoRoot: string,
  entry: BacklogEntry,
  journal: Map<string, Promise<MakeProgress | undefined>>,
  treeCache: Map<string, Promise<RunRecord[]>>,
): Promise<EntryProgress> {
  const slug = entry.project ?? slugifyProjectName(entry.topic);
  const root = path.join(repoRoot, "projects", slug);
  // Records first (2026-12-06 operator mandate): every pipeline
  // operation stamps its stage into backlog.yaml and pushes it to
  // Cloudflare, so the store — not the projects/ tree — is the source of
  // truth. A deleted directory is never re-derived from disk: its record
  // stands, and what the record never saw stays undone.
  const record = entry.progress ?? {};
  const recorded = (stage: string) => typeof record[stage] === "string";
  const dirMissing = !existsSync(root);
  // The operator closed it — no more work will be invested, so the
  // checklist stops suggesting stages.
  const closed =
    entry.progress?.closed !== undefined ||
    (!dirMissing && existsSync(path.join(root, "closed")));
  /** A stage is done when the store says so; for entries whose project
   *  still exists, a pre-records artifact on disk counts too (legacy
   *  films rendered before receipts existed). */
  const done = (stage: string, onDisk: boolean): boolean =>
    dirMissing ? recorded(stage) : recorded(stage) || onDisk;
  const article = path.join(root, "article.md");
  const sourceLanguage = existsSync(article)
    ? canonicalLanguage(readFileSync(article, "utf8"))
    : (readYouTubeReceipt(root)?.locale ?? entry.lang);
  const source = /^en(?:-|$)/i.test(sourceLanguage ?? "") ? "en" : "zh";
  const target = source === "en" ? "zh" : "en";
  const targetLang = target === "en" ? "en-US" : "zh-CN";
  const localized = path.join(root, "l10n", targetLang);
  const roots = { [source]: root, [target]: localized };
  const rendered = (dir: string) =>
    existsSync(path.join(dir, "output", "final-mixed.mp4"));
  // A lane counts as made when the store says so, when the master is on
  // disk, OR when the journal says the run finished — a crashed make
  // leaves its per-step records behind, and those are proof the work
  // was done even though no receipt was stamped.
  const sourceProgress = await journalProgress(journal, root);
  const targetProgress = await journalProgress(journal, localized);
  const makeSource =
    done(`make-${source}`, rendered(root)) || sourceProgress?.finished === true;
  const makeTarget =
    done(`make-${target}`, rendered(localized)) ||
    targetProgress?.finished === true;
  const translate = done(
    `translate-${target}`,
    makeTarget || existsSync(path.join(localized, "article.md")),
  );
  const published = (dir: string) =>
    existsSync(path.join(dir, "bilibili", "bvid.txt"));
  /** YouTube upload receipt / vertical master / Shorts receipt — the
   *  on-disk half of the publish-yt / vertical / shorts stage markers. */
  const ytReceipt = (lang: "zh" | "en") =>
    existsSync(path.join(roots[lang]!, "youtube", "upload.json"));
  /** Published to YouTube: the upload receipt, OR a succeeded `youtube`
   *  run record. The upload does not always leave a receipt behind, and
   *  a film that was uploaded must not read as "not published". */
  const publishedToYoutube = async (lang: "zh" | "en"): Promise<boolean> => {
    if (ytReceipt(lang)) return true;
    const tree = await treeRecords(treeCache, roots[lang]!);
    return tree.some(
      (record) => record.stage === "youtube" && record.status === "succeeded",
    );
  };
  const verticalMaster = (lang: "zh" | "en") =>
    existsSync(
      path.join(roots[lang]!, "vertical", "output", "final-mixed.mp4"),
    );
  const shortsReceipt = (lang: "zh" | "en") =>
    existsSync(
      path.join(roots[lang]!, "vertical", "youtube", "short", "upload.json"),
    );
  const publishedZh = done("publish-zh", published(roots["zh"]!));
  const publishedEn = done("publish-en", published(roots["en"]!));
  // Novel gates (2026-12-07): a fiction adaptation stops between the
  // draft and any paid production until the human approvals are stamped.
  // Both gate rows always show for a novel — a stamped gate must stay
  // visible as ✓, not vanish from the checklist. The receipts live only
  // in the store — an approval has no on-disk artifact to fall back to.
  const novel = entry.kind === "novel";
  const gates = novelGatesPending(entry);
  const gateRows = NOVEL_GATES.map((stage) => ({
    label: stage,
    done: !gates.includes(stage),
  }));
  const features = {
    zh: dirMissing ? undefined : readYouTubeReceipt(roots["zh"]!),
    en: dirMissing ? undefined : readYouTubeReceipt(roots["en"]!),
  };
  const youtube = (["zh", "en"] as const).flatMap((lang) =>
    (
      [
        ["youtube", features[lang]],
        [
          "shorts",
          dirMissing ? undefined : readYouTubeReceipt(roots[lang]!, "short"),
        ],
      ] as const
    ).flatMap(([kind, receipt]) =>
      receipt ? [`${kind}-${lang} ${receipt.privacy ?? "uploaded"}`] : [],
    ),
  );
  // Publish links: the store's records win; a legacy entry with the tree
  // still on disk also shows what its lanes wrote. A deleted directory
  // contributes nothing — the record stands.
  const links: { lane: string; url: string }[] = [];
  const merged: Record<string, string> = {};
  if (!dirMissing) {
    for (const kind of [
      "bili-zh",
      "yt-zh",
      "douyin-zh",
      "wechat-zh",
    ] as const) {
      const url = publishLink(repoRoot, slug, kind);
      if (url !== null) merged[kind] = url;
    }
  }
  for (const [lane, url] of Object.entries(entry.links ?? {})) {
    merged[lane] = url;
  }
  for (const [lane, url] of Object.entries(merged)) {
    links.push({ lane, url });
  }
  // Each row carries WHEN it completed and how long it took — the run
  // records are the only place that knows. "How long has this been
  // sitting here" is the question a bare ✓ cannot answer.
  const verticalRoots = {
    zh: path.join(roots["zh"]!, "vertical"),
    en: path.join(roots["en"]!, "vertical"),
  };
  const stamp = async (
    root: string,
    stages: string[],
  ): Promise<{ at: string; durationMs?: number | undefined } | undefined> =>
    dirMissing ? undefined : stageStamp(treeCache, root, stages);
  const stages = [
    {
      label: `draft-${source}`,
      done: entry.status === "drafted" || (!dirMissing && existsSync(article)),
      ...(await stamp(root, [
        "draft",
        "draft-judge",
        "draft-research",
        "draft-audio-plan",
      ])),
    },
    ...(novel ? gateRows : []),
    {
      ...makeRow(
        `make-${source}`,
        makeSource,
        sourceProgress,
        readMakePartial(entry, source),
      ),
      ...(await stamp(root, ["make", "render", "audio-mix"])),
    },
    {
      label: `translate-${target}`,
      done: translate,
      ...(await stamp(localized, ["translate"])),
    },
    {
      ...makeRow(
        `make-${target}`,
        makeTarget,
        targetProgress,
        readMakePartial(entry, target),
      ),
      ...(await stamp(localized, ["make", "render", "audio-mix"])),
    },
    {
      label: "publish-zh",
      done: publishedZh,
      ...(await stamp(roots["zh"]!, ["bilibili", "douyin"])),
    },
    {
      label: "publish-yt-zh",
      done: done("publish-yt-zh", await publishedToYoutube("zh")),
      ...(await stamp(roots["zh"]!, ["youtube"])),
    },
    {
      label: "publish-yt-en",
      done: done("publish-yt-en", await publishedToYoutube("en")),
      ...(await stamp(roots["en"]!, ["youtube"])),
    },
    {
      label: "publish-en",
      done: publishedEn,
      ...(await stamp(roots["en"]!, ["bilibili", "douyin"])),
    },
    {
      label: "vertical-zh",
      done: done("vertical-zh", verticalMaster("zh")),
      ...(await stamp(verticalRoots.zh, ["make", "render"])),
    },
    {
      label: "vertical-en",
      done: done("vertical-en", verticalMaster("en")),
      ...(await stamp(verticalRoots.en, ["make", "render"])),
    },
    {
      label: "shorts-zh",
      done: done("shorts-zh", shortsReceipt("zh")),
      ...(await stamp(verticalRoots.zh, ["shorts"])),
    },
    {
      label: "shorts-en",
      done: done("shorts-en", shortsReceipt("en")),
      ...(await stamp(verticalRoots.en, ["shorts"])),
    },
  ];

  let next = "done — nothing to continue";
  if (closed) {
    next = "done — 已完结（不再投入）";
  } else if (dirMissing && entry.status === "drafted") {
    // The record stands; there is no tree to continue against. Say so
    // instead of advising a make that would fail on a missing project.
    next =
      `projects/${slug} 已删除 — 以 backlog 记录为准：重制请把 status 改回 idea 后 ` +
      `video draft --from-backlog ${entry.id}；放弃请 video backlog drop ${entry.id}`;
  } else if (gates.length > 0) {
    const gate = gates[0]!;
    next =
      gate === "script-review"
        ? `等待审批：逐节拍原文对照表交用户裁决 — 通过后 video backlog record ${slug} script-review`
        : gate === "characters"
          ? `等待审批：人物定妆 HTML 交用户裁决 — 通过后 video backlog record ${slug} characters`
          : `等待审批：分镜首帧 HTML 交用户裁决 — 通过后 video backlog record ${slug} storyboard-frames`;
  } else if (!makeSource) {
    next = `video make ${slug}`;
  } else if (!translate) {
    next = `video translate ${slug} ${targetLang}`;
  } else if (!makeTarget) {
    next = `video make ${slug} --lang ${targetLang}`;
  } else if (!publishedZh) {
    next = features.zh
      ? "upload the Chinese edition to Bilibili"
      : `upload by hand (bilibili: python3 scripts/bilibili-upload.py ${slug}; zhihu: 创作中心)`;
  } else if (!done("publish-yt-zh", await publishedToYoutube("zh"))) {
    next = `video youtube ${slug} --upload --privacy private`;
  } else if (!(await publishedToYoutube("en"))) {
    next = `video youtube ${slug}/l10n/${targetLang} --upload --privacy private`;
  } else if (!publishedEn) {
    next = features.en
      ? "upload the English edition to Bilibili"
      : "upload the English edition by hand (bilibili --standalone, then YouTube --upload)";
  } else if (!verticalMaster("zh")) {
    next = `video vertical ${slug}`;
  } else if (!verticalMaster("en")) {
    next = `video vertical ${slug}/l10n/${targetLang}`;
  } else if (!shortsReceipt("zh")) {
    next = `video shorts ${slug}/vertical --upload`;
  } else if (!shortsReceipt("en")) {
    next = `video shorts ${slug}/l10n/${targetLang}/vertical --upload`;
  }
  return { entry, closed, stages, youtube, links, next };
}

interface AutoRecord {
  file: string;
  mtime: number;
  status?: string | undefined;
  error?: string | undefined;
}

/** Newest backlog-auto run records (the tick log the launchd agent and
 *  manual runs write) — newest first, capped. */
function recentAutoRecords(repoRoot: string, cap: number): AutoRecord[] {
  const dir = path.join(repoRoot, "runs");
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    // per-run records only — backlog-auto-<date>.yaml is the launchd
    // stdout log (raw text, not a record)
    .filter((f) => /^backlog-auto-\d{4}-\d{2}-\d{2}T.*-\d{3}\.yaml$/.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      return { file: f, full, mtime: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, cap);
  const out: AutoRecord[] = [];
  for (const { file, full, mtime } of files) {
    try {
      const parsed = parseYaml(readFileSync(full, "utf8")) as {
        status?: string;
        error?: string;
      } | null;
      out.push({ file, mtime, status: parsed?.status, error: parsed?.error });
    } catch {
      // unreadable record — still worth listing by name
      out.push({ file, mtime });
    }
  }
  return out;
}

/** A run record that failed inside a project tree (manual make / translate /
 *  render runs — not the nightly tick log). */
interface ProjectFailure {
  /** Project label: the slug, or the subtree path for l10n/vertical runs. */
  project: string;
  stage: string;
  error: string;
  /** ISO timestamp — the newest-first sort key. */
  createdAt: string;
}

/** How far the last make got, per the per-step journal the pipeline
 *  writes under `projects/<slug>/runs/` (stage `make-<step>`).
 *
 *  A make that crashed after the images were generated left no receipt:
 *  the store only stamps `make-zh` when the WHOLE make succeeds, so the
 *  status used to say "not made" for a film whose scenes were already
 *  paid for. The journal is the evidence — it holds one record per
 *  step, rewritten with the step's outcome. */
/** The run records of a project tree, read once per tree. */
function treeRecords(
  cache: Map<string, Promise<RunRecord[]>>,
  root: string,
): Promise<RunRecord[]> {
  const cached = cache.get(root);
  if (cached !== undefined) return cached;
  const reading = listRuns(root).catch(() => [] as RunRecord[]);
  cache.set(root, reading);
  return reading;
}

/** When a stage completed, and how long it took — from the run records
 *  the pipeline writes under `runs/`. The operator's question is "how
 *  long has this been sitting here", and a bare ✓ cannot answer it. */
async function stageStamp(
  cache: Map<string, Promise<RunRecord[]>>,
  root: string,
  stages: string[],
): Promise<{ at: string; durationMs?: number | undefined } | undefined> {
  const records = await treeRecords(cache, root);
  const matching = records
    .filter((record) => stages.includes(record.stage))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const newest = matching[0];
  if (newest === undefined) return undefined;
  return { at: newest.created_at, durationMs: newest.duration_ms };
}

/** "08-08 09:48 · 2m13s" — when, and how long it took. */
function formatStamp(stamp: {
  at: string;
  durationMs?: number | undefined;
}): string {
  const when = new Date(stamp.at);
  const month = String(when.getMonth() + 1).padStart(2, "0");
  const day = String(when.getDate()).padStart(2, "0");
  const hours = String(when.getHours()).padStart(2, "0");
  const minutes = String(when.getMinutes()).padStart(2, "0");
  const date = `${month}-${day} ${hours}:${minutes}`;
  if (stamp.durationMs === undefined) return date;
  const seconds = Math.round(stamp.durationMs / 1000);
  if (seconds < 60) return `${date} · ${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) {
    return `${date} · ${mins}m${String(seconds % 60).padStart(2, "0")}s`;
  }
  return `${date} · ${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
}

/** Every project tree a backlog entry points at: the project root, its
 *  l10n/<lang>/ translations and their vertical/ cuts. */
function projectTreeRoots(repoRoot: string, entry: BacklogEntry): string[] {
  const slug = entry.project ?? slugifyProjectName(entry.topic);
  const root = path.join(repoRoot, "projects", slug);
  const roots = [root, path.join(root, "vertical")];
  const l10n = path.join(root, "l10n");
  let langs: string[] = [];
  try {
    langs = readdirSync(l10n, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    // no l10n tree (or unreadable) — the project root alone is the tree
  }
  for (const lang of langs) {
    const localized = path.join(l10n, lang);
    roots.push(localized);
    roots.push(path.join(localized, "vertical"));
  }
  return roots;
}

/** Newest failed run records across every project's trees — the manual
 *  `video make` / `translate` / `render` failures that the repo-root
 *  backlog-auto tick log never sees. Missing trees are skipped silently. */
async function recentProjectFailures(
  repoRoot: string,
  entries: BacklogEntry[],
): Promise<ProjectFailure[]> {
  const failures: ProjectFailure[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const root of projectTreeRoots(repoRoot, entry)) {
      if (seen.has(root)) continue;
      seen.add(root);
      let records: RunRecord[];
      try {
        records = await listRuns(root);
      } catch {
        // unreadable run dir — skip this tree, keep the others
        continue;
      }
      for (const record of records) {
        if (record.status !== "failed") continue;
        const rel = path.relative(path.join(repoRoot, "projects"), root);
        failures.push({
          project: rel.split(path.sep).join("/"),
          stage: record.stage,
          error: (record.error ?? "").trim() || "(no detail)",
          createdAt: record.created_at ?? "",
        });
      }
    }
  }
  return failures.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function runBacklogStatus(
  opts: BacklogStatusOptions,
): Promise<number> {
  const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
  console.log("backlog status");

  // 1. scheduler
  const sched = await schedulerState({
    kind: "auto",
    cwd: repoRoot,
    ...(opts.plistDir !== undefined ? { plistDir: opts.plistDir } : {}),
    ...(opts.runLaunchctl !== undefined
      ? { runLaunchctl: opts.runLaunchctl }
      : {}),
  });
  const schedLabel =
    sched.kind === "auto"
      ? "daily 01:00/11:00 auto-producer"
      : "weekly harvest";
  console.log(
    `scheduler: ${sched.installed ? `installed (${sched.loaded ? "loaded" : "NOT loaded"})` : "not installed"} — ${schedLabel}`,
  );

  // 2. live lock — a pid can die mid-pipeline (LLM stream cut, reboot),
  // leaving drafting + lock behind; say which it is, not just that the
  // file exists.
  const lockPath = path.join(repoRoot, "runs", "backlog-auto.lock");
  if (existsSync(lockPath)) {
    let lockLine = "auto run: unreadable lock — see runs/backlog-auto.lock";
    try {
      const raw = parseYaml(readFileSync(lockPath, "utf8")) as {
        pid?: number;
      } | null;
      const pid = raw?.pid;
      if (typeof pid !== "number") {
        lockLine = "auto run: lock present (no pid recorded)";
      } else {
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        lockLine = alive
          ? `auto run: RUNNING (pid ${pid})`
          : `auto run: owner pid ${pid} is DEAD — lock is stale; the next fire takes it over, or delete runs/backlog-auto.lock now`;
      }
    } catch {
      /* keep default line */
    }
    console.log(lockLine);
  } else {
    console.log("auto run: idle (no lock)");
  }

  let store;
  try {
    store = loadBacklogStore(repoRoot);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    return 1;
  }

  // 3. in-progress + produced-with-gaps entries
  const journal = new Map<string, Promise<MakeProgress | undefined>>();
  const treeCache = new Map<string, Promise<RunRecord[]>>();
  let inProgressCount = 0;
  let closedCount = 0;
  for (const entry of store.ideas) {
    if (entry.status === "drafting") {
      const stale = isStaleDrafting(entry);
      console.log(
        `⏳ in progress: ${entry.id} [drafting${stale ? ", STALE >24h" : ""}]` +
          (stale
            ? ` → resume the failed stage or \`video backlog reset ${entry.id}\``
            : ""),
      );
      inProgressCount++;
      continue;
    }
    if (entry.status !== "drafted") continue;
    const progress = await entryProgress(repoRoot, entry, journal, treeCache);
    if (progress.closed) {
      closedCount += 1;
      continue;
    }
    if (progress.stages.every((s) => s.done)) continue;
    const marks = progress.stages
      .map((s) => {
        const mark = s.done ? "✓" : (s.mark ?? "✗");
        const note =
          s.note === undefined && s.at === undefined
            ? ""
            : ` (${
                s.note === undefined
                  ? formatStamp({ at: s.at!, durationMs: s.durationMs })
                  : `${s.note}${s.at === undefined ? "" : ` · ${formatStamp({ at: s.at, durationMs: s.durationMs })}`}`
              })`;
        return `${s.label} ${mark}${note}`;
      })
      .join("  ");
    console.log(`⏳ in progress: ${progress.entry.id}  ${marks}`);
    if (progress.entry.defects?.length) {
      console.log(
        `   ⚠ defects: ${progress.entry.defects.join("；")}（video backlog record ${progress.entry.id} --defect-resolve <n> 清除）`,
      );
    }
    if (progress.entry.quality?.sfx === "mock") {
      console.log(
        `   ⚠ sfx: 静音占位（mock://）— 音效额度恢复后重跑 make 换真实音效`,
      );
    }
    if (progress.youtube.length > 0) {
      console.log(`   upload receipts: ${progress.youtube.join("  ")}`);
    }
    if (progress.links.length > 0) {
      console.log(
        `   links: ${progress.links.map((l) => `${l.lane} ${l.url}`).join("  ")}`,
      );
    }
    console.log(`   → continue: ${progress.next}`);
    inProgressCount++;
  }
  if (closedCount > 0) {
    console.log(
      `已完结（不再投入）：${closedCount} 个 — 重新打开请删除 projects/<slug>/closed 并 video backlog record <id>`,
    );
  }
  if (inProgressCount === 0) {
    console.log("in progress: nothing — every produced idea is complete");
  }

  // 4. failed runs (newest first, cap 5)
  const records = recentAutoRecords(repoRoot, 6);
  const failures = records.filter(
    (r) => r.status === "failed" || (r.error ?? "").includes("failed"),
  );
  if (failures.length > 0) {
    console.log("failed runs (newest first):");
    for (const r of failures.slice(0, 5)) {
      console.log(`  ✗ ${r.file} — ${r.error ?? "(no detail)"}`);
    }
  }
  const judgeFailure = readJudgeCache(repoRoot)?.failure;
  if (judgeFailure !== undefined) {
    console.log(
      `  ! latest judge failure: ${judgeFailure.message} — see runs/backlog-judge.yaml`,
    );
  }
  const panel = readJudgeCache(repoRoot, PANEL_JUDGE_CACHE);
  if (panel?.failure !== undefined) {
    console.log(`  ! latest panel judge failure: ${panel.failure.message}`);
  }
  // A ranking can be complete and still be one editor short — the pick it
  // produced was ranked by part of the panel.
  for (const { judge, reason } of panel?.degraded ?? []) {
    console.log(`  ! panel ranking ran without ${judge}: ${reason}`);
  }
  if (records.length > 0 && failures.length === 0) {
    const newest = records[0]!;
    console.log(
      `recent run: ${newest.status ?? "?"} — ${newest.error ?? "(clean)"}`,
    );
  }

  // 5. failed runs inside the project trees — manual make / translate /
  // render failures live in projects/<slug>/runs/, never in the
  // repo-root tick log the section above reads.
  const projectFailures = await recentProjectFailures(repoRoot, store.ideas);
  if (projectFailures.length > 0) {
    console.log("failed project runs (newest first):");
    for (const f of projectFailures.slice(0, 5)) {
      console.log(`  ${MARK_FAIL} ${f.project} · ${f.stage} — ${f.error}`);
    }
  }

  return 0;
}

export function addStatusCommand(backlog: Command): void {
  backlog
    .command("status")
    .description(
      "is anything running / failed / in progress — with the exact continue command (scheduler, live lock, per-entry stage checklist, failed runs)",
    )
    .option(
      "--cwd <dir>",
      "repo root (default: walk up to pnpm-workspace.yaml)",
    )
    .option("--plist-dir <dir>", "TEST SEAM: LaunchAgents dir override")
    .action(async (opts: { cwd?: string; plistDir?: string }) => {
      process.exitCode = await runBacklogStatus({
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        ...(opts.plistDir !== undefined ? { plistDir: opts.plistDir } : {}),
      });
    });
}
