import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  loadBacklogForJudging,
  noteWithoutOverlap,
  type BacklogEntry,
  type BacklogStatus,
  type BacklogStore,
} from "./backlog-store.js";
import {
  JUDGE_CACHE_FILENAME,
  PANEL_JUDGE_CACHE,
  readJudgeCache,
  type JudgeDegradation,
  type PanelCard,
} from "./backlog-judge-cache.js";

export const BACKLOG_HTML_FILENAME = "backlog.html";

const statusLabels: Record<BacklogStatus, string> = {
  proposed: "待审",
  idea: "入选",
  drafting: "在写",
  drafted: "已成片",
  dropped: "已放弃",
};

/** Unjudged ideas keep a fixed order by pool state — the pool itself is
 *  the reading order for everything the panel has not seen. */
const unscoredOrder: Record<BacklogStatus, number> = {
  idea: 0,
  proposed: 1,
  drafting: 2,
  drafted: 3,
  dropped: 4,
};

/** The panel's seats, in the order the page gives them a column. */
const EDITORS = ["gemini", "openai"] as const;
const editorLabels: Record<(typeof EDITORS)[number], string> = {
  gemini: "Gemini",
  openai: "OpenAI",
};
const flagOrder: Record<PanelCard["status"], number> = {
  open: 0,
  verify: 1,
  duplicate: 2,
};

export interface BacklogHtmlJudgeRow {
  rank: number;
  reason: string;
  panel?: PanelCard;
}

export interface BacklogHtmlJudge {
  /** "panel" — the two-editor judge: each editor's place and the films
   *  an idea was said to re-tell. "legacy" — the older single-list judge:
   *  rank and reason only. "none" — no judge result on disk. */
  source: "panel" | "legacy" | "none";
  created?: string;
  provider?: string;
  degraded?: JudgeDegradation[];
  rows: Map<string, BacklogHtmlJudgeRow>;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A hand-edited cache must not be able to put NaN into the page. A card
 *  that does not hold every number is no card: the idea keeps its rank
 *  and loses the breakdown. */
function readPanelCard(raw: unknown): PanelCard | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const row = raw as Record<string, unknown>;
  const panel = row["panel"];
  if (
    typeof panel !== "object" ||
    panel === null ||
    Object.values(panel).some((place) => !isNumber(place))
  ) {
    return undefined;
  }
  const status = row["status"];
  if (status !== "open" && status !== "verify" && status !== "duplicate") {
    return undefined;
  }
  if (typeof row["stable"] !== "boolean") return undefined;
  const retells = Array.isArray(row["retells"])
    ? row["retells"].flatMap((film) => {
        if (typeof film !== "object" || film === null) return [];
        const { slug, title, by, why } = film as Record<string, unknown>;
        if (typeof slug !== "string" || typeof title !== "string") return [];
        return [
          {
            slug,
            title,
            by: Array.isArray(by)
              ? by.filter((b) => typeof b === "string")
              : [],
            why: typeof why === "string" ? why : "",
          },
        ];
      })
    : undefined;
  const absolute = readAbsolute(row["absolute"]);
  return {
    panel: panel as Record<string, number>,
    stable: row["stable"],
    status,
    ...(retells !== undefined && retells.length > 0 ? { retells } : {}),
    ...(absolute !== undefined ? { absolute } : {}),
  };
}

/** Read the objective-score block an editor stamped next to the places.
 *  A partial block loses the breakdown, same rule as the card itself. */
function readAbsolute(
  raw: unknown,
): { mean: number; by: Record<string, number>; spread: number } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const row = raw as Record<string, unknown>;
  const mean = row["mean"];
  const spread = row["spread"];
  const by = row["by"];
  if (
    typeof mean !== "number" ||
    !Number.isFinite(mean) ||
    typeof spread !== "number" ||
    !Number.isFinite(spread) ||
    typeof by !== "object" ||
    by === null ||
    Object.values(by).some((v) => typeof v !== "number")
  ) {
    return undefined;
  }
  return {
    mean,
    spread,
    by: by as Record<string, number>,
  };
}

/** The judge result to show. The panel snapshot wins when there is one:
 *  it carries each editor's place. The legacy list is the fallback — it
 *  ranks ideas, but says nothing about why. */
