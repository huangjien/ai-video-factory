# Project Lifecycle

## 默认四版本交付

除非用户另有说明，每个主题默认交付四个版本：中文横屏完整版、中文竖屏 Shorts、英文横屏完整版、英文竖屏 Shorts。先完成中文横屏主片，再从定稿翻译英文并制作英文横屏；中英文竖屏版分别从各自语言的横屏定稿改编，保留主张、关键证据和结论，按 150 秒编排，交付成片最多 180 秒。横屏完整版按内容需要讲清前因后果、论据和利弊，不为满足时长压缩观点。竖屏必须使用原生 9:16 构图，不裁切横屏画面。

### 长度规格（2026-12-21 数据，docs/analytics/2026-12-21-report.md）

- YouTube 主片：2-4 分钟（0.5 播放/天中位、完播 24%）或 10 分钟以上深读（0.6/天）；**避开 4-10 分钟死区**（0.1-0.2/天、完播 15%，全场最差长度段）。
- B 站版本：4-10 分钟（4-6min 3.7/天、6-10min 2.3/天）；2-4min 在 B 站只有 0.1/天，不按 YouTube 长度投 B 站。
- 竖屏 Shorts：目标 ≤60 秒（YouTube 完播 47%）；1-3min 完播 25%、3min+ 16%。Hook 类短片优先压进 60 秒。

### 默认发布到 YouTube

发布时直接上传中文完整版、英文完整版、中文 Short 和英文 Short，四支默认设为私有。中文完整版同步投稿 B 站时，也照常上传 YouTube，无需再次确认。

### 发布收尾：回执入账 → 清理项目目录（2026-12-13）

所有发布渠道完成（YouTube/Shorts 回执、bilibili BV、视频号短链）后，发布流程的最后一步是清理，不再保留本地 master：

1. 核对 backlog 条目已含全部 lanes 的回执与链接。2026-12-06 之前生产的老项目没有自动回执：先手工补 `project:` 关联和 `links:`（实例：公主与美洲狮 bili BV11TCyztEqA / yt 7KApCH1iTSw / 视频号 AQG10yuBr），records-first —— 记录先立住，目录才许删。
2. `video backlog sync` 确认已推 Cloudflare（新 sha256）。
3. 删除 `projects/<id>/`（rm -rf 整目录；多个项目逐个删）。重传场景（如知乎）从公开渠道下载原片，文案从 backlog 回执的标题/简介/话题取，不依赖本地文件。

### 小说改编先过两道审批门（2026-12-07）

小说等虚构叙事作品在付费素材生产（角色参考、关键帧、H3 take、配音、渲染）前必须停下等用户审批，顺序固定：

1. **脚本对照原文** — article 通过评审后，逐节拍产出「原文节拍 → 改编处理 → 保留/弱化/缺失」对照表交用户裁决；通过后 `video backlog record <project> script-review`。
2. **人物定型** — 定妆参考图与候选音色的人物 HTML 交用户审批；通过后 `video backlog record <project> characters`。

回执写在 backlog.yaml 的 `progress`；`video backlog status` 对 `kind: novel` 条目显示两道闸门的 ✓/✗ 和继续命令。`video make` 缺回执即拒（exit 2，未产生花费）；backlog auto 对 `kind: novel` 条目起草后即停（run 记录 `awaiting-approval`），不进入渲染和发布。小说条目入库时用 `video backlog add "<topic>" --kind novel` 标记，已入库的用 `video backlog record <id> --kind novel` 补标。

### 有素材的故事片先按镜头准备，再剪辑

用户要求手动起草时，按[手动起草的两次 HTML 审批](manual-draft-approvals.md)先审人物定妆，再审分镜首帧（每镜一帧）。两次审批均通过后开始粗剪；footage 生成（`video make-footage`）必须由用户显式调用（2026-12-11 费用要求），批处理不自动走 footage。

用 `video clips` 从定稿 storyboard 和文章建立镜头清单，补齐每镜的范围、
参考帧和验收条件。关键动作生成独立 take；静态信息可用水彩插镜或缓推。
登记或验收素材后，用 `video clips --compile` 交给 `video edit` 试剪。
有动作占位的版本用 `--compile --animatic` 供看片。见[镜头生成与剪辑设计](../../../../docs/footage-editing-design.md)。

## 2. Major commands

Minimal API (v0.3.9+ recommended) — two commands do the whole pipeline:

```bash
video draft "<topic>"   # LLM writes article.md + audio-config.yaml + derived storyboard.yaml
                        # quality gate: an LLM judge scores 8 dimensions × 24 indicators on a
                        # 0-100 weighted scale (bar: 90 = grade A; Critical risk flags fail
                        # regardless of score); below-bar drafts are regenerated with the
                        # judge's feedback (default 8 attempts, top-scoring candidate wins
                        # even if nothing passed; a judge failure degrades to accepting the
                        # draft unreviewed) → article-review.yaml sidecar. Implementation:
                        # packages/draft/src/article-review.ts (runScoredDraft).
                        # Flags: --no-review, --min-score <n>, --max-attempts <n>, --candidates <n> (parallel best-of-N; default auto: 2 for duration >= 240 s, else 1);
                        #         --ask/--no-ask (agent questions, §2.6), --bgm <tag|none>
                        # Generator pool (2026-11-21): the article (and the storyboard
                        # derived from it) is written by a RANDOM pick of openai|gemini|glm|deepseek —
                        # whichever hold a key — so no two films fail the same way. The
                        # JUDGE stays minimax, so the grader never reads its own prose.
                        # 2026-12-20: deepseek（deepseek-flash，按量人民币计费）入池，research 回退位也交给它。
                        # --model <provider> pins one; --model auto asks for the pool.
                        # A pool-picked generator falls back to another pool member.
video make <project>    # TTS → audio assets → render scenes → mix → final-mixed.mp4
```

