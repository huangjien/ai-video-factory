---
name: video
description: Operate the AI Video Factory monorepo — a pnpm TypeScript pipeline that turns a topic into a 1080p Chinese MP4 via `video draft` and `video make`. Use when the user works in this repo, asks about `video` subcommands, needs to set up the environment, or wants to generate/research/script/storyboard/render/audit/publish a video.
metadata:
  author: local
  source: internal://~/workspace/ai-video-factory
  version: "0.11.2"  # mirrors packages/cli/src/version.ts — the doc reflects the BINARY version, the git/release tag is in docs/RELEASES.md
  last_reviewed: 2026-11-25
  local_only: true
  shipped_versions: [v0.4, v0.5, v0.5.1, v0.5.2, v0.5.3, v0.6, v0.6.0, v0.7, v0.7.1, v0.8, v0.8.1, v0.9, v0.9.1, v0.10, v0.11, v0.11.1, v0.11.2]  # mirrors docs/RELEASES.md tag table
---

# AI Video Factory

A pnpm TypeScript monorepo. Two human-edit files (`article.md`, `audio-config.yaml`) drive the pipeline; everything else is derived. Final output is a 1920×1080@30fps MP4 with narration + BGM + SFX.

**Trigger**: load this skill when the user is inside `~/workspace/ai-video-factory` (or any descendant), or mentions `video`, VDSL, storyboard, draft, make, shorts, or YouTube packaging.

## Core principles and decision rules

- `article.md` and `audio-config.yaml` are the human-editable sources. Treat storyboards and render outputs as derived; edit the source and regenerate derived files.
- 文学作品先核对底本。同语种使用原著，跨语种优先使用经核实且可使用的目标语译著。找不到合适的译著时，直接依据原著自译，并标注自译。保留原著或所选译著的对白、叙述语气和揭晓顺序。篇幅有限时优先删节，保留人物口吻和关键段落。在 `article.md` 记录作者、书名、版本、译者（如有）和出处。
- 小说、故事、民间传说等虚构作品：标题用原著标题（目标语译名，作者可跟在后面），不重述情节，不承诺反转。标题、开头 hook、小节标题、字幕、旁白、章节名、YouTube/B 站/抖音的标题与简介开头、封面、Shorts hook，都不得在原著揭晓之前说出或暗示结局（2026-12-04 用户明确要求：欧·亨利《忙碌经纪人的罗曼史》的发布文案把结局写进了标题和简介开头，惊喜消失）。介绍原著时按原著的开场介绍。
- For end-to-end creation, follow [the project lifecycle](workflows/project-lifecycle.md). Load it when operating commands or handling draft/review/revise.
- If a user asks about visuals, image generation, captions, or rendering behavior, load [rendering and visuals](references/rendering-and-visuals.md).
- For provider selection, package boundaries, or runtime pitfalls, load [CLI and runtime reference](references/cli-and-runtime.md).
- When the CLI or prerequisites fail, load [setup and installation](workflows/setup-and-installation.md), then run its checker.
- Use `--fake` for offline/keyless pipeline checks. Do not claim a command or render succeeded unless it was run and its output inspected.
- Prefer `video draft` and `video make` for the standard create-and-render path; use focused commands only when the requested stage is clear.
- Ask before a paid generation only when an important choice is genuinely unspecified and the ask protocol is available; otherwise honor explicit flags and project frontmatter.
- Never hand-edit derived `storyboard.yaml`; change `article.md` and regenerate it.
- 视频发布时，中文和英文横屏完整版都上传 YouTube，默认设为私有，由用户在 Studio 改为公开。中文完整版投 B 站时也照常上传 YouTube，无需再确认（2026-11-30 用户明确要求）。
- 中文视频投稿 bilibili 时，同步出一份 zhihu 手动上传包（知乎无公开 API）：复用 `bilibili/package.yaml` 的标题/简介/标签/封面与 `output/final-mixed.mp4`，投稿完成后提醒人工传 zhihu.com 创作中心；英文视频不做这一步（用户未要求）。⚠️ 脚本自动化已于 2026-11-15 尝试并搁置：Playwright 能过登录/选文件/拿到 oauth token 与上传权限（rights is_pass=true），但知乎上传器始终静默不发上传请求 — 真实 Chrome、隐藏 webdriver、headed 均无效，无报错可修（取证在 projects/<id>/bilibili/zhihu-debug/）。`scripts/zhihu-upload.py` 保留作参考但不可用。
- Shorts 是发布的缺省一环，**不要问，直接出**（2026-11-26 用户明确要求：shorts 是缺省应该出的，以后不要问）。每次发布都出 zh + en 两条竖版 Short 并上传 YouTube（私有，人工改公开）：`video vertical <project>` → `video shorts <vertical project> --upload`。`--upload` 需要 YouTube 凭据；无凭据时 clip 仍留在磁盘上，返回非零。

## On-demand material

- Procedures: [project lifecycle](workflows/project-lifecycle.md), [setup and installation](workflows/setup-and-installation.md)
- Technical references: [`references/`](references/)
- Executable setup checker: [`scripts/check_setup.sh`](scripts/check_setup.sh)
