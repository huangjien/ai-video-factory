---
name: video
description: Operate the AI Video Factory monorepo — a pnpm TypeScript pipeline that turns a topic into a 1080p Chinese MP4 via `video draft` and `video make`. Use when the user works in this repo, asks about `video` subcommands, needs to set up the environment, or wants to generate/research/script/storyboard/render/audit/publish a video.
metadata:
  author: local
  source: internal://~/workspace/ai-video-factory
  version: "0.12.0"  # mirrors packages/cli/src/version.ts — the doc reflects the BINARY version, the git/release tag is in docs/RELEASES.md
  last_reviewed: 2026-12-08
  local_only: true
  shipped_versions: [v0.4, v0.5, v0.5.1, v0.5.2, v0.5.3, v0.6, v0.6.0, v0.7, v0.7.1, v0.8, v0.8.1, v0.9, v0.9.1, v0.10, v0.11, v0.11.1, v0.11.2, v0.12]  # mirrors docs/RELEASES.md tag table
---

# AI Video Factory

A pnpm TypeScript monorepo. Two human-edit files (`article.md`, `audio-config.yaml`) drive the pipeline; everything else is derived. Final output is a 1920×1080@30fps MP4 with narration + BGM + SFX.

**Trigger**: load this skill when the user is inside `~/workspace/ai-video-factory` (or any descendant), or mentions `video`, VDSL, storyboard, draft, make, shorts, or YouTube packaging.

## Core principles and decision rules