### The draft stage leaves a run record per model call

`video draft` used to write no run record at all — a 94-minute draft left
nothing but the article, and the time could only be reconstructed from file
mtimes. Now every model call writes one:

| File                           | What it records                               |
| ------------------------------ | --------------------------------------------- |
| `runs/draft-*.yaml`            | the generation call                           |
| `runs/draft-judge-*.yaml`      | the scoring call (often a different provider) |
| `runs/draft-audio-plan-*.yaml` | the audio plan call                           |

Each carries the serving `provider`, the `model`, the `tokens`, a real
`duration_ms` (not the `0` the other stages still write), and a `telemetry`
block: `requests`, `streams`, `headers_timeout_retries`,
`reasoning_tokens`.

`headers_timeout_retries > 0` means the client threw a request away and
re-issued it — the failure mode that used to double every long call. On a
healthy run it is 0: `packages/llm/src/http.ts` gives the shared undici pool
a 40-minute header wait, so a slow completion is no longer killed at 300 s
and started over. `LLM_HTTP_TIMEOUT_MS` shortens that ceiling if you want a
faster failure.

`reasoning_tokens` is the other half of the story: on a reasoning model the
hidden thinking is usually most of the output. The **judge** asks for none
(MiniMax-M3 then skips thinking entirely — measured: 31,916 output tokens /
161 s → 1,692 tokens / 9.5 s for the same scorecard), and the **draft keeps
its** — without it the article comes out half-length.

Full command set:

