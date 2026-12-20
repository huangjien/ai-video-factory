import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { curatedBgmDirectory, resolveBgmTag } from "@video/audio-assets";
import type { ParsedArticle } from "@video/draft";
import type { planStory, SceneImageRoute } from "@video/make";
import { findRepoRoot } from "./repo-root.js";

/** Why a shot is drawn by the model it is drawn by — the review sheet
 *  shows it so a mixed-model film is never a surprise. */
const ROUTE_REASON: Record<string, string> = {
  base: "常规",
  "multi-character": "多人同框",
  "key-shot": "关键镜头",
  escalated: "重画",
  override: "指定",
};

function escape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function music(root: string) {
  const config = path.join(root, "audio-config.yaml");
  if (!existsSync(config)) return "";
  const tag = (parse(readFileSync(config, "utf8")) as { bgm?: unknown } | null)
    ?.bgm;
  if (typeof tag !== "string" || !tag || /[\\/]/.test(tag)) return "";
  try {
    const track = resolveBgmTag({
      tag,
      projectDir: path.join(root, "assets", "audio-assets", "bgm"),
      curatedDir: curatedBgmDirectory(findRepoRoot(root)),
    });
    const src = path
      .relative(path.join(root, "review"), track.path)
      .split(path.sep)
      .map(encodeURIComponent)
      .join("/");
    return `<label>配乐试听 · ${escape(track.tag)}<audio controls preload="metadata" src="${src}"></audio></label>`;
  } catch {
    return `配乐未找到 · ${escape(tag)}`;
  }
}

export function storyHtml(
  root: string,
  article: ParsedArticle,
  shots: NonNullable<ReturnType<typeof planStory>>,
  proposal: boolean,
  routes?: readonly SceneImageRoute[],
) {
  const rows = shots
    .map(({ id, prompt, lines }, i) => {
      const frame = "assets/images/scene_" + (i + 1) + ".jpg";
      const caption = article.scenes[i]!.caption;
      const image =
        !proposal && existsSync(path.join(root, frame))
          ? `<img loading="lazy" src="../${frame}" alt="${escape(caption)}">`
          : "";
      const route = routes?.[i];
      const badge =
        route && route.reason !== "single"
          ? `<small class="model">${escape(route.provider)} · ${escape(ROUTE_REASON[route.reason] ?? route.reason)}</small>`
          : "";
      const text = lines
        .map(
          (l) =>
            `<p><b title="${escape(l.voice)}">${escape(l.speaker)} · ${escape(l.voice)}</b><br>${escape(l.text)}${l.pauseAfter ? ` <i>停 ${l.pauseAfter} 秒</i>` : ""}</p>`,
        )
        .join("");
      return `<article><h2>${i + 1}　${escape(caption)} <small>${escape(id)}</small>${badge}</h2>${image}<div>${escape(prompt)}</div>${text}</article>`;
    })
    .join("");
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>分镜与配音</title>
<style>body{margin:4vw auto;max-width:1120px;padding:0 4vw;background:#faf5eb;color:#282122;font:18px/1.65 serif}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,395px),1fr));gap:2em}article{border-top:1px solid #966641;min-width:0}div{white-space:pre-line;font-size:15px}img{width:100%}small,b,i{font:14px system-ui;color:#94442d}audio{display:block;width:min(100%,450px);margin:1em 0}article{overflow-wrap:anywhere}small.model{margin-left:.6em;padding:.1em .5em;border:1px solid #966641;border-radius:1em}</style>
<h1>${escape(article.title ?? article.frontmatter.project)}</h1><p>${proposal ? "候选方案 · 未写入稿件" : "当前稿件 · 图片为磁盘现有版本"} · ${shots.length} 镜</p>${music(root)}<main>${rows}</main></html>`;
}
