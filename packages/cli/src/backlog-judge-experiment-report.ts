import type { ExperimentRanking } from "./backlog-judge-experiment.js";

const statusLabels: Record<string, string> = {
  shortlist: "优先候选",
  revise: "待改题",
  duplicate: "疑似重复",
  verify: "核对重复",
};

const judgeNames = { google: "Gemini", openai: "OpenAI" } as const;
type Judge = keyof typeof judgeNames;
const judgeOrder: readonly Judge[] = ["google", "openai"];

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function renderExperimentReport(
  ranking: ExperimentRanking,
  models: { gemini: string; openai: string },
  created: string,
  missing: { judge: Judge; reason: string }[] = [],
): string {
  const rows = ranking
    .map((row) => {
      const label = row.stable ? "稳定前五" : statusLabels[row.status];
      // A judge that did not answer leaves no rating. Say so — a printed
      // 0.00 would read as a vote against the idea.
      const details = judgeOrder
        .map((judge) => {
          const rating = row[judge];
          return rating === undefined
            ? `<p class="missing">${judgeNames[judge]} · 未参与</p>`
            : `<p>${judgeNames[judge]} · 点开 ${rating.click.toFixed(2)} · 看下去 ${rating.retention.toFixed(2)} · 收获 ${rating.payoff.toFixed(2)} · 重复 ${(100 * rating.duplicate).toFixed(1)}%</p>`;
        })
        .join("");
      const ranks = row.ranks
        .map(({ rank }) => `<td>${rank ?? "—"}</td>`)
        .join("");
      return `<tr class="${row.stable ? "stable" : row.status}"><th scope="row"><details><summary>${escapeHtml(row.title)}</summary>${details}</details></th><td>${row.score.toFixed(3)}</td>${ranks}<td>${label}</td></tr>`;
    })
    .join("\n");
  const stableCount = ranking.filter((row) => row.stable).length;
  const shortlistCount = ranking.filter(
    (row) => row.status === "shortlist",
  ).length;
  const servedModels = judgeOrder
    .filter((judge) => !missing.some((gap) => gap.judge === judge))
    .map((judge) => models[judge === "google" ? "gemini" : "openai"])
    .filter((model) => model !== "")
    .map(escapeHtml)
    .join(" 和 ");
  const notices = missing
    .map(
      ({ judge, reason }) =>
        `<p class="warn">${judgeNames[judge]} 未参与评分：${escapeHtml(reason)}。本次各项只取应答评审一家的评分，重复判定也只看这一家。</p>`,
    )
    .join("\n");
  const method =
    missing.length === 0
      ? "优先候选须各项至少 1 分且两家重复概率均低于 80%。"
      : "优先候选须各项至少 1 分且应答评审的重复概率低于 80%。";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>视频选题加权实验</title>
<style>
:root{font:16px/1.6 system-ui,sans-serif;background:#f4f6ef;color:#1e2c25}
main{max-width:72rem;margin:auto;padding:clamp(.75rem,4vw,3rem)}
h1{font-size:clamp(1.85rem,5vw,3rem);margin:0} select{font:inherit}
.scroll{overflow:auto;margin-top:.6rem}table{width:100%;min-width:43rem;border-collapse:collapse;background:white}
th,td{text-align:left;padding:.5rem .7rem;border-bottom:1px solid #dce5da;vertical-align:top}
thead{background:#285144;color:white}tbody th{font-weight:550;width:48%}
td{font-variant-numeric:tabular-nums}summary{cursor:pointer}.stable{background:#e1eee1}
.missing{color:#6b6b70}.warn{color:#8a4b00}
</style></head><body><main>
<h1>视频选题加权实验</h1>
<p>${ranking.length} 条选题 · ${shortlistCount} 条优先候选 · ${stableCount} 条稳定前五</p>
<p>${servedModels} · ${escapeHtml(created)}</p>
${notices}
<p>单项取${missing.length === 0 ? "两家均分" : "应答评审的均分"}。主榜按点开 40%、看下去 30%、收获 30% 加权，满分 6 分。比较等权和收获占 40% 的排名，三套权重均进前五即标为稳定前五。${method}</p>
<label>显示范围 <select id="scope"><option value="stable">稳定前五</option><option value="shortlist">全部优先候选</option><option value="all">全部选题</option></select></label>
<div class="scroll"><table><thead><tr><th scope="col">选题</th><th scope="col">加权分</th><th scope="col">等权名次</th><th scope="col">主榜名次</th><th scope="col">收获优先名次</th><th scope="col">状态</th></tr></thead><tbody>${rows}</tbody></table></div>
<script>
const scope = document.querySelector('#scope');
const rows = [...document.querySelectorAll('tbody tr')];
function filter() {
  for (const row of rows) {
    row.hidden = scope.value !== 'all' && row.className !== 'stable'
      && row.className !== scope.value;
  }
}
scope.addEventListener('change', filter);
filter();
</script></main></body></html>`;
}