| Command                                                                | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video new <id>`                                                       | Scaffold `projects/<id>/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `video draft <topic>`                                                  | Generate `article.md` + `audio-config.yaml` + derived `storyboard.yaml` (LLM)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `video script <topic>`                                                 | Narration script only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `video storyboard <topic>`                                             | VDSL storyboard only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `video audio-plan <project>`                                           | Voice / BGM / SFX plan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `video audio <project>`                                                | TTS narration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `video audio-asset <project>`                                          | BGM + SFX                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `video make <project>`                                                 | Full render: TTS → assets → scenes → mix → `final-mixed.mp4`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `video translate <project> <lang>`                                     | Translate the article into `l10n/<lang>/` — same pictures, new narration. Both zh-CN and en-US use target-language speech guidance. A final rewrite uses the original narration to preserve meaning and voice. The validated translation is the fallback if polishing fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `video preview <project>`                                              | Fast preview render                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `video review <project>`                                               | LLM review (content / visual / technical)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `video revise <project>`                                               | Apply the review's findings as a targeted article edit (no full rewrite)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `video approve [stage] <project>`                                      | Approve a stage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `video reject <project> <reason>`                                      | Reject current stage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `video final <project>`                                                | Final mixed MP4 with narration + BGM + SFX                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `video validate <storyboard.yaml>`                                     | VDSL schema check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `video status [project]`                                               | Pipeline state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `video thumbnail <project>`                                            | YouTube thumbnail (MiniMax image) — auto-branded: 朱红 canvas border + top-left mascot badge via `scripts/thumbnail-brand.py` + `brand.yaml` `brand.thumbnail` (configurable: colors, widths, diameter)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video shorts <project>`                                               | Shorts package from the final master (default: the whole film — hook through payoff; `--duration N` cuts a scene-aligned teaser; `--provider minimax` generates an AI teaser from thumbnail + shorts-hook; `--upload` publishes the clip to YouTube as a private Short — the default publish step, never ask before running it). Aspect-aware — a landscape master is shown whole over a blurred vertical backdrop; a vertical master is kept whole (remux) or trimmed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `video vertical <project>`                                             | Derives a native 1080×1920 edition from the landscape article. When its target or summed scene durations exceed 180 s, adapts the script to a 150 s target. Checks the rendered `vertical/output/final-mixed.mp4` against the 180 s limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `video youtube <project>`                                              | Title / description / chapters / shorts hook; `--upload` publishes final-mixed.mp4 + thumbnail directly (OAuth: `video youtube --auth` once, then `--privacy private\|unlisted\|public`, default private)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `video douyin <project>`                                               | 抖音 (Douyin) submission metadata: title / 文案 / ≤5 话题 / cover prompt → `douyin/package.yaml` + `CHECKLIST.md`, PLUS a vertical 1080×1920 cut of the film at `douyin/video.mp4` (`--cut-mode inset` = blurred backdrop, nothing cropped — the default; `--cut-mode crop` = fills the screen, loses ~43% of the width). `--upload` publishes through the official 开放平台 API and needs `client_key`/`client_secret` in `~/.config/secrets/douyin-client-secret.json` + `DOUYIN_ACCESS_TOKEN` in `~/.config/secrets/ai.env`; without them it stops at the packaging and writes the manual checklist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video bilibili <project>`                                             | Bilibili submission metadata: title / 简介 / ≤10 tags / suggested 分区 / cover prompt → `bilibili/package.yaml` + `CHECKLIST.md`. Never hard-fails: a bad model response degrades to a deterministic package with a warning. **Upload is automated**: `python3 scripts/bilibili-upload.py <project>` (stream_gears + cookie login at `~/.config/secrets/biliup-cookies.json`, ~30-day expiry → `--login` re-scans the QR; `--dry-run` prints the submission fields; 分区 tid mapping built in, `--tid` overrides). Verified 2026-11-04: 军种与兵种的组织文化 → BV1EExQ6GEUj in 36 s. Optional EN submissions: package with `video bilibili projects/<id>/l10n/en-US` and upload in Bilibili Creator Center.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `video visuals <project>`                                              | v0.8: generate scene images + contact sheet for review (gate off by default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `video research <topic>`                                               | Facts + sources + claims package (feeds draft)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `video motion <project>`                                               | Per-scene animation timelines (agent + heuristics)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `video mix <project>`                                                  | ffmpeg mix only (BGM + narration + SFX)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video edit <project>`                                                 | Cut existing clips with FFmpeg using the storyboard or an edit decision list. Review rendered previews locally or with opt-in Gemini motion review, then export a chosen revision. See [Edit existing footage](../../../../docs/USAGE.md#edit-existing-footage).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `video qa <project>`                                                   | Render report + contact sheet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `video scene <project> list/restore/approve`                           | Per-scene version store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video excalidraw <project>`                                           | `.excalidraw` asset → animated SVG                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `video studio <project>`                                               | Remotion Studio live-preview workspace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `video theme [name]`                                                   | Palette inspector (list / one / resolve project)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `video character [list \| approve <id> <style> <version> --by <name>]` | Character bible: list the characters and their per-style reference sheets, or promote a candidate to the official sheet (stamps the reviewer, supersedes the previous one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `video learn <project>`                                                | Human-review learning loop (`--ask`/`--answer`/`--status`/`--propose`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `video backlog add/list/approve/drop/reset`                            | Idea store at repo-root `backlog.yaml` (`add` runs an overlap preflight vs `projects/<id>/article.md`, `--force` overrules). `add --duration <seconds>` stores a draft target on the entry so a work to be adapted whole (a short story) is drafted at full length by `--from-backlog` and by auto, instead of the 360-second default. `add --kind novel`（或 `record <id> --kind novel`）marks a fiction adaptation for the two approval gates. `record <target> [stages...]` stamps stage receipts by hand — the novel gates `script-review`（原文对照通过）/ `characters`（人物定妆通过）are how an agent-side approval reaches the store; gate stamps on a non-novel entry are refused, and the first stamp's timestamp always wins. `record <id> --project <slug> --status drafted` reconciles a film produced outside the backlog: the slug must name a real `projects/` dir, and only an open entry may be reconciled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `video backlog harvest`                                                | Two passes, both landing as `proposed` (a human approves every idea). The DOCUMENT pass extracts topics from `docs/plans/` + `learnings/` (dedup; overlap hits flag the note, approve decides; `--dry-run` writes nothing) and, when an analytics report exists, orders its candidates by the channel's own numbers — the document still decides what is possible, the evidence decides the order and the `why`. The DEMAND pass asks the other question — which lanes the audience rewards and the backlog cannot feed (from `video analytics`) — and proposes up to three topics per such lane, marked `demand:<lane>` with the evidence in the note; `--no-demand` skips it, and it needs an analytics snapshot                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `video backlog judge`                                                  | Two chat models (Gemini + OpenAI, ids under `models.chat`) rank the open ideas as a panel: each reads the analytics digest, every finished film (rendered `final-mixed.mp4` or `PUBLISHED.md` in `projects/`) and the open ideas, names the films an idea would re-tell, and orders all ideas. The page shows mean place, 稳定前五 (in every editor's top five) and 重复 / 核对重复 (every / some editors matched it to a finished film); auto never picks a flagged one. Snapshot `runs/backlog-judge-panel.yaml`, fingerprinted over judgeable ideas, finished films, report and model ids; `--legacy` runs the single-model judge (`runs/backlog-judge.yaml`). Each verdict is stamped into `backlog.yaml` as `judge: {score 1-100, rank, eligible, judged_at}` and the store is pushed to Cloudflare — an entry with a score is never re-computed (the next judge ranks only unjudged ideas; `--refresh` clears the stored scores first). Publish links are stamped the same way: each lane that uploads writes its URL into the entry's `links:` block (read from the receipt it left — `bvid.txt` / `upload.json` / douyin share URL) |
| `video backlog html`                                                   | Renders `backlog.html`: the open ideas in the judge's order, finished and dropped ideas left out (also written by every judge run)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `video analytics`                                                      | The judge's evidence: pulls YouTube (public videos) + Bilibili (100 most recent) with views, likes, comments, and Bilibili coins/favorites/shares/danmaku → `docs/analytics/<date>-report.md`, which opens with a ranked digest — platform split, topic lanes by views/day AND engagement, new releases (<3 days, launch size), length, Shorts vs long-form, Chinese vs English, undervalued videos. With a backlog present it also sets each lane's open ideas against its demand (section 2: supply vs demand) — for people, never for the judge. `--offline` re-renders from the saved `<date>-data.json`. Needs a read-scoped token (`video youtube --auth --scope manage`; the token in `~/.config/secrets/ai.env` wins over the shell's). Exits non-zero with the fix when a pull fails — never a report that says "no videos"                                                                                                                                                                                                                                                                                                        |
| `video backlog auto`                                                   | Records-first pick (2026-12-06): the highest stored judge score among open entries — scored ideas are never re-judged, and with all ideas scored the editors are not called at all; unjudged ideas trigger a panel run (which ranks them and stamps their scores). Uses only a complete ranking whose fingerprint matches current inputs; judge failure or concurrent backlog changes stop the run. Spare-capacity producer: MiniMax idle ≥1h + both Token Plan windows ≥80% → judge's top idea becomes zh+en landscape MP4s + separate zh+en vertical Shorts and AUTO-PUBLISHES (bilibili zh public; en optional manual; YouTube zh+en+Shorts private; publish failure non-fatal; TikTok lane reserved; zhihu stays manual); daily launchd (01:00/11:00) via `--install-scheduler`; refuses while an idea is stuck mid-pipeline. A `kind: novel` pick is drafted and then PARKED (run record `awaiting-approval`) — the two human approval gates（原文对照 / 人物定妆）cannot pass unattended, so no render, no publish                                                                                                                                                                                                                                                                                                                     |
| `video backlog status`                                                 | One screen: scheduler state, live lock, per-entry stage checklist with the continue command, failed runs — nothing writes. Records-first (2026-12-06): every `make`/`translate`/bilibili-publish stamps a receipt into `backlog.yaml` (then pushes it to Cloudflare), and the checklist reads the receipts — a deleted `projects/<id>/` dir is never re-derived from disk; its record stands and the continue line names the recovery instead of a make that cannot run. The checklist line also lists the entry's publish links — store records first, upload receipts for legacy entries. A `kind: novel` entry additionally lists the two approval gates `script-review` / `characters`（未过的显示 ✗，继续命令指向 `video backlog record`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `video backlog stats`                                                  | Derived hit-rate join: idea → project → article / final-mixed.mp4 / `bilibili/bvid.txt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video backlog schedule`                                               | Weekly launchd auto-harvest (`--install`/`--remove`/`--status`, `VIDEO_ASK=off`); `--kind auto` switches to the 10-minute auto-producer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `video backlog sync`                                                   | Push `backlog.yaml` to the Cloudflare data API (`DATA_API_TOKEN` write scope, same endpoint as `pnpm data:sync`); sha256-diffed, so unchanged stores upload nothing. Also fires automatically after every operation that mutates the store (`make`/`translate`/bilibili publish/judge) — the remote copy is the recovery record, and without a token the push is skipped, never a failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `video prompts [show <name>]`                                          | Inspect the central prompt registry (`packages/prompts/prompts/`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Every command accepts `--cwd <dir>` (default `projects/`). Every step writes `runs/<id>.yaml` and updates `state.yaml`.