export function readBacklogJudge(repoRoot: string): BacklogHtmlJudge {
  const panel = readJudgeCache(repoRoot, PANEL_JUDGE_CACHE);
  if (panel?.ranking && panel.ranking.length > 0) {
    const rows = new Map<string, BacklogHtmlJudgeRow>();
    for (const row of panel.ranking) {
      const card = readPanelCard(row.panel);
      rows.set(row.id, {
        rank: row.rank,
        reason: row.reason,
        ...(card !== undefined ? { panel: card } : {}),
      });
    }
    return {
      source: "panel",
      created: panel.created,
      provider: panel.provider,
      degraded: panel.degraded ?? [],
      rows,
    };
  }
  const legacy = readJudgeCache(repoRoot, JUDGE_CACHE_FILENAME);
  if (legacy?.ranking && legacy.ranking.length > 0) {
    const rows = new Map<string, BacklogHtmlJudgeRow>();
    for (const row of legacy.ranking) {
      rows.set(row.id, { rank: row.rank, reason: row.reason });
    }
    return {
      source: "legacy",
      created: legacy.created,
      provider: legacy.provider,
      degraded: legacy.degraded ?? [],
      rows,
    };
  }
  return { source: "none", rows: new Map() };
}

interface HtmlRow {
  id: string;
  topic: string;
  note?: string;
  anchors?: string[];
  status: BacklogStatus;
  source: string;
  created: string;
  judge?: BacklogHtmlJudgeRow;
}

/** The page lists the OPEN ideas only. A finished or dropped idea is not
 *  something to pick next; the page says how many it left out. */
function pageRows(store: BacklogStore, judge: BacklogHtmlJudge): HtmlRow[] {
  return store.ideas
    .filter((idea) => idea.status !== "drafted" && idea.status !== "dropped")
    .map((idea) => {
      const judgeRow = judge.rows.get(idea.id);
      const note = noteWithoutOverlap(idea.note);
      return {
        id: idea.id,
        topic: idea.topic,
        ...(note !== "" ? { note } : {}),
        ...(idea.anchors !== undefined ? { anchors: idea.anchors } : {}),
        status: idea.status,
        source: idea.source,
        created: idea.created,
        ...(judgeRow !== undefined ? { judge: judgeRow } : {}),
      };
    });
}

function meanPlace(card: PanelCard): number {
  const places = Object.values(card.panel);
  return places.reduce((sum, place) => sum + place, 0) / places.length;
}

/** Panel-judged ideas first — the open ones by mean place, then the ones
 *  some editors matched to a finished film, then the ones every editor
 *  did — then the legacy list, then everything unjudged by pool state. */
function sortRows(rows: HtmlRow[]): HtmlRow[] {
  return [...rows].sort((a, b) => {
    const ac = a.judge?.panel;
    const bc = b.judge?.panel;
    if ((ac !== undefined) !== (bc !== undefined))
      return ac !== undefined ? -1 : 1;
    if (ac !== undefined && bc !== undefined) {
      const flag = flagOrder[ac.status] - flagOrder[bc.status];
      if (flag !== 0) return flag;
      const am = meanPlace(ac);
      const bm = meanPlace(bc);
      if (am !== bm) return am - bm;
    }
    const ar = a.judge?.rank;
    const br = b.judge?.rank;
    if (ar !== undefined && br !== undefined && ar !== br) return ar - br;
    if ((ar !== undefined) !== (br !== undefined))
      return ar !== undefined ? -1 : 1;
    const order = unscoredOrder[a.status] - unscoredOrder[b.status];
    if (order !== 0) return order;
    if (a.created !== b.created) return a.created < b.created ? 1 : -1;
    return a.id.localeCompare(b.id);
  });
}

/** The objective-score cell: the mean, and a loud marker when the two
 *  editors disagreed by more than 20 — that idea's number is soft. */
function absoluteCell(card: PanelCard | undefined): string {
  const absolute = card?.absolute;
  if (absolute === undefined) return '<td class="muted">—</td>';
  const score = Math.round(absolute.mean);
  const warn =
    absolute.spread > 20
      ? `<span class="muted small" title="两评委分差 ${absolute.spread}">⚠</span>`
      : "";
  return `<td class="num">${score}${warn}</td>`;
}

function placeCell(place: number | undefined): string {
  return place === undefined
    ? '<td class="muted">—</td>'
    : `<td class="num">${place}</td>`;
}

function judgeCell(row: HtmlRow): string {
  const judge = row.judge;
  if (judge === undefined) return '<td class="muted">—</td>';
  const card = judge.panel;
  if (card === undefined) return `<td>第 ${judge.rank} 名</td>`;
  if (card.status === "open") {
    return card.stable
      ? '<td class="stable">稳定前五</td>'
      : '<td class="muted">—</td>';
  }
  const films = (card.retells ?? [])
    .map((film) => `《${escapeHtml(film.title)}》`)
    .join("、");
  return `<td class="${card.status}">${card.status === "duplicate" ? "重复" : "核对重复"} → ${films}</td>`;
}

function formatMean(mean: number): string {
  return Number.isInteger(mean) ? String(mean) : mean.toFixed(1);
}

