---
name: video
description: Operate AI Video Factory production workflows for drafting, creating assets, rendering, reviewing or publishing a video.
metadata:
  author: local
  source: internal://~/workspace/ai-video-factory
  last_reviewed: 2026-12-30
  local_only: true
---

# AI Video Factory

## Core principles and decision rules

- 后续视频采用本次新版叙事规则（2026-12-19 用户通过新旧 prompts 音频对照并确认）。仅用于今后新制作的内容；不得为采用新技巧而回改、重生成或重新审批已完成、已发布或已通过审批的内容。只有用户明确要求修改的范围才可重开，既定人物、音色和风格继续有效。
- 起草故事、分配角色配音、翻译或安排剪辑节奏时，读[叙事表演与节奏](references/narrative-performance.md)：用称谓、稳定口吻和音色辨清角色；按情节安排停顿；压缩时保住因果与揭晓。
- 做《天通苑》式的声音方案（去旋律化、拟音驱动、先压后放），或用户要某段分镜的声音设计 / 拟音 / cue sheet 时，读 [sound-design](../sound-design/SKILL.md)：产出 6 列 Cue Sheet、英文检索词和 `audio-config.yaml` 落地片段。这是按项目选用的风格，不替换频道默认的声音底色。

- `article.md` and `audio-config.yaml` are the human-editable sources. Treat storyboards and render outputs as derived; edit the source and regenerate derived files.
- 文学作品先核对底本。同语种使用原著，跨语种优先使用经核实且可使用的目标语译著。找不到合适的译著时，直接依据原著自译，并标注自译。保留原著或所选译著的对白、叙述语气和揭晓顺序。篇幅有限时优先删节，保留人物口吻和关键段落。在 `article.md` 记录作者、书名、版本、译者（如有）和出处。
- 小说、故事、民间传说等虚构作品：标题用原著标题（目标语译名，作者可跟在后面），不重述情节，不承诺反转。标题、开头 hook、小节标题、字幕、旁白、章节名、YouTube/B 站/抖音的标题与简介开头、封面、Shorts hook，都不得在原著揭晓之前说出或暗示结局（2026-12-04 用户明确要求：欧·亨利《忙碌经纪人的罗曼史》的发布文案把结局写进了标题和简介开头，惊喜消失）。介绍原著时按原著的开场介绍。
- 小说项目付费制作前由用户审批原文对照、人物定型和分镜首帧。逐节拍比较原文与改编，指出删节及其对节奏、关键台词、道具和揭晓顺序的影响。按[人工审批流程](workflows/manual-draft-approvals.md)交付定妆和首帧审批。
- 用户要求「手动起草」「手动 draft」或明确交给助手逐步起草时，执行[手动起草的两次 HTML 审批](workflows/manual-draft-approvals.md)。先编写分镜脚本，定妆后交人物 HTML，收到该版明确通过才制作分镜首帧（每镜一帧）。首帧完成后另交逐镜 HTML，收到该版明确通过才进入粗剪。每个审批点交付可独立打开、内嵌图片的 HTML，然后停下来等用户。
- 只有用户或操作员明确要求制作 footage 时才调用 `video make-footage`。
- 首帧即真相：图生视频 take 从关键帧继承一切——画面里不该出现的人/物必须先从关键帧里去掉，只改生成提示词拦不住参考帧；修 take 前先目检首帧，首帧有错就先重出关键帧、再重出 take（2026-12-05《毛大福》scene-14b：清朝官服只改提示词重出一次无效，重出首帧后才修掉）。
- 定妆时同步选定有台词角色的中英文音色，并记录选声依据。
- 新项目未指定图片风格时，按[图片风格选用](references/rendering-and-visuals.md#图片风格选用)比较不同预设，多试近期少用且适合题材的风格。剪纸（paper-cut）和木刻（woodcut）静态感强、不适合动态展示，少用；仅当题材确实需要且用户点名时才选（2026-12-20 用户反馈）。
- 用 `video status` 和 run 日志核对进度。在生产日志里补记 CLI 未捕获的操作、用量、耗时和可核实的费用。
- 首选 MiniMax。手工出图时，先实际尝试主服务。备用服务必须支持场景所需的参考图，以保留角色身份。使用 OpenAI 需要明确选择。
- 混合方案（2026-12-20 用户确认）：`image_provider: hybrid` 时按镜头选模型——常规镜头走 base（minimax），同框多角色、作者标记的关键镜头、审核否决需要重画的镜头走 key（openai）。规则只有一份（`packages/make/src/scene-image-routing.ts`），出图、干跑预估表和审稿页读同一份。不要自行改写规则；改策略改 `config/llm.yaml` 的 `routing.scene_image.hybrid`。（2026-12-31 芙蓉屏记实证）`STYLE_CAPABILITY.minimax = "flat-only"`：gongbi 等非扁平风格在 hybrid 下整片判 style-lock → 全部走 key（openai，40 张账单）。锁 base 前先查 `scene-image-routing.ts` 风格能力表；非扁平风格想走计划内 minimax，先议 base 换 `minimax-h3`。
- 场景角色多于 1 个时用 H3-Image（2026-12-12 用户规则）：image-01 只收 1 张 subject reference，装不下多角色；`routing.scene_image.reference_fallback` 已把多 reference 场景路由到 `minimax-h3`（edit 端点 1–16 张 reference，每人挂定妆图）。单角色场景仍走 image-01，多张 reference 不再砍成 1 张。
- 出图额度纪律（2026-12-26 用户明确要求「避免再犯这种错误，浪费余额」，鲤鱼项目三日内连烧三个配额窗口后定）：①新项目/新语言版/竖屏版**第一批图之前**就在 article frontmatter 锁死 `image_provider`（单一模型），禁止默认链混装——uniform 断言到成片期才拒，返工一批帧等于烧双份钱；已开工项目再改锁会把全部缓存判 stale，只能用 `assets/images/scene-routes.yaml` 增量 pin。②批量出图前先 `video credits` 核余量，窗口不够就排队，不开工。③出图一律 `IMAGE_POOL=1` 串行：默认 8 并发撞限流窗并自我续期。④探测额度只许零成本手段（`video credits`、失败日志的 `! quota/balance` 行），**禁止拿真出图当探针**——探针成功即烧一张。⑤任何可能重出帧的操作（storyboard 重派生、visuals 重跑、reject）之前，先备份 `assets/images/*.jpg *.cache.json` 并 `ls | wc -l` 核张数；备份不核数等于没备份（鲤鱼 cp 静默失败，已批帧最后靠审批页 HTML 的 base64 内嵌捞回）。⑥重出集合先列镜号清单核对再跑：用 scene-routes 精准 pin 需要重出的镜，其余靠缓存保护；跑完核对 ⏳ 行数＝计划镜数，多了立即停。⑦后台循环用 `proc://<id>/kill` 正杀并确认进程表清空；pkill 不净的僵尸循环会持续重撞限流、把冷却窗无限续期。⑧配额是 **5 小时滚动窗口**（2026-12-28 用户出示账单面板实证），没有固定钟点重置——「重置点」读数两天不兑现的根因；补量释放时刻 = 窗口内最早一次用量事件 + 5h（20:05 单张成功、14:49 竖屏放量均由此解释）。预报恢复时间按事件回溯算，不要按钟点猜；`video credits` 的百分比是窗口余量。
- 外语版只用 `video translate <项目> en-US --voice <MiniMax 音色>` 建 `l10n/<lang>/` 变体，再用 `video make <项目> --lang <lang>` 出片；不要手工复制项目当外语版（2026-12-26）。译文的 `visual:` 逐字节固定为原文，图片缓存键才命中、14 张图零花费共用；手工复制的项目把 `visual` 译成外语后，缓存全部落空、整批重出。`--voice` 不给会落到 Edge 默认音色（英文 MiniMax 系统音色是 `English_expressive_narrator`）。`translate` 不复制 `storyboard/overrides.yaml`：主项目手写的转场等字段要在 l10n 的 `storyboard/storyboard.yaml` 再写一份；声音脚本和 `_src/` 声音源也要复制进 l10n 根，但**不要**复制按原文配音时长建的 stem 和 `release.wav`——配音后重跑 `sound/build.mjs` 生成。
- storyboard 审批不绑定内容（2026-12-27 实测）：`checkpoints/storyboard.yaml` 只记状态和时间戳，没有哈希。改了配文、`storyboard.yaml` 或 `overrides.yaml` 之后，旧审批照常放行，`video make` 不会再停在闸门前。改稿后要让人重新审，先让审批显式失效；否则成片是「新内容 + 旧审批」，不能当已审批的交付。
- 用户要求保留已生成的场景图时，在 `article.md` frontmatter 写 `historical_images: off`（l10n 变体单独写）。否则 `generate-visuals` 的历史图片检索一旦成功，会把画面含真实作品的镜头换成图库照片并重写该镜——不花出图额度，额度日志看不出来；检索时好时坏，已审批的图可能隔天被换。每次 `make` 后用哈希核对图片没变。
- 旁白长度不是渲染约束（2026-12-26 修复）：渲染器逐条显示字幕，每条 ≤ 2 行，长旁白按句、词边界再切分，从不截断——一镜 40 秒配 180 字 / 100 个英文词是正常的。`video translate` 曾按「整镜 ≤ 4 行」把英文版砍到每镜 30 词，该缩短链已删除。起草和改写都不要为了「字幕放不下」删事实；`CAPTION_BLOCK_MAX_LINES` 只是测量值，任何地方都不得据它删内容。
- For end-to-end creation, follow [the project lifecycle](workflows/project-lifecycle.md). Load it when operating commands or handling draft/review/revise.
- If a user asks about visuals, image generation, captions, or rendering behavior, load [rendering and visuals](references/rendering-and-visuals.md).
- For provider selection, package boundaries, or runtime pitfalls, load [CLI and runtime reference](references/cli-and-runtime.md).
- 开头 hook 与早期留存：改写/评审开头、解读 3 秒/10 秒留存数据前，读 [hooks and retention](references/hooks-and-retention.md)（六种 hook 机制、payoff+问题标准、留存诊断、prompt 落点）。
- When the CLI or prerequisites fail, load [setup and installation](workflows/setup-and-installation.md), then run its checker.
- Use `--fake` for offline/keyless pipeline checks. Do not claim a command or render succeeded unless it was run and its output inspected.
- Use the [render and QA verification prompt](#render-and-qa-verification-prompt) when inspecting rendered media or benchmarking the renderer.
- Prefer `video draft` and `video make` for the standard create-and-render path; use focused commands only when the requested stage is clear.
- Ask before a paid generation only when an important choice is genuinely unspecified and the ask protocol is available; otherwise honor explicit flags and project frontmatter.
- 视频发布时，中文和英文横屏完整版都上传 YouTube，默认设为私有，由用户在 Studio 改为公开。中文完整版投 B 站时也照常上传 YouTube，无需再确认（2026-11-30 用户明确要求）。
- 新生成的中文成片进入发布阶段时，同步发布微信视频号，默认所有人可见，不显示位置。欧·亨利中文作品发布后加入「欧亨利短篇」。按[视频号发布规则](workflows/project-lifecycle.md#微信视频号发布规则)核对回执和合集。发布通路（2027-01-01 更正）：python 直连（scripts/wechat-upload.py，协议走 channels_publisher.py）**当前可用**——12-23 的「auth_data 一律 300334 = 反爬」实为 cookie 文件只抓到裸 sessionid（匿名会话形态）[推断]：2027-01-01 重扫后直连两部发表成功。300333/300334 = 登录态失效/不完整，publishWechat 已内置自愈：自动跑 scripts/wechat-cookie-refresh.py 并重试至多 3 次（解释器可设 WECHAT_REFRESH_PYTHON 覆盖）；300002 = 内容过滤，绝不重试。12-23 曾据误判改走 playwright 已登录 profile + 页面内 fetch（`~/.config/ai-video-factory/wechat/publish_browser.py`），通路保留备用；上传页 UI 在 playwright Chromium 里不渲染，不能走 setInputFiles。已知坑：① post_create 返回 300002 = 内容过滤或限频（同标题+简介 40 分钟内多次重试必拒），换温和文案 + 冷却 ≥20 分钟后重试即过——但（2026-12-31 芙蓉屏记实证）四种文案 × 6.5h 全部 300002 而 CDN 上传正常：web 通道对 AI 生成内容系统性拒绝，疑似 post_create 强制 AI 声明字段。**AI 生成片的微信发布直接手机端**，web 通道仅用户点名时试一次、300002 即停，不再换文案循环；② 新片进合集要等审核，`mod_collection_feed` 需带重试轮询；③ md5sum 必须用视频上传任务的 taskId（不是文件内容 md5，也不是新 UUID）。平台域操作（合集管理等 cgi-bin 域）用 `~/.config/ai-video-factory/wechat/wechat-batch.py`：单可见窗口「探测→必要时扫码一次→批量执行→关闭」，登录判定用 URL + fetch 探测，不要按页面文案判定、不要反复开窗重扫（2026-12-23 教训）。platform 与 micro 是两把独立会话，platform 约 12h 过期：发布（micro）成功不代表合集（platform）可用，先 `wechat-batch.py doctor` 体检再操作；`mod_collection_feed` 300002 = 视频审核中，只能等审核通过后重试。
发布时处理 AI 标注与原创声明（2026-12-30）：web 发布 API 无 AI 标注字段（取证见发布规则第 9 条），在移动端发表页「添加标注→含 AI 生成内容」补标或等平台识别自动补充；原创声明由 `publish_browser.py` 的 `WECHAT_ORIGINAL=probe`（默认）发布前探原创权益后自动决定，权益未开通自动降级不声明。web 发布 API 无草稿位：post_create 全直发常量，成功即公开，第 8 步仅兜底翻公开（平台实有 visibleType 分级 1=公开/2=仅粉丝/3=仅自己，同协议项目 weixinshipinhao_publisher 实证；2026-12-31 用户决定：上传成功即止，不做发布后可见性操作）。
- B 站默认只投稿中文成片，且**自动投稿已实现**：`python3 scripts/bilibili-upload.py <项目名> [--dry-run]`（biliup 非官方接口；项目名不带 projects/ 前缀；Cookie 在 ~/.config/secrets/biliup-cookies.json，约 30 天过期，过期后 `--login` 重扫；分区表内置，人文历史=228）。英文版按需手动投稿，先用 `video bilibili projects/<id>/l10n/en-US` 准备文案，再到 B 站创作中心上传。
- 知乎发布计划已于 2027-01-01 彻底清除（用户指令）：不再出 zhihu 手动上传包，`scripts/zhihu-upload.py`、`docs/zhihu-kits/` 已删除。历史取证见 docs/RELEASES.md。
- 抖音发布计划于 2027-01-01 临时停用（用户指令，恢复等待通知）：`backlog auto` 已摘除 douyin-zh/douyin-en lane；`video douyin` 命令保留未删。
- Shorts 是发布的缺省一环，**不要问，直接出**（2026-11-26 用户明确要求：shorts 是缺省应该出的，以后不要问）。每次发布都出 zh + en 两条竖版 Short 并上传 YouTube（私有，人工改公开）：`video vertical <project>` → `video shorts <vertical project> --upload`。`--upload` 需要 YouTube 凭据；无凭据时 clip 仍留在磁盘上，返回非零。
- 长度与画幅规格（2026-12-21 数据，2026-12-22 更新）：YouTube 主片 2-4min 或 10min+，**避开 4-10min 死区**（完播 15%、0.1-0.2 播放/天）；B 站版本 4-10min；竖屏 Shorts 目标 ≤60s。英文版起草/翻译按英文语速收紧目标时长（约 zh 目标 ×0.8），否则落死区（2026-12-31 芙蓉屏记 en 276s 实证；系数待下片校准）。微信竖屏短版只做知识/军事/组织管理类且**竖屏先制作、先发**（横屏隔 1-2 天补，2026-12-22 用户决定）；**文学改编不出微信竖屏短版**（同片配对横屏是竖屏的 5-25 倍）；B 站不出竖屏专版；合集（10-20min）先发微信；超 3 分钟的加长竖屏在 YouTube 作普通视频上传（Shorts 官方资格 ≤3min）。详见[画幅与平台分工](workflows/project-lifecycle.md#画幅与平台分工2026-12-21依据-2026-12-21-频道分析--微信同片配对)与[长度规格](workflows/project-lifecycle.md#长度规格2026-12-21数据docsanalytics2026-12-21-reportmd)。
- 片长过长时的提醒（不是规则，是否调整由用户裁决）：起草片长 ≥180s（尤其超微信 271s 窗口）的项目时，向用户复述完播-时长数据再继续——视频号文学横屏五点拟合（2026-12-24）：完播% ≈ 27 − 时长秒/20，即 75s≈25%、107s≈22%、162s≈18%、208s≈20%（超预期 +3.3pp）、350s≈10%；长片完播低是时长红利所致，绝对观看时长反而更高（~35s vs ~23s），横屏长片仍是流量主场，勿据此自动改短。超预期 hook 模式两个：悬念实体+声画错位开场（拆楼人）、可引用的讽刺前提+中段递进荒诞（蒋济亡儿）。数据与判读式（带外 ±3pp 才算内容信号）见 docs/analytics/2026-12-24-report.md。v2（2026-12-28，LOO 验证）：该线性**仅限微信文学横屏**（LOO-MAE 2pp）；YouTube 文学横屏完播与时长解耦（n=36，corr −0.09，均值基线 36.5%±12pp），勿把微信线外推到 YouTube（v2 前英文版预期曾据此低估一半）。模型与比较见 docs/analytics/2026-12-28-completion-model.md。
- 起草模型规则（2026-12-22 用户确认）：第一轮起草用高级模型（GPT/Gemini，`config/llm.yaml` 的 `generator_pool: [openai, gemini]`，`allow_paid: true`）—— 高保真初稿省掉重写轮，总费用反而低；质量门重生成为**外科手术式**（`draft-article-revise.md`：只改 judge 指向的部分，其余逐字保留），同一高级模型执行；judge 仍是 MiniMax，保持跨模型评审。小说类起草后另过底本对照闸门（见[手动起草审批](workflows/manual-draft-approvals.md)）。
- 质量门可能被额度跳过（2026-12-26）：`projects/<id>/article-review.yaml` 的 attempts 全是 429、`passing: false` 时，稿件从未被评审，不能当成已过闸（《AI 把活儿干完了，人为什么反而空了？》的旧稿就是这样出的片，用户反馈「没有说服我」）。MiniMax 不可用时按 `config/llm.yaml` 的 `judge_chain` 取第一个不是作者的可用模型补评；评审自身有 ±2.5 左右的浮动，多评几轮看走势，不要只看一次。
- 只改配文、保留场景图（2026-12-26）：图片缓存键只含 `visual`、风格、镜号、尺寸，不含旁白和标题。逐字保留每镜 `visual`、镜数和顺序，`video make --dry-run` 应给出 `images: all N cached`。同步 storyboard 直接调 `syncStoryboardFromArticle`，不要为此跑 `video make`——MiniMax 额度为 0 时它的 TTS 步会降级到 Edge 并记进 MiniMax 缓存。同步时磁盘上 storyboard 的时长永远赢过文章计划并被提取进 overrides：配音前要改计划时长，`article.md` 和 `storyboard.yaml` 两边一起改。
- 选题池随每周 `video analytics` 清理（2026-12-21）：judge 判 `eligible: false`（重讲成片）的条目直接 `video backlog drop`；报告 §2 供给不足的赛道跑 `video backlog harvest` 补采。
- 起草完成即给完播率估计（2026-12-28 用户要求）：`article.md` 落盘后立即用 v2 模型给该稿的预计完播率——按 article/plan 的预计成片时长估：微信文学横屏 完播% ≈ 27 − 时长秒/20（LOO ±2pp）；YouTube 文学/知识横屏为常数基线 36.5% ±12pp（时长解耦，勿用线性外推）；竖屏/Shorts 不适用该模型。渲染完成后按实际时长重估一次；实测与估计带外 ±3pp 才算内容信号。模型依据见 docs/analytics/2026-12-28-completion-model.md。
- 起草硬规则：故事类结尾纪律 + 引文不进旁白 + 中段递进 + 字数取下三分之一（2026-12-29 用户实测确认）：红线 6%@199s（预测 17.0，**−11.0pp**）、山月记 4%@210s（预测 16.5，**−12.5pp**）——首次大幅带外，实锤分布式讲课腔（非时长算术）：卷号引文进旁白（scene-3 念「据《旧唐书》卷一百四十一」）、尾部议论块占旁白 24%（复盘+出处+寓言 3 场）、单反转后无续看理由。已改 `packages/prompts/prompts/draft-article.md`：①故事类高潮即结尾，解决后议论 ≤1 场 ≤40 字，出处/书目进 caption 不进旁白；②中段递进升级（蒋济亡儿式），禁单反转平铺；③叙述量取区间下三分之一（实测 TTS 低至 232 字/分：180s 目标取中位 796 字实测 206s）。选书同向：递进荒诞/复仇救援强钩优先（庚娘 95/无双传 90/白猿传 85 均此式），单反转小品不入池。
- 排产门槛（2026-12-25 用户确认）：只拍客观分 `judge.absolute` ≥ 85 的条目（面板五维量规均值，跨批次可比）；低于门槛的留池不排产、不 drop。judge 同时给出池内相对分 `judge.score`（用于排产顺序）与客观分，两者语义不同不可混用。
- 手工发布后 lane 回执要自己入账（2026-12-27）：`video youtube --upload` 只打阶段进度点（`publish-yt-<lang>`），`scripts/bilibili-upload.py` 什么都不写；两者的链接和回执都只有 `backlog auto` 会调 `recordLinks` / `recordPublish`（`packages/cli/src/backlog-store.ts`）写进 `links` / `publish`。`video backlog record` 只收小说闸门，不收 lane。手工发布完按 lane 调这两个函数入账（按 `entry.project` 匹配，`backlog add` 不写 `project` 字段，要先补上），再把 `status` 改 `drafted`、`progress.closed` 打上，否则 `backlog auto` 会把已发布的片子当开放选题。lane 名沿用库里的：`bili-zh`、`yt-zh`、`yt-en`、`shorts-zh`、`shorts-en`。AI/软件工程题材按规则不发视频号。
- 发布完成即收尾清理（2026-12-13 用户明确要求，已加入发布流程）：全部渠道上传完、backlog 回执与链接齐备并 sync 到 Cloudflare 后，删除 `projects/<id>/` 本地目录，不保留 master。步骤与老项目补记录规则见[发布收尾](workflows/project-lifecycle.md#发布收尾回执入账--清理项目目录2026-12-13)。

- 动镜纪律：一场最多一个动镜镜头，4–7s，剩余时长用静帧+push 的相邻分镜补足（2026-12-29 用户确认，《无双传》实测：整场动镜 21s 花 21s× 单价只为一个运动意象）。实现=在文章层把动镜拍拆成独立短场景（scene_9a 动镜 6s + scene_9b 静帧 14s），不做整场动镜；生成前先问「这段运动是否承载叙事意义」，默认答案是否——兵变烛光、卷轴假死这类静物场永远静帧+push。
- 风格注册表纪律（2026-12-30 全量审计后确立）：`packages/prompts/prompts/image-styles.yaml` 每条定义必须含媒介物理（绢本/木刻/胶片年代等表面语言）+ 反照片 negative + 反易混邻居 negative + ≥300 字符 suffix；`packages/prompts/src/image-styles-lint.test.ts` 把这些钉成 CI 门，新风格入表先过 lint。扩写 brief 模板（draft-image-prompt.md）Style 段永远领头——1500 字符钳制从尾部截断，风格合同放后面必被砍。

## Render and QA verification prompt

> 先用一句话复述交付目标。用同一个样片验证改动。性能改动在相同渲染设置和缓存条件下对比前后耗时。画面改动附上受影响时间点的关键帧，字幕或音频改动检查对应片段。交付时列出运行的检查、结果和仍待验证的项目。

Use the QA report and contact sheet from `video qa <project>` when checking a rendered video.

## On-demand material

- Procedures: [project lifecycle](workflows/project-lifecycle.md), [setup and installation](workflows/setup-and-installation.md)
- Technical references: [`references/`](references/)
- Executable setup checker: [`scripts/check_setup.sh`](scripts/check_setup.sh)