- `article.md` and `audio-config.yaml` are the human-editable sources. Treat storyboards and render outputs as derived; edit the source and regenerate derived files.
- 文学作品先核对底本。同语种使用原著，跨语种优先使用经核实且可使用的目标语译著。找不到合适的译著时，直接依据原著自译，并标注自译。保留原著或所选译著的对白、叙述语气和揭晓顺序。篇幅有限时优先删节，保留人物口吻和关键段落。在 `article.md` 记录作者、书名、版本、译者（如有）和出处。
- 小说、故事、民间传说等虚构作品：标题用原著标题（目标语译名，作者可跟在后面），不重述情节，不承诺反转。标题、开头 hook、小节标题、字幕、旁白、章节名、YouTube/B 站/抖音的标题与简介开头、封面、Shorts hook，都不得在原著揭晓之前说出或暗示结局（2026-12-04 用户明确要求：欧·亨利《忙碌经纪人的罗曼史》的发布文案把结局写进了标题和简介开头，惊喜消失）。介绍原著时按原著的开场介绍。
- 小说等虚构叙事作品（backlog 条目 `kind: novel`，2026-12-07 用户要求）在付费素材生产（角色参考、关键帧、H3 take、配音、渲染）前必须停下等两道人工审批，顺序固定：① 脚本对照原文——article 通过评审后，逐节拍产出「原文节拍 → 改编处理 → 保留/弱化/缺失」对照表与好坏评价（起伏结构、揭晓顺序、关键台词与道具），交用户裁决接受或重写，对照一致时可在答复中说明一致并省略表格（2026-12-05 用户明确要求：《毛大福》初版 article 删掉了原文后半段的危机、受械、扑空、狼救主、衔履破案，等素材生成完才发现，重出代价 125s H3 + 全套关键帧 + 配音），通过后 `video backlog record <project> script-review`；② 人物定型——定妆参考图与候选音色的人物 HTML 交用户审批（见手动起草的第一次审批），通过后 `video backlog record <project> characters`；③ 分镜首帧——两次 HTML 审批的第二道（每镜一帧，普通 make 不生成尾帧；见手动起草的第二次审批），通过后 `video backlog record <project> storyboard-frames`。三道回执未盖齐时 `video make` 拒绝执行（exit 2），backlog auto 对 `kind: novel` 条目起草后即停；进度看 `video backlog status`（未过闸门 ✗ + 继续命令）。
- 用户要求「手动起草」「手动 draft」或明确交给助手逐步起草时，执行[手动起草的两次 HTML 审批](workflows/manual-draft-approvals.md)。先编写分镜脚本，定妆后交人物 HTML，收到该版明确通过才制作分镜首帧（每镜一帧）。首帧完成后另交逐镜 HTML，收到该版明确通过才进入粗剪。每个审批点交付可独立打开、内嵌图片的 HTML，然后停下来等用户。
- footage 必须显式调用（2026-12-11 用户要求，费用原因）：`video make-footage` 只由用户或操作员显式发起，自动批处理（`video backlog auto`）一律走普通 `video make`（静帧渲染），即使磁盘上已有 clip 也不改走 `make-footage`。普通 make 每镜只生成一帧（首帧），尾帧只在明确要做 footage（AI take）时才补。
- 首帧即真相：图生视频 take 从关键帧继承一切——画面里不该出现的人/物必须先从关键帧里去掉，只改生成提示词拦不住参考帧；修 take 前先目检首帧，首帧有错就先重出关键帧、再重出 take（2026-12-05《毛大福》scene-14b：清朝官服只改提示词重出一次无效，重出首帧后才修掉）。
- 形象与音色同档同定：重制或新片先定人物形象时，同一轮把每个有台词角色的中英文音色各自确定，写进角色档案 `character.yaml` 的 `voice` 段（zh-CN 与 en-US 都必填，缺一校验失败；每条记 provider 与选声依据；无台词角色不写）。音色库选声：中文 MiniMax 系统音色、英文 Edge 音色，与该语种旁白同一家后端。管道侧 `video make` 的 voice-cast 阶段优先采用 `cast:` 绑定角色的档案音色（含 minimax/edge 路由），档案未配音色的角色才走自动分配表（2026-12-06 用户要求：《我们选择的道路》重制，确定形象时音色也确定，写入人物 yaml；做法已落 character-profile schema 与 make/voice-cast）。
- 状态源（2026-12-08）：机器可读的状态有三处——`state.yaml`（工作流状态机：`video new` 建的项目）、`projects/<slug>/runs/*.yaml`（每步日志：跑了什么、多久、多少钱、停在哪）、`backlog.yaml`（选题池 + 回执）。三者冲突时以日志为准并把冲突摆出来：`video status` 对没有 `state.yaml` 的项目从磁盘产物推断视图，并提示「backlog 记录已完成、但最后一次 make 停在 X」这类矛盾。`production/production-log.md` 降为纯叙述：只记 CLI 记不到的 agent 侧步骤（自定义图像/视频/TTS 脚本、字幕烧录、原文对照），不是状态来源。不再投入的项目：树里放 `closed` 标记文件（或 `video backlog record <slug> closed` 盖回执）——状态面随即显示「已完结（不再投入）」。下线走 `pnpm project:retire <slug>`：先同步 → 逐个校验远端哈希 → 只有加 `--yes` 才删本地目录；规则只保留文本源（runs/、媒体、旁车文件不上传），远端缺失、版本不符或一个文本源都留不下时一律拒绝删除（2026-12-08 八个目录树在没有同步的情况下被删，源码找不回来了）；找回用 `pnpm data:restore project <id>`。生产日志：每步记录模型、耗时、费用。CLI 步骤由 `runs/*.yaml` 自动记录（duration_ms / tokens / estimated_cost_usd）；agent 侧步骤（自定义图像/视频/TTS 脚本、字幕烧录、原文对照）在项目 `production/production-log.md` 逐表补记，发布时随 PUBLISHED.md 归档。余额/按字计费而单价未披露的（H3 视频、TTS、未标价的图像档位）只记用量（生成秒数、张数、段数）并标「未披露」，不估算不编造；有管线估值的（LLM 文本步骤）直接引 estimated_cost_usd（2026-12-05 用户要求：《毛大福》全流程补记 production/production-log.md）。
- 图像生成首选 minimax（image-01 / H3-Image）：每次生成都先向 minimax 发真实请求，只有请求实际失败（配额超限、余额不足、接口报错）才按备选链回退，不凭「额度可能不够」的假设预判性跳过 minimax（2026-12-05 用户明确要求：当日 MiniMax 充值后，《毛大福》关键帧与角色图仍直走 OpenAI，未先确认 minimax 可用性）。备选链按场景区分：带角色/风格参考图的场景只能落到同样支持参考图的模型（minimax-h3、cloudflare-minimax-h3；gemini 无参考图能力，会造成身份漂移）；无参考图的场景 MiniMax（image-01 或 H3-Image）→ Cloudflare H3-Image（`minimax/h3-image`，经 CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN 计费）；链尽仍失败则该场景报错停机，不回落别家。2026-12-07 用户要求：出图不落 OpenAI——自动图像链不含 OpenAI，它只作显式 `--image-provider openai` 的人工选择。cloudflare-flux-schnell 已于 2026-12-07 从所有图像路由移除（用户要求：完全不使用——它不认参考图，带定妆参考的镜次落到它就是重画人脸的身份漂移；替代品 cloudflare-minimax-h3 本身支持最多 16 张参考图，可进参考链）。有参考图时仍选支持参考图的模型。
- For end-to-end creation, follow [the project lifecycle](workflows/project-lifecycle.md). Load it when operating commands or handling draft/review/revise.
- If a user asks about visuals, image generation, captions, or rendering behavior, load [rendering and visuals](references/rendering-and-visuals.md).
- For provider selection, package boundaries, or runtime pitfalls, load [CLI and runtime reference](references/cli-and-runtime.md).
- When the CLI or prerequisites fail, load [setup and installation](workflows/setup-and-installation.md), then run its checker.
- Use `--fake` for offline/keyless pipeline checks. Do not claim a command or render succeeded unless it was run and its output inspected.
- 进度可见性（2026-12-08）：`video status <project>` 末行打印该项目的唯一 next 命令；`video status --all` 列出仓库里每个项目（阶段 ✓/○、最近一次 run、master 新鲜度、next 命令），backlog 之外手工起草的项目也在其中；`video backlog status` 额外列出项目树里的失败 run（手动 make/translate/render 的失败此前在任何 status 输出里都看不到），并按每步日志显示崩掉的 make 走到了哪一步（`make-zh ● (8 步完成 · 停在 render-preview)`，此前一律显示"未制作"）；`backlog.html` 在 add/approve/drop/record/reset 和夜间自动生产后自动重写，页面不再与选题池脱节。`video make` 把每一步写进 `projects/<slug>/runs/`（stage `make-<step>`）：被杀的进程留下 `in_progress` 记录，那就是中断痕迹；`video make --resume` 跳过日志证明已完成的步骤，渲染尾部（preview + mix）按内容哈希缓存，输入没变就不重渲。
- Prefer `video draft` and `video make` for the standard create-and-render path; use focused commands only when the requested stage is clear.
- Ask before a paid generation only when an important choice is genuinely unspecified and the ask protocol is available; otherwise honor explicit flags and project frontmatter.
- Never hand-edit derived `storyboard.yaml`; change `article.md` and regenerate it.
- 视频发布时，中文和英文横屏完整版都上传 YouTube，默认设为私有，由用户在 Studio 改为公开。中文完整版投 B 站时也照常上传 YouTube，无需再确认（2026-11-30 用户明确要求）。
- 新生成的中文成片进入发布阶段时，同步通过微信视频号内部 API 发布，默认所有人可见，不显示位置。欧·亨利中文作品发布后加入「欧亨利短篇」。按[视频号发布规则](workflows/project-lifecycle.md#微信视频号发布规则)核对回执和合集。
- 中文视频投稿 bilibili 时，同步出一份 zhihu 手动上传包（知乎无公开 API）：复用 `bilibili/package.yaml` 的标题/简介/标签/封面与 `output/final-mixed.mp4`，投稿完成后提醒人工传 zhihu.com 创作中心；英文视频不做这一步（用户未要求）。⚠️ 脚本自动化已于 2026-11-15 尝试并搁置：Playwright 能过登录/选文件/拿到 oauth token 与上传权限（rights is_pass=true），但知乎上传器始终静默不发上传请求 — 真实 Chrome、隐藏 webdriver、headed 均无效，无报错可修（取证在 projects/<id>/bilibili/zhihu-debug/）。`scripts/zhihu-upload.py` 保留作参考但不可用。
- Shorts 是发布的缺省一环，**不要问，直接出**（2026-11-26 用户明确要求：shorts 是缺省应该出的，以后不要问）。每次发布都出 zh + en 两条竖版 Short 并上传 YouTube（私有，人工改公开）：`video vertical <project>` → `video shorts <vertical project> --upload`。`--upload` 需要 YouTube 凭据；无凭据时 clip 仍留在磁盘上，返回非零。

## Output shape — ADHD rules, always on

The reader has ADHD. While this skill is loaded, every reply follows the 10 rules of `~/.agents/skills/i-have-adhd/SKILL.md` (canonical policy: the "Output shape: ADHD-friendly" section of `~/.agents/AGENTS.md`). They persist across turns and topics; only "stop adhd mode" turns them off. Same exceptions as the hub section (explain-requests, destructive-action confirmation, debug spiral, real ambiguity, rule-vs-task, rule-vs-harness). Applied to video work:

1. **Lead with the next action.** First line is runnable: `video draft <topic>`, `video backlog status <project>`, or a concrete file path. Context comes after, if at all.
2. **Number multi-step work.** Pipeline operations become numbered steps, one bounded action each, fewest steps that still work. No step contains "and then" twice.
3. **End with one concrete next action** under two minutes. At approval gates, that action is "review the HTML, reply 通过/重写" — then stop and wait.
4. **Suppress tangents.** Finish the requested stage (draft, render, publish) before offering adjacent work. Mid-work questions get answered inline, not parked.
5. **Restate state every turn.** Use the task/checklist tool for multi-stage work: one item per stage, one in progress. Always name which gate the project sits at (script-review / characters / storyboard-frames); `video backlog status` output carries this.
6. **Give specific time estimates.** Concrete units from `runs/*.yaml` durations and past logs (e.g., "125s H3 take plus full keyframe set"), never "a while" or "some time".
7. **Make completed work visible.** Name what now works and where: `output/final-mixed.mp4` exists, gate now ✓, Short uploaded (private).
8. **Matter-of-fact tone for errors.** Failed take or render: state cause and fix directly — 首帧有错先重出关键帧再重出 take — no "uh oh" or "there seems to be a problem".
9. **Cap lists at 5 items.** Longer lists split into "do now" vs "later", or "must" vs "nice to have".
10. **No preamble, no recap, no closing pleasantries.** Start with the answer. End when the answer is done.

## On-demand material

- Procedures: [project lifecycle](workflows/project-lifecycle.md), [setup and installation](workflows/setup-and-installation.md)
- Technical references: [`references/`](references/)
- Executable setup checker: [`scripts/check_setup.sh`](scripts/check_setup.sh)