export function renderBacklogHtml(
  store: BacklogStore,
  judge: BacklogHtmlJudge,
  generatedAt = new Date().toISOString(),
): string {
  const rows = sortRows(pageRows(store, judge));
  const judged = rows.filter((row) => row.judge !== undefined);
  const carded = rows.flatMap((row) =>
    row.judge?.panel !== undefined ? [row.judge.panel] : [],
  );
  const count = (status: PanelCard["status"]): number =>
    carded.filter((card) => card.status === status).length;
  const body = rows
    .map((row) => {
      const card = row.judge?.panel;
      const editorLines = EDITORS.flatMap((editor) => {
        const place = card?.panel[editor];
        if (card === undefined || place === undefined) return [];
        const retell = card.retells?.find((film) => film.by.includes(editor));
        const verdict =
          retell === undefined
            ? `第 ${place} 名`
            : `重讲《${escapeHtml(retell.title)}》${
                retell.why === undefined ? "" : ` — ${escapeHtml(retell.why)}`
              }`;
        return [`<p>${editorLabels[editor]} · ${verdict}</p>`];
      }).join("");
      const note =
        row.note !== undefined && row.note !== ""
          ? `<p class="note">${escapeHtml(row.note)}</p>`
          : "";
      const anchors =
        row.anchors !== undefined && row.anchors.length > 0
          ? `<p class="anchors">${row.anchors.map((anchor) => `<span>${escapeHtml(anchor)}</span>`).join("")}</p>`
          : "";
      const detail =
        note !== "" || anchors !== "" || editorLines !== ""
          ? `<details><summary>${escapeHtml(row.topic)}</summary>${note}${anchors}${editorLines}</details>`
          : escapeHtml(row.topic);
      const reason =
        row.judge?.reason !== undefined && row.judge.reason !== ""
          ? `<br><span class="muted small">${escapeHtml(row.judge.reason)}</span>`
          : "";
      const mean = card === undefined ? "" : formatMean(meanPlace(card));
      return `<tr data-status="${row.status}" data-flag="${card?.status ?? "unjudged"}" data-stable="${card?.stable === true ? "yes" : "no"}">
<th scope="row">${row.judge !== undefined ? row.judge.rank : '<span class="muted">—</span>'}</th>
<td>${detail}${reason}</td>
${mean === "" ? '<td class="muted">—</td>' : `<td class="num">${mean}</td>`}
${absoluteCell(card)}
${placeCell(card?.panel.gemini)}
${placeCell(card?.panel.openai)}
${judgeCell(row)}
<td>${escapeHtml(statusLabels[row.status])}</td>
<td class="muted small">${escapeHtml(row.source)}</td>
<td class="muted small">${escapeHtml(row.created)}</td>
</tr>`;
    })
    .join("\n");
  const editors = (judge.provider ?? "")
    .split("+")
    .map((name) => editorLabels[name as (typeof EDITORS)[number]] ?? name)
    .join(" + ");
  const judgeLine =
    judge.source === "none"
      ? "尚无评审结果 — 排序只按池内状态。跑一次 <code>video backlog judge</code> 即按名次排。"
      : judge.source === "legacy"
        ? `legacy judge ${escapeHtml(judge.provider ?? "")} · ${escapeHtml(judge.created ?? "")} · 单榜名次`
        : `评审 ${escapeHtml(editors)} · ${escapeHtml(judge.created ?? "")} · 每位编辑各排一次全序，名次取平均；稳定前五 = 每位编辑都排进前五；重复 = 每位编辑都指出它重讲了一部已发布视频`;
  const notices = (judge.degraded ?? [])
    .map(
      ({ judge: name, reason }) =>
        `<p class="warn">${escapeHtml(editorLabels[name as (typeof EDITORS)[number]] ?? name)} 未参与评审：${escapeHtml(reason)}。本次名次只取应答编辑一家的。</p>`,
    )
    .join("\n");
  const leftOut = store.ideas.filter(
    (idea: BacklogEntry) =>
      idea.status === "drafted" || idea.status === "dropped",
  );
  const leftOutLine =
    leftOut.length === 0
      ? ""
      : ` · 已成片 ${leftOut.filter((idea) => idea.status === "drafted").length}、已放弃 ${leftOut.filter((idea) => idea.status === "dropped").length}，不列出`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>选题池 · 评审名次</title>
<style>
:root{font:16px/1.6 system-ui,sans-serif;background:#f4f6ef;color:#1e2c25}
main{max-width:88rem;margin:auto;padding:clamp(.75rem,4vw,3rem)}
h1{font-size:clamp(1.85rem,5vw,3rem);margin:0 0 .4rem}
.meta{color:#4b5a51;margin:.2rem 0}
.controls{display:flex;gap:.6rem;flex-wrap:wrap;align-items:center;margin:1rem 0 .6rem}
select,input{font:inherit;padding:.35rem .5rem;border:1px solid #b9c8bb;border-radius:.3rem;background:#fff}
.scroll{overflow:auto}table{width:100%;min-width:68rem;border-collapse:collapse;background:#fff}
th,td{text-align:left;padding:.45rem .6rem;border-bottom:1px solid #dce5da;vertical-align:top}
thead{background:#285144;color:#fff}thead th{font-weight:550;position:sticky;top:0;white-space:nowrap}
tbody th{font-weight:400;width:3.5rem;color:#4b5a51}
.num{font-variant-numeric:tabular-nums;white-space:nowrap}
.muted{color:#6b6b70}.small{font-size:.85em}
.note{margin:.3rem 0 0;color:#33443b}
.anchors{margin:.3rem 0 0}.anchors span{display:inline-block;background:#e6efe6;border-radius:.2rem;padding:0 .35rem;margin:0 .25rem .25rem 0;font-size:.85em}
details summary{cursor:pointer}
tr.stable{background:#e6f0e6}td.stable{white-space:nowrap}tr.duplicate{background:#f6ece7}tr.verify{background:#fbf3e2}
.warn{color:#8a4b00}
</style></head><body><main>
<h1>选题池 · 评审名次</h1>
<p class="meta">${rows.length} 条待选 · 已评审 ${judged.length}（稳定前五 ${carded.filter((card) => card.stable).length}）· 未评审 ${rows.length - judged.length} · 重复 ${count("duplicate")} · 核对重复 ${count("verify")}</p>
<p class="meta">${judgeLine}</p>
<p class="meta">生成于 ${escapeHtml(generatedAt)} · 数据源 backlog.yaml${leftOutLine}</p>
${notices}
<div class="controls">
<label>范围 <select id="scope">
<option value="open" selected>待选</option>
<option value="all">全部待评</option>
<option value="stable">稳定前五</option>
<option value="verify">核对重复</option>
<option value="duplicate">重复</option>
<option value="unjudged">未评审</option>
<option value="idea">入选</option>
<option value="proposed">待审</option>
<option value="drafting">在写</option>
</select></label>
<label>搜索 <input id="q" type="search" placeholder="标题关键词"></label>
</div>
<div class="scroll"><table><thead><tr>
<th scope="col">名次</th><th scope="col">选题</th><th scope="col">平均名次</th><th scope="col">客观分</th>
<th scope="col">Gemini</th><th scope="col">OpenAI</th>
<th scope="col">判定</th><th scope="col">池状态</th>
<th scope="col">来源</th><th scope="col">日期</th>
</tr></thead><tbody>${body}</tbody></table></div>
<script>
const scope = document.querySelector('#scope');
const q = document.querySelector('#q');
const rows = [...document.querySelectorAll('tbody tr')];
function shown(row) {
  const s = scope.value;
  const flag = row.dataset.flag;
  if (s === 'open') return flag !== 'verify' && flag !== 'duplicate';
  if (s === 'all') return true;
  if (s === 'stable') return row.dataset.stable === 'yes';
  if (s === 'verify' || s === 'duplicate' || s === 'unjudged') return flag === s;
  return row.dataset.status === s;
}
function filter() {
  const term = q.value.trim().toLowerCase();
  for (const row of rows) {
    const byTerm = term === '' || row.textContent.toLowerCase().includes(term);
    row.hidden = !(shown(row) && byTerm);
  }
}
scope.addEventListener('change', filter);
q.addEventListener('input', filter);
filter();
</script></main></body></html>`;
}

/** Write the backlog page. Returns the path so a caller can report it. */
export function writeBacklogHtml(repoRoot: string): {
  path: string;
  /** Open ideas on the page. */
  ideas: number;
  /** Of those, the ones the judge on disk has a row for. */
  scored: number;
} {
  const store = loadBacklogForJudging(repoRoot);
  const judge = readBacklogJudge(repoRoot);
  const rows = pageRows(store, judge);
  const html = renderBacklogHtml(store, judge);
  const target = path.join(repoRoot, BACKLOG_HTML_FILENAME);
  writeFileSync(target, html, "utf8");
  return {
    path: target,
    ideas: rows.length,
    scored: rows.filter((row) => row.judge !== undefined).length,
  };
}

/** Regenerate the backlog page after a pool mutation — best effort.
 *
 *  The page mirrors the pool, so a mutation that changes the pool must
 *  not leave the page showing the old one: it used to be regenerated
 *  only by `video backlog html`, the judge panel and the score command,
 *  which meant every add/approve/drop/record/reset — and the nightly
 *  auto-producer — left it stale.
 *
 *  A failure here must never fail the mutation that triggered it: the
 *  STORE is the source of truth, the page is derived. So the error is
 *  reported and swallowed. */
export function regenerateBacklogPage(repoRoot: string): void {
  try {
    writeBacklogHtml(repoRoot);
  } catch (err) {
    console.error(`! backlog page not regenerated: ${(err as Error).message}`);
  }
}