The auto producer's run record carries a per-stage wall time
(`draft-zh 55m | make-zh 9m | translate-en 16m | …`), so a slow night can
be attributed without re-running it.

### Picking from the backlog (`video draft --from-backlog <id>`, 2026-11-18)

`video draft --from-backlog <id>` drafts a stored idea: the entry's topic
names the project, its optional long `content` reaches the drafter as
idea-seed context (same channel as `--file`), the entry is stamped
`drafting` before the paid call and `drafted` + project backlink on
success — a failure or the ask gate's exit 2 reverts the stamp. Status
lifecycle `proposed → idea → drafting → drafted | dropped` lives in
`backlog.yaml`; `video backlog reset <id>` recovers a crash. Design:
`docs/plans/2026-11-18-backlog-feature-design.md`.

### 微信视频号发布规则

1. 新生成的中文成片进入发布阶段时，使用已验收的本地成片。补发 YouTube 库存时，按累计播放量筛选尚未发到视频号的中文作品，下载选中的原片。用 YouTube 视频 ID 或项目 ID 核对既有回执，避免重复发布。
2. 通过已登录的视频号账号直接调用视频号内部接口上传媒体并发表。用中文短标题、简介和话题。虚构作品用原著标题，文案遵守原著的揭晓顺序。发表请求不带城市或坐标，位置对象为空。默认所有人可见，发表后在目标账号的内容列表核对公开状态并记录作品短链。
3. 欧·亨利中文作品归入已存在的「欧亨利短篇」。作品处于审核中时等待审核结束，然后在合集管理添加，核对作品出现在合集列表。发布成功与加入合集分别核验。
4. 内部接口失败或回执不明确时，先查内容列表确认是否已有该作品，再决定是否重试。网页登录凭据仅在当前发布进程内使用。接口实现可参考 [ChannelsPublisher](https://github.com/liuxuehao/weixinshipinhao_publisher)，发布前核对请求的目标账号、位置字段和可见范围。
5. `video backlog auto` 在中文版混音完成后运行上述步骤，对最终成片重新跑 QA。视频号失败不阻塞其他发布平台，发布回执保存在 `wechat/upload.json`，并把短链同步到选题池。恢复登录或修复 QA 后用 `bin/video wechat "<project>" --upload` 继续。
6. 回执记全，backlog 也记全（2026-12-10）：`wechat/upload.json` 除短链外还写标题、简介、话题、宽高、时长、合集、可见范围与发布时间；`video backlog auto` 把这份回执写进选题池条目的 `publish["wechat-zh"]`（短链在 `links["wechat-zh"]`），`video backlog list` 与 `--json` 会显示每个渠道实际发出去的标题。回执一条只写一次——后来的上传不覆盖先发的那条。
7. 一个故事有多个版本时，每个版本一个 lane（2026-12-11 补发 31 部欧·亨利作品时定下）：`wechat-zh` = 横屏完整版，`wechat-short-zh` = 竖屏短版，`wechat-extended-zh` = 横屏加长版，`wechat-short-extended-zh` = 竖屏加长版短片。同一故事的多条回执挂在同一条选题条目下（如《最后一片叶子》四条）。
8. 选题与时长规则（2026-12-16，依据视频号 87 条发布数据 + 手机端完播率样本定下）：
   - 题材优先级：文学故事改编（聊斋/欧·亨利/微型小说；单片平均 415 播放、完播 26–45%）> 军事组织科普（平均 173 播放、转发率最高；优先能桥接工程师视角的选题）> 其余。
   - AI/软件工程类视频号算法不分发（平均 5–44 播放，仅关注者流量，like% 高是粉丝自爱）：不进视频号选题池，主战场 YouTube/B 站，最多配一条竖屏 Shorts。2026-12-27 复核（12-24 快照，33 条）：分布双峰——25 条 ≤20 播放、21–100 播放零条、8 条 187–395；跑出来的 7 条全是技术科普（Agentic 395、AI 七十年 357、工作方式五个层次 325、LangChain 227），情绪/焦虑题没有一条跑出来（《AI造成的失业是结构性的吗？》15 播放）。用户确认：AI 题材一律不发视频号，不因个别反例破例（《AI 把活儿干完了，人为什么反而空了？》368 s，未发）。
   - 时长目标 156–271 秒。超过 271 秒的选题砍节拍或放弃：5 分钟以上平均播放腰斩，>8 分钟全灭。文学类删节优先于改写，保持原著揭晓顺序。
   - 开头测试：动笔前先写出第一句「具体人物做事 + 一件说不通的事」（例：狼拦路把嘴叼的布包放到郎中面前），写不出就换角度或放弃。中段要有 2–3 层递进悬念——《第三样配料》竖屏开头有效但中段失速，平均观看只到 19%。
   - 每个选题二选一成立才做：转发驱动（观众想转给特定的人，跨圈桥接=分发放大器，如军官轮岗 2.1% 转发）或收藏驱动（知识密度高、看完有用）。两者都不沾不做。
   - 健康基线：156–190s 故事片在大众流量下完播率 26–33%、平均观看 35–41% 时长。完播率 >45% 但播放 <30 的样本不作标准。
9. AI 内容标注与原创声明（2026-12-30，发布协议取证后定）：
   - **含 AI 生成内容标注**：web 发布 API 无此字段（content 与 platform 两个 web 应用全量 JS 取证均无 AI 声明字段；`containAiGenerated` 只存在于广告推广场景）。标注入口在移动端发表页「添加标注 → 含 AI 生成内容」。本频道画面与旁白均为 AI 生成，普通非带货视频平台倡导主动标注（不标暂不限流，平台会持续识别并可能自动补充标注）；API 发布后不阻断，回执照常入账。`publish_browser.py` 成功创建后会打 AI 补标提醒。
   - **原创声明**：`publish_browser.py` 支持 `WECHAT_ORIGINAL` env（`probe`/`off`/`on`，默认 `probe`）。probe 在创建前探 `/original/web_original_apply_info`：`originalFlag==2`（passed）且 `spamFlag!=1`（非 forbid）才声明（payload `originalFlag:1` + `postFlag` bit1 `Original_Flag`）；权益未开通或接口异常自动降级为不声明，不阻塞发布。原创权益申请是 UI 一次性动作（创作分成入口，注意《原创声明须知》《视频号原创声明使用条款》与评论区广告分成关联）。可声明依据：公版原著自译 + 自制画面/旁白/配乐，属二度创作；具体取舍由用户裁决。

### 画幅与平台分工（2026-12-21，依据 2026-12-21 频道分析 + 微信同片配对）

1. 微信竖屏短版只做知识/军事/组织管理类：同片配对里《中立国为何也会被入侵》竖屏 6.2 倍、《AI能不能先在暗处试错》3.0 倍胜横屏。文学改编（欧·亨利、蒲松龄等）**不再出微信竖屏短版**：配对里横屏是竖屏的 5-25 倍（《第三样配料》302 vs 20、《五月是个结婚月》246 vs 11）。已入库的欧·亨利条目不再补 `wechat-short-zh` lane。
2. 发布顺序（2026-12-22 用户决定，取代原「横屏先发」）：知识/军事/组织管理类**竖屏短版先制作、先发微信**——横屏主片渲染完成后立即剪竖屏并发布，横屏完整版隔 1-2 天补发（微信 + YouTube 私有 + B 站）。依据：该题材竖屏 6.2 倍胜横屏（《中立国》106 vs 17，竖屏发布 0 天即达成）；下次 `video analytics` 对比同片配对，验证后再定稿。文学改编横屏发出后即收尾，无竖屏步骤。
3. B 站只投横屏长片（竖屏 0.5 vs 横屏 1.9 播放/天），不为 B 站出竖屏专版；竖屏互动率高（5.8% vs 2.7%）但播放量级差一个数量级。
4. YouTube 加长竖屏版（超过 Shorts 上限）作普通视频上传（2026-12-22 用户确认）：YouTube Shorts 官方资格 = ≤3 分钟 + 竖/方画幅，超出即归普通视频、不进 Shorts 流。完播梯度 3min+ 仅 16%、YouTube 长片段 0.1-0.2 播放/天，定位长尾存档，不替代 ≤60s Shorts 缺省。
5. 合集（10-20 分钟，复用已混音场景剪辑）先发微信：微信 10min+ 段互动率 3.1% 为各长度段最高；YouTube 照常私有上传。YouTube 20min+ 现有 2 部均 15.2/天（频道最高），合集在 YouTube 也值得投。
6. 选题池清理随每周 `video analytics` 走：judge 判为重讲成片（`eligible: false`）的条目直接 `video backlog drop`；报告 §2 供给不足的赛道跑 `video backlog harvest` 按需补采。

### Zhihu companion upload (Chinese videos, standing rule 2026-11-15)

When a CHINESE video is submitted to bilibili, also hand the owner a Zhihu
manual-upload kit in the same session — the owner asked for this as a
standing convention. Zhihu exposes no upload API.

1. Reuse `bilibili/package.yaml` fields as-is — title / 简介 / tags / cover
   (`youtube/thumbnail.jpg`) all transfer to Zhihu unchanged, plus
   `output/final-mixed.mp4` (Zhihu accepts 1080p MP4 ≤4h ≤20GB; no
   transcode needed). Entry: zhihu.com → 创作中心 → 发视频.
2. Suggest answering an existing AI失业/结构性失业 question with the video
   via 视频回答 — question pages carry long-tail search traffic the video
   feed does not.
3. EN videos are exempt — the owner asked only for Chinese ones.

**Automation shelved 2026-11-15** (owner canceled after ~8 failed
iterations). What worked: storage_state login (z_c0 is a session cookie —
导出 storage_state 才能跨进程存活), navigating to `www.zhihu.com/upload-video`
(creator.zhihu.com 不存在；发视频入口在新标签页打开该 URL)。What did NOT:
after file-chooser set_files the app hashes the file (blob reads) and gets
`oauth/sign_in` token + `creator/rights is_pass=true`, then **silently never
issues the upload request** — no error, no toast; real Chrome
(channel=chrome), hiding navigator.webdriver, headed mode all ineffective.
Forensics: `projects/<id>/bilibili/zhihu-debug/`;参考脚本
`scripts/zhihu-upload.py`（登录与字段解析可用，发布流程不可用）。

### Channel profiles are the narrative-grammar extension point (zero code)

Cross-video story grammar — narrator voice, pacing, arc, plot engine —
extends via channel-profile prompt block PAIRS in `packages/prompts/prompts/`:
`draft-<profile>.md` (drafter rules) + `review-<profile>.md` (judge
criteria), appended only when the article declares the profile. Zero
TypeScript. Rules: judge criteria live in the profile's review block, never
the global judge prompt (findings cost regeneration cycles — scope them);
story-shape changes never touch storyboard generation (`article.md` is the
source of truth, the storyboard re-derives); keep vocabulary consistent
with published films (the seven plot engines in `chinese-storybook` reuse
the naming from `projects/故事的7种基本情节`). Workflow: edit the pair → pin
new content with `toContain` tests in
`packages/draft/src/channel-profile.test.ts` → `pnpm build` → smoke
`video prompts show <block>`.

## 2.5 Branding & marketing (root `brand.yaml`)

Branding lives at the WORKSPACE root — `<repo>/brand.yaml` + `<repo>/assets/brand/*` — and EVERY project inherits it automatically at render time (preview / final / make). Override per project by dropping `projects/<id>/brand.yaml` (per top-level key; a project `intro:` replaces the root `intro:` wholesale). Paths resolve relative to the brand.yaml that declared them.

```yaml
# <repo>/brand.yaml  (shipped default: name "AI 视频工厂" + placeholder icon)
brand:
  name: "我的频道" # shown in the intro band
  icon: assets/brand/icon.png # corner watermark on EVERY scene (png/jpg/svg)
  corner: bottom-right # top-left|top-right|bottom-left|bottom-right
  size_px: 72 # at 1080p; scales with composition width
  opacity: 0.85
  intro: # fixed branded opening (omit = no intro chrome)
    duration_sec: 15 # 10-20s is the marketing norm
    background: aurora # aurora|sunset|ocean|citrus
    show_name: true
```

Multi-BGM — different music for the opening vs the body, in `audio-config.yaml` (overrides `bgm`; `track` = named tag generated like `bgm`, or a file path resolved project-first then workspace-root — shared brand audio lives in `<repo>/assets/brand/`; `until_sec` = absolute window end, last entry runs to the end):

**BGM comes from a local library, never a service.** `assets/bgm/` holds the
curated tracks (`<mood>-<slug>.mp3` + a sibling `.license.txt`); `music.json` is
its index, carrying each track's real duration/LUFS/dynamic-range plus scenario
notes. `bgm: <tag>` in `audio-config.yaml` resolves against the project's own
`assets/audio-assets/bgm/` first, then `assets/bgm/`, then `assets/brand/`; an
unresolvable tag warns and mixes silence rather than failing the render. The
file is handed to ffmpeg in place — it is never copied per project. Track it
shorter than the runtime and it loops, so prefer `needs_loop_under_300s: false`
for long videos; the mixer applies one fixed bed level, so avoid
`quiet_master` tracks that would vanish under narration.

`bgm_tracks` still works for multi-window timelines; path-shaped `track` values
resolve project-first then workspace-root.

```yaml
bgm_tracks:
  - { track: calm, until_sec: 18 } # branded opening mood
  - { track: epic } # rest of the video
```

Windows crossfade (1s) into one timeline wav (`assets/audio-assets/bgm/_timeline.wav`), then mix through the normal ducker/fades.

**SFX — generated or library (2026-12-16).** Resolution per tag, highest
first: `--sfx-dir` library (`{tag}.wav` inside it) → Cloudflare ElevenLabs
generation → mock silent placeholder. Generation runs
`elevenlabs/eleven-text-to-sound-v3` through Workers AI with the repo's
`CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_API_TOKEN` (no ElevenLabs key; $0.002 per
audio second). It is chosen by `--sfx-provider cloudflare-elevenlabs`, or by
default (`auto`) when the Cloudflare credentials are set; `--sfx-provider
mock` forces placeholders. The API text comes from `sfx_prompts` in
`audio-config.yaml` (keyed by tag, verbatim); without one the tag itself is
templated — always write real prompts, tag words alone sound generic:

```yaml
sfx: { scene_8: whoosh, scene_19: ding }
sfx_prompts:
  whoosh: A single fast rope whoosh arcing up into a cold night sky, brief
  ding: One bright metallic chime as a small object lands in a bamboo box
```

Standalone generation (e.g. building a shared library under `assets/sfx/`):
`node scripts/cf-sfx.mjs "prompt" out.wav [--seconds 3] [--loop]`.

## 2.6 Agent question protocol (video-ask/1, v0.7)

Inside an agent harness (zcode, Claude Code, opencode, pi, OMP), `video draft` auto-detects the agent and — when any style knob was left unspecified — prints a question set to stdout and exits 2 instead of burning a full scored draft on silent defaults (`zh-CN`, 360 s, `flat-vector`, `paper-light`, `calm`). Exit 2 means the run did NOT start: zero spend, zero files written.

| Exit | Meaning                                            |
| ---- | -------------------------------------------------- |
| 0    | ran                                                |
| 1    | failure (unchanged)                                |
| 2    | questions pending — run not started, nothing spent |

In the ask path stdout is pure JSON (parseable with `jq`); human-readable hints go to stderr. Questions are only ever asked for knobs the caller did not explicitly pass — a fully flagged replay never exits 2, even inside an agent session.

Rules:

1. On `video draft` exit 2: parse stdout as JSON; dispatch on `protocol === "video-ask/1"`.
2. Present the **recommended option first, labeled "(Recommended)"**; render each choice's `note` as its description. Never bury the recommendation.
3. The agent may replace the static recommendation with a topic-aware pick when the topic clearly demands it (e.g. 鸿门宴 → `liubang-xiaodiao` + `editorial`) and MUST state the reason in the question text. The CLI stays deterministic; the agent, which knows the topic, owns the final highlight.
4. **Render as a clickable UI whenever the harness has one — never as prose tables.**
   - **OpenCode ≥1.19**: relay ALL questions through the native `question` tool
     (one call, up to 6 questions — no batching needed). Map each video-ask
     question to `{header: <id>, question: <question>, options: choices.map(c =>
({label: c.value, description: c.note}))}`; put the recommended value
     FIRST with its description prefixed `(Recommended) — `. For `duration`
     (number type), offer the `suggestions` as options. Execution pauses
     until the user clicks; map answers → flags, re-run. Requires
     `permission.question: "allow"` in opencode.json (set 2026-10-15) and
     the TUI client.
   - **zcode-style UIs (4-question limit)**: present in two batches —
     narration (`lang`, `duration`, `bgm`), then look-and-feel
     (`image_style`, `style`).
   - Text-table fallback is a LAST resort when no question UI exists at all.
5. Map answers → flags, re-run with the same topic. All knobs explicit → no second ask (normal run).
6. Unattended sub-runs (scripts the agent launches that call draft internally) pass `--no-ask`; headless cron/launchd shells set `VIDEO_ASK=off`.

Overrides: `--ask` / `--no-ask` flags; `VIDEO_ASK=force|off` env (unknown value → auto with a stderr warning).

Exit-2 shape (abbreviated):

```json
{
  "protocol": "video-ask/1",
  "command": ["draft", "鸿门宴"],
  "detected": "zcode (ZCODE_APP_VERSION)",
  "questions": [
    {
      "id": "lang",
      "flag": "--lang",
      "type": "choice",
      "question": "Narration language?",
      "choices": [
        { "value": "zh-CN", "note": "Chinese narration (repo default)" },
        { "value": "en-US", "note": "English narration" }
      ],
      "default": "zh-CN",
      "recommended": "zh-CN",
      "why": "a wrong guess costs a full regen (~4× one draft)"
    }
  ],
  "resolved": {
    "lang": "zh-CN",
    "duration": 360,
    "audience": "developers",
    "image_style": "flat-vector",
    "style": "paper-light",
    "bgm": "calm"
  }
}
```

`questions[]` holds one entry per unspecified knob (stable order: `lang`, `duration`, `image_style`, `image_provider`, `style`, `bgm`), each with `recommended`, `{value, note}` choices, and a `why`. `resolved` echoes the full effective config (explicit + defaults) — use it to show "keeping X" or to pass a complete flag set back.

Re-run pattern (all knobs explicit → no second ask):

```bash
video draft "<topic>" --lang zh-CN --duration 120 \
  --image-style editorial --image-provider minimax \
  --style paper-light --bgm guofeng
```

### The six knobs, and what each one buys

Ask about all of them. Each is a silent default today, and each one
wrong costs a paid re-render.

| Knob             | Flag               | Silent default | Why it is worth asking                                                             |
| ---------------- | ------------------ | -------------- | ---------------------------------------------------------------------------------- |
| `lang`           | `--lang`           | `zh-CN`        | narration language drives every downstream prompt                                  |
| `duration`       | `--duration`       | `360`          | scene count scales with it                                                         |
| `image_style`    | `--image-style`    | `flat-vector`  | taste call, unrecoverable post-render                                              |
| `image_provider` | `--image-provider` | `minimax`      | decides **cost** and visual character; every scene image re-spends when it changes |
| `style`          | `--style`          | `paper-light`  | theme repaints every scene                                                         |
| `bgm`            | `--bgm`            | `calm`         | generated per tag at make time                                                     |

`--image-provider <minimax|openai|gemini|mock|none>` and `--image-style`
both stamp into **`article.md` frontmatter** (`image_provider:` /
`image_style:`) — `article.md` is the durable source of truth, so
`video make` honors them without the flag being passed again.
Precedence: explicit `--image-provider` flag > `--fake` (⇒ `none`) >
frontmatter > `minimax`. An unrecognized frontmatter value falls back to
`minimax` rather than failing — `article.md` is hand-edited.

**`--style` does NOT stamp into the frontmatter — add `theme:` yourself.**
The draft command only writes the theme into the in-memory article it
uses to build `storyboard.yaml`, and `video make` re-derives the storyboard
from `article.md` on every run. A frontmatter with no `theme:` therefore
re-derives to the default `paper-light` and the theme you asked for is
silently lost. Put `theme: <name>` in `article.md` frontmatter next to
`image_style:` and it survives every re-derive.

`--bgm <tag|none>`: the answered tag is stamped into a **fresh** `audio-config.yaml` (`none` → `bgm: null`); an existing `audio-config.yaml` wins (warning printed, file untouched); `--no-audio-plan` drops the `bgm` question entirely.

## 2.9 The review → revise loop (findings become targeted edits)

`video review` is read-only: it writes `review/{content,visual,technical}-review.yaml`
and stops. `video revise` closes the loop — it resolves every content/visual
finding to the passage it quotes (or the scene/section it names), then the
surgical reviser edits **only those passages**.

```bash
video review  "AI 思维链"     # → review/*.yaml (read-only)
video revise  "AI 思维链"     # → article.md (targeted) + article-revise.yaml
video draft --from-review "AI 思维链"  # the same fix as a draft stage
```

What it does NOT do:

- **No full rewrite.** Untouched passages stay byte-identical — `characters:`,
  `hold_after_sec`, `lead_in_sec`, `map:` and every frontmatter key survive.
- **No technical edits.** Resolution / fps / audio / missing-asset findings
  describe the render; they are listed as skipped, never handed to the reviser.
- **No invented sources.** An unsupported-claim finding gets the rule stated
  ON the finding ("no verified source was found — soften or scope the claim
  instead of adding a citation"). Without it the reviser invented a book
  title nobody supplied. `--research` fact-checks the claims first (one
  research call per claim — slow, and it often fails on this repo's
  providers, so it is off by default).

**Both copies get fixed.** An article says each claim TWICE — once in the
prose section (what the human reads) and once in the scene narration (what
the video says). 15 of the 20 narrations in `projects/努力` restate a phrase
that also lives in the prose. A finding therefore gets TWO targets: the
narration and the prose sentence that says the same thing. Fixing only the
copy the judge quoted leaves the article contradicting itself — measured on
`projects/努力`: narration-only scored 76.6/100, both copies 88.4/100.

**Findings must be anchored.** Every structured review finding carries
`field` (narration / caption / visual / section) and `quote` (the passage,
verbatim). A finding that names a scene but not the text inside it is
reported and then set aside — the repair path edits one quoted passage at a
time, so an un-anchored finding is a finding nobody can act on.

**The judge reads a fresh storyboard.** The storyboard is derived from
article.md, and only `video make` re-derives it — so after a hand edit the
file on disk still carries the old narrations and the judge quotes wording
the article no longer has. `video review` now derives the current storyboard
IN MEMORY (the Review Agent stays read-only) and warns when the file on
disk is behind.

The revised article is re-scored by the article judge, so `article-revise.yaml`
records `before_overall → after_overall` next to the findings applied and the
findings skipped. `--re-review` re-runs the review agent on the revised film.
`video revise` refreshes `storyboard.yaml` from the revised article — the
storyboard is derived, so a hand-edit there would be overwritten by the next
`video make`.

`video draft --from-review <project>` runs the same fix as a draft stage: seed =
the article on disk, the review's findings applied in the first revision, then the
quality loop continues with the judge's own findings (budget 2 by default, never
regenerating the seeded article; frontmatter and narration config preserved;
agent-ask skipped — the project's frontmatter is the answer).

## 3. Canonical end-to-end

```bash
# 1. Scaffold
video new "transformer architectures"

# 2. Two human-edit checkpoints via LLM
video draft "transformer architectures"
#   → edit projects/.../article.md and projects/.../audio-config.yaml
#   article.md narrations drive scene visuals; audio-config.yaml drives voice/BGM/SFX

# 3. Render
video make transformer-architectures
#   writes output/final-mixed.mp4

# 4. (Optional) Publish
video youtube transformer-architectures
video thumbnail transformer-architectures
video shorts transformer-architectures
```

Idempotent: `video make` skips a step when its output is newer than its inputs. Use `--fake` to render without network / API calls (silent placeholder WAVs, no AI images).
