# Backlog 与分析数据入库：概要设计（2026-12-11）

把「选题池」和「分析数据」写进数据库。本文件是概要设计 + 取舍 + 裁决记录，供评审，不含实现计划。

> **2026-12-11 裁决**：① DB 为真源（`backlog.yaml` 降级为导出物）——选项 B；② 落地顺序从阶段 0（数据体检）开始。阶段 0 已完成，结果见 [附录 A](#附录-a阶段-0数据体检)。
> 本文原推荐「保留 YAML 为真源 + 只入分析侧」。用户选择 DB 为真源，本文已按该裁决改写；被放弃的方案保留在 §3 供对照，代价见 §6。

## 1. 现状（已核实的结构）

| 数据面 | 文件 | 规模 | Git | 写入者 |
|---|---|---|---|---|
| 选题池 + 回执 | `backlog.yaml`（schema `backlog/1`） | 264 KB / 4534 行 / 148 条 | 追踪 | `packages/cli/src/backlog-store.ts` |
| 渠道分析原始行 | `docs/analytics/<date>-data.json` | 6 份，每份是当时的全量（272 → 484 行，76 → 129 KB） | **忽略** | `channel-analytics-pull.ts` |
| 渠道分析报告 | `docs/analytics/<date>-report.md` | 9 份，13–15 KB | 追踪 | `channel-analytics-analysis.ts` |
| 评审运行 | `runs/backlog-judge.yaml`、`runs/backlog-judge-panel.yaml` | 每次全量排名 | 忽略（`runs/` 整体忽略） | `backlog-judge-cache.ts` |
| 评审原始轨迹 | `runs/backlog-judge/<ts>-<rand>/ranking.json`（74 KB）+ `prompt.txt`（33–66 KB × 15） | 忽略 | — | `backlog-judge-panel.ts` |
| 步骤日志 | `runs/*.yaml`（顶层 103 份）、`projects/<slug>/runs/*.yaml` | schema `RunRecord`（`@video/workflow`） | 忽略 | `writeRun()` |
| 经验教训 | `learnings/lessons.yaml`（schema `learn-lessons/1`） | — | 追踪 | `packages/learn/src/store.ts` |
| 选题页 | `backlog.html` | 52 KB | 忽略 | `backlog-html.ts` |

148 条的状态分布：`drafted` 58 / `proposed` 45 / `dropped` 42 / `idea` 3。

一条 idea 上的字段分两类：

- **人写**：`topic`、`note`、`anchors`、`content`、`source`、`created`、`kind`、`lang`
- **机器写**：`status` 迁移、`judge{score,rank,eligible,judged_at}`、`project`、`drafted_at`、`drafting_at`、`drop_reason`、`progress{stage→timestamp}`、`publish{lane→receipt}`、`links{lane→url}`、`quality{sfx,voice,at}`、`duration`、`defects`

写路径：全量读改写。`saveBacklogStore()` 每次把整份 YAML 序列化回磁盘；约定是单用户 last-writer-wins（同 `state.yaml`）。读路径：每个问题都要手写一段 TS 解析 YAML 再自己 join。

**仓库里目前没有任何数据库**：`packages/*/package.json` 零驱动依赖，`packages/*/src` 无 `sqlite` / `CREATE TABLE` 命中，最接近持久化的是 `projects/<slug>/decision-log.jsonl`（JSONL 追加日志）。

## 2. 现在真正卡在哪

1. **分析数据是全量快照，不是时间序列。** 每份 `-data.json` 都重抄当时的全部行（272 → 484 行，76 → 129 KB）；`video analytics` 的「与上次相比」靠比对两个整份 JSON。回答不了「这条视频发布后第 3 天有多少播放」——那需要逐次观测。
2. **评审证据只能以「markdown 报告的头 6000 字符」喂给模型。** `backlog-score.ts` 的 `evidenceExcerpt()` 在第一个 `## 2.` 处截断并硬切 6000 字符；2026-11-25 已经因为这份截断让模型把同一条目列了两次（代码注释记录）。数据在本地却不可寻址。
3. **机器写的回执塞在每条 idea 的嵌套字典里。** `progress`/`publish`/`links`/`judge` 是四个随时间变化的事实，被摊平成文档内的可变状态，无法用一条查询问「产出过哪些、投过哪些、评过分」。
4. **每次回写 = 264 KB 全文件重写**，并发下 last-writer-wins 会静默吞掉另一条记录。
5. **跨域 join 靠文件系统约定**：`backlog-stats.ts` 用 `article.md` / `output/final-mixed.mp4` / `bilibili/bvid.txt` 是否存在来推导「已起草 / 已渲染 / 已发布」三档；`channel-analytics-analysis.ts` 的供需分析（`GLUT_SUPPLY` / `THIN_SUPPLY` 阈值）反过来读选题池的各赛道存量，把「供」和「需」拼成一张表。

### 2.1 已存在的口径冲突（必须先定，否则库设计无从落地）

`docs/USAGE.md` 同一节里两句话互相矛盾：

- §15 开头：「`backlog.yaml` … the single human-editable idea store. Everything else (scores, hit rates) is derived at read time and **never written back**.」
- §15 评审段：「Each judge verdict is **stamped into `backlog.yaml`** — one `judge:` block per entry (`score` 1–100, `rank`, `eligible`, `judged_at`)」

代码站在后者：`backlog-judge-panel.ts:641-654` 把 `judge:` 块写进 `backlog.yaml` 再整体保存（148 条里 86 条带评分）。也就是说「派生 vs 回写」这条边界在文档层已经糊了。

**裁决给出的答案**：DB 是唯一真源，任何字段都不再「派生」。`backlog.yaml` 变成导出物，只保留三个用途——人读、Git diff 留痕、沿用现有 Cloudflare 灾备通道。`docs/USAGE.md` §15 需要随实现一并改写。

## 3. 三个候选与裁决

| | A. 派生索引 | B. DB 为真源 ← **已裁决** | C. 只入分析侧 |
|---|---|---|---|
| 真源 | YAML 不变 | DB | YAML + DB 混合 |
| `backlog.yaml` | 继续承载全部字段 | 导出物（人读 / diff / 灾备） | 只留人写字段，机器写的回执进库 |
| 写路径改动 | 只加 ingest 钩子 | 改全部 mutation + 所有读方 | 改 record* 五处写点 |
| Git 约定 | 保留 | 破坏（二进制无法 diff/merge） | 保留（YAML 仍是选题真源） |
| 收益 | 查询能力 + 时间序列 | 同 A，且消除整文件重写 | 时间序列 + 评审证据可寻址 |
| 代价 | 双源需一致性自检 | 迁移面最大，灾备路径要重写 | 需一个 join（idea ↔ 事实表） |

**裁决：B（DB 为真源）。** 放弃 A 的理由：双源镜像仍要维护两套写入顺序，收益却只有 A 的八成。放弃 C 的理由：C 是 A 的子集，选 C 等于把「回执归 DB」这件事拖到第二阶段，而用户已经决定 DB 是唯一真源——那就一次切干净。

代价按 §6 逐条列，全部要在阶段 1 之前落地缓解措施。

## 4. 目标设计（DB 为真源）

### 4.1 分层

```
唯一真源（不进 Git，本地 + 灾备副本）
  data/factory.db       SQLite：选题、回执、评审、度量、步骤日志、教训

导出物（人读 / diff / 灾备推送）
  backlog.yaml          从 DB 导出的选题视图（人可读、可 diff）
  docs/analytics/<date>-report.md
  backlog.html（忽略）

仍然是人写的真源（不进 DB 的创作内容）
  article.md / storyboard.yaml / character.yaml ...
  learnings/improvement-proposals/*.md   人写的审计 markdown
```

单一方向：一切写入先进 DB；导出物由 DB 生成，不接受反向编辑。

### 4.2 表

| 表 | 主键 | 内容 | 来源 |
|---|---|---|---|
| `ideas` | `id` | 选题全字段（含 `topic`/`note`/`anchors`/`content`/`status`/`project`/`judge`…），逐字段对应今天的 YAML | `backlog.yaml` 导入 |
| `idea_events` | `(idea_id, stage, at)` | `progress` 回执（`make-zh`/`publish-yt-zh`/`closed`…） | `backlog.yaml` 导入 + 运行时写入 |
| `publish_receipts` | `(idea_id, platform, lane)` | `publish`/`links`：标题、简介、URL、视频 id、时长、可见性、发布时间 | 同上 |
| `videos` | `(platform, video_id)` | 频道作品维度：标题、时长、发布日、赛道、语言、是否 Shorts | `docs/analytics/*-data.json` |
| `video_metrics` | `(platform, video_id, observed_at)` | **时间序列**：播放/赞/评/投币/收藏/转发/弹幕/完播/订阅，每次观测一行 | 同上 |
| `judge_runs` | `run_id` | 时间、provider 路由、prompt 版本、输入指纹、原始轨迹文件路径 | `runs/backlog-judge*.yaml` |
| `judge_rankings` | `(run_id, idea_id)` | 名次、`eligible`、`score`、`reason`、双编辑分歧、是否稳定、`retells` | 同上 |
| `lessons` | `id` | 经验教训（`scope`/`statement`/计数/首末次） | `learnings/lessons.yaml` |
| `run_steps` | `run_id` | 步骤日志，字段照抄 `@video/workflow` 的 `RunRecord`（`packages/workflow/src/runs.ts:11-48`），不另造一套 | `runs/*.yaml` + `projects/*/runs/*.yaml` |
| `schema_version` | — | 表结构版本 + 迁移序号 | — |

`video_metrics` 是唯一一张「以前根本不存在」的数据表——它是把快照变成序列的那一步。

`runs/backlog-judge/<ts>/ranking.json`（74 KB）与 `prompt.txt`（33–66 KB × 15 份）体积大且是原始证据：库里存结论 + 文件路径，原始文件留在磁盘，不搬进 DB。

### 4.3 写路径

| 现在 | 之后 |
|---|---|
| `saveBacklogStore()` 全量重写 YAML | 单事务 UPSERT 进 `ideas` / `idea_events` / `publish_receipts` |
| YAML 是真源，agent 可直接编辑 | **agent 不再直接编辑 YAML**，一律走 `video backlog add/drop/approve/record/reset`（CLI 本来就有这些动词） |
| `video analytics` 写 `-data.json` 全量快照 | UPSERT `videos` + `video_metrics`；`-data.json` 降级为本地调试快照（可停写） |
| 「与上次相比」比对两个整份 JSON | 查 `video_metrics` 里 `observed_at < 今天` 的最近一次 |
| `evidenceExcerpt()` 截 6000 字符喂模型 | SQL 按赛道/格式/语言聚合成受控行数的证据（仍是文本，仍进模型） |
| 写完推 `backlog.yaml` 到 Cloudflare | 写完导出 YAML 快照并推同一端点（`DATA_API_URL` / `DATA_API_TOKEN` 不变）——灾备契约不变 |
| `backlog stats` 靠文件系统判档 | SQL 聚合 |

### 4.3.1 落点：模块边界不动，只换实现

`backlog.yaml` 的物理 I/O 只有三个点：

| 点 | 位置 | 用途 |
|---|---|---|
| 读 | `backlog-store.ts:160-202` `loadBacklogStore` | 全部 CLI 与流水线读选题池 |
| 写 | `backlog-store.ts:285-287` `saveBacklogStore` | 全部写入点（整店保存） |
| 读原始字节 | `backlog-cloud.ts:47` | Cloudflare 灾备推送 |

调用点有 10 处读、16 处写，但**没有一个直接碰文件**——全部经过 `backlog-store.ts`。所以第一步只改这一个模块的实现：把「读 YAML → 内存 store」换成「读 DB → 内存 store」，把「内存 store → 整文件写」换成「内存 store → 差量 upsert（按 `id` 比对）」。调用点签名一行不动，16 个写点与 10 个读点的行为语义（approve/drop 的状态机、record 的回执盖章、`make` 的小说闸门 fail-closed）全部原样保留。

唯一不能照抄的是 `saveBacklogStore` 的「整店保存」语义：DB 版必须差量写，否则每次仍是全量 upsert（只是写进了库里，并发问题没解决）。差量逻辑放在 store 模块内部，按 `id` 做键、比对变更前后的事件流。

### 4.3.2 镜像的对账规则（阶段 1b 已落地）

阶段 1b 里 DB 是**镜像**，文件仍是真源，因此要有一条明确的对账规则，否则手改 YAML 会被镜像悄悄盖掉：

| 情况 | 谁赢 | 动作 |
|---|---|---|
| 文件没动（摘要一致） | **DB 回答读取** | 不写库；命令从 DB 取数据 |
| 文件动过（手改、导入） | **文件赢** | 库里按文件的顺序与内容重建（差量 upsert），再记下新摘要 |
| 库打不开 / 写不进去 | 文件赢 | stderr 报一行，命令照常走文件路径 |
| 库缺 `ordinal`（v1 遗留） | 文件赢 | 重建时补上顺序，不按 id 排序糊弄 |

摘要是 `backlog.yaml` 的 sha256，存在库里的 `meta` 表；「文件动过」= 摘要对不上。条目顺序存 `ideas.ordinal`——库必须按文件的顺序回读，不能按 id 排（否则 `backlog list` 的并列项顺序会变）。

**运行时要求**：`node:sqlite` 从 Node 23.4 起免 flag，Node 22 需要 `--experimental-sqlite`（CI 跑 Node 22）。所以 `node:sqlite` 是**按需加载**的：Node 22 上镜像不可用时，CLI 照常启动、走纯 YAML 路径，测试用 `skipIf` 跳过。

### 4.4 读路径

- `video backlog stats` → SQL 聚合（来源命中率、赛道 × 状态、投产比）
- 评审证据 → 一条 SQL 出「赛道 × 平台 × 格式」的行集，行数受控、可解释、不再靠截断
- 成本 → `run_steps` ⋈ `videos` ⋈ `video_metrics`，得到「每部片子花了多少、哪个赛道回本」
- `backlog.html` → 从 DB 渲染（今天从 YAML + judge 快照渲染）

### 4.4.1 `video db` 三个动词（阶段 1a 已落地）

| 命令 | 行为 | 退出码 |
|---|---|---|
| `video db import` | 从磁盘建/刷新 `data/factory.db`（选题池、6 份分析快照的 6 个观测日、lessons、run 日志、评审记录）。幂等：第二次跑只写变化的行 | 0 |
| `video db verify` | 库 vs `backlog.yaml` 的逐条比对。**库永远赢**，漂移打印出来，不自动修 | 0 无漂移 / 1 有漂移 |
| `video db stats` | YAML 答不了的那几个问题：状态分布、平台 × 赛道触达、评分最高的选题、一稿多 lane 的选题 | 0 |

库文件不进 Git（`.gitignore` 的 `data/`）；`backlog.yaml` 仍是人读的那份，库里的是它的镜像。

### 4.5 迁移、灾备与一致性

- **一次性导入**：148 条 idea + `idea_events` + `publish_receipts` 从 `backlog.yaml` 导入；6 份快照 → `videos` + `video_metrics`（按 `observed_at` 回填 6 个时间点）；`runs/*.yaml` + `projects/*/runs/*.yaml` → `run_steps`；judge 缓存 → `judge_runs` + `judge_rankings`；`lessons.yaml` → `lessons`。导入脚本幂等，可重跑。
- **导出契约**：`backlog.yaml` 由 `video backlog export` 从 DB 生成，schema 仍是 `backlog/1`（今天的字段一个不少），所以 Git diff 仍然是可读的变更记录。生成物是否入库由人工决定；灾备推送不依赖入库。
- **备份**：DB 文件不进 Git；两份保命——(a) 每次写后推 Cloudflare data API（沿用今天的端点与凭据），(b) 每日一个 `video db export --jsonl` 落盘。**DB 成为唯一真源后，备份不再是可选项。**
- **schema 版本**：`schema_version` 表 + 一个迁移函数；不做通用迁移框架。
- **并发**：SQLite WAL + `busy_timeout`；把「整文件 last-writer-wins」换成单事务 UPSERT。
- **缺失 ≠ 空库。** 今天 `loadBacklogStore` 把缺失文件读作空、写动词再创建（`backlog-store.ts:162`、`:524-528`）；YAML 当真源时这是安全的（空 = 没选题）。DB 不能照抄：**DB 文件缺失或打不开必须报错退出**，绝不当作空库——148 条选题会静默消失。损坏同样 fail loud（今天 YAML 损坏会抛「路径 + 解析错误」，不静默重写）。
- **闸门必须 fail closed。** `make-command.ts:109-125` 读选题池查小说三道审批闸门，解析失败就 exit 2（宁可停机，不放行付费生产）。换成 DB 后，DB 读失败必须同样 exit 2——这是安全语义，不是性能优化。
- **一致性自检**：`video db verify` 比对 DB 与磁盘导出物（以及导入前的 YAML 快照）的行数与逐条哈希，把漂移摆出来——沿用仓库「冲突摆出来，不静默覆盖」的惯例。
- **恢复演练**：真源是二进制，必须演练一次「从 Cloudflare / JSONL 导出恢复 DB」；YAML 时代靠编辑器就能救，这条路没了。

### 4.6 选型

- **`node:sqlite`**：Node ≥ 22.5 内置，零依赖，本机 v26.15.0 已验证 `node:sqlite` 可用（`Database`/`Statement`/`backup` 齐全）。缺点：22/24 上仍是实验特性，API 在小版本间有变动。
- **`better-sqlite3`**：同步 API 更稳、成熟；缺点：新增原生依赖，要编译。
- 两者都够用。倾向先用 `node:sqlite`（仓库现在零原生依赖），若 API 变动频繁再换。

### 4.7 明确不做

不做 ORM、不做通用迁移框架、不做多用户/多机、不改渲染缓存判定、不引入 HTTP API 层、不把 `article.md` 等创作内容搬进 DB、不删 `docs/analytics/*-report.md`（人读的 durable 产物）。

## 5. 优势

1. **时间序列第一次存在。** 「发布后第 N 天」类问题从「diff 两份 JSON」变成一条查询。
2. **评审证据可寻址。** 根除 6000 字符截断这个症状（不是把上限调大，是把数据变成可按维度取的行）。
3. **回执成事实表。** `progress`/`publish`/`links`/`judge` 不再是文档内可变状态，跨域问题（哪个赛道投产比最高、哪些 idea 评分高但没投）一次 SQL 就能问。
4. **写路径不再全量重写。** 一次 UPSERT 代替 264 KB 重写；并发从「静默丢记录」变事务——**这条只有 DB 为真源才兑现**，A/C 方案下 YAML 仍然是全量重写。附带修掉一个今天就有的洞：`saveBacklogStore` 是 `writeFileSync` 直写目标文件，**不是原子的**（对比 `writeJudgeCache` 用 tmp + `renameSync`，`backlog-judge-cache.ts:199-213`）；SQLite 事务顺带解决。
5. **消除快照重复。** 6 份全量快照共 2297 行（对应 481 部不同作品）→ 一张表 + N 次观测。
6. **复用已有灾备通道。** Cloudflare data API 已在跑（`backlog-cloud.ts` 推 `backlog.yaml`），导出的字节与端点都不变。
7. **零新依赖可选项。** `node:sqlite` 内置。
8. **查询能力是复利。** 现在每问一个问题就要写一段一次性 TS；入库之后是一组可复用的 SQL。

## 6. 劣势与风险

DB 为真源已裁决，所以下面第 1、2、8、9 条是**必然代价**，不再是要不要的问题；缓解措施必须与实现同批落地。

1. **破坏仓库最核心的约定。** 三个状态面（`state.yaml` / `runs/*.yaml` / `backlog.yaml`）刻意选文本：可 diff、可 merge、可被 agent 直接编辑、有 Git 历史。DB 是二进制：diff 不了、merge 不了、出了这台机器就没有「历史可查」。
   *缓解*：导出物保住了 diff 与人读；丢掉的是「直接编辑」和「文本级 merge」。agent 改走 CLI（`video backlog add/drop/record/...` 已是完整动词集）。
2. **双源/漂移风险。** DB 与磁盘上的 `backlog.yaml` 导出物会不一致（导出物可能是几小时前的）。
   *缓解*：导出物永远标着生成时间；`video db verify` 对比 DB 与最新导出物；**明确定义：DB 永远赢，导出物不作为输入**。
3. **迁移面大。** 写入调用点 16 处（`backlog-command` 的 add/approve-drop-reset/record、`backlog-harvest`、`backlog-judge-panel` 的盖章与 `--refresh` 清分、`backlog-auto` 的自动批准与盖章、`backlog-draft` 的 drafting/drafted/回退、`make`/`translate`/`vertical`/`shorts`/`youtube` 五个流水线盖章点），读点 10 处（`backlog-html`、`status-overview`、`make-command` 的小说闸门、`channel-analytics`、`backlog-judge-cache`、`backlog-draft`、`backlog-stats`、`backlog-status`、`backlog-score`、`backlog-command` 的 list）。测试面覆盖广。
   *缓解*：**物理 I/O 只有 3 个点**（§4.3.1），第一步只换 `backlog-store.ts` 的实现，调用点签名不动；再分阶段切换，双写期内旧读路径继续用 YAML。
4. **评审缓存指纹必须跟着改。** `judgeFingerprint()` 把整份 markdown 报告的内容算进哈希；证据来源从「报告截断」换成「SQL 聚合」后，同一份指纹会复用旧排名。
   *缓解*：换证据源时同步 bump `JUDGE_PROMPT_VERSION`（已是既有机制）并让指纹覆盖新的证据源。**这是最容易漏的一步。**
5. **收益可能小于成本（过度工程风险）。** 148 条选题、单用户、264 KB 文件——YAML 今天完全扛得住。真正痛的是「分析数据没有序列」和「证据不可寻址」，而不是「YAML 存不下」。
   *缓解*：阶段 0 的体检结果（附录 A）就是收益清单：10 条高频问题里 3 条今天答不了、3 条半能答。数据库要解决的是这 6 条，不是「YAML 存不下」。
6. **解决不了真正的瓶颈。** 分析侧的硬约束是拉取权限（YouTube Analytics API 未启用 → 完播率/订阅转化缺失）与样本量（一部分赛道只有 3–6 部片，中位数就是噪声）。DB 让这些数据更好查，不会让它们更准。
7. **单机单写。** SQLite 比 YAML 安全，但仍是单机文件；多机并行 agent、CI 与本地同时写的问题不解决。
8. **二进制难备份、难排障。** DB 坏了只能从 Cloudflare / JSONL 导出恢复；YAML 时代能用编辑器救。→ 备份与恢复演练必须与实现同批做（§4.5）。
9. **工具链摩擦。** 现有工具（prettier / eslint / grep / diff、agent 直接改 YAML）都假设文本；DB 需要新的查询入口，调试链路变长。
10. **单点真源。** 今天 YAML 坏了/git 操作失手还能手工改回来；DB 是唯一真源之后，「改数据」这件事必须走 SQL 或 CLI，误操作没有第二个后路。

## 7. 分阶段

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| 0 | 数据体检：列 10 条真会被问的高频查询，标出今天哪些答不了 | ≥3 条答不了 | **已完成**，见附录 A |
| 1a | 数据库侧落地：`packages/cli/src/backlog-db.ts`（schema + 导入 + 校验）、`video db import/verify/stats`、`.gitignore` 忽略 `data/`；现有 YAML 读写路径一行未动 | `video db import` 幂等；`video db verify` 零漂移；148 条 idea / 2297 条观测 / 182 条 run 日志入库 | **已完成**（2026-12-11） |
| 1b | 换 `backlog-store.ts` 的实现（读 DB / 差量 upsert），双写期内 CLI 同时写 DB 与 YAML；调用点签名不动 | 现有命令行为不变；`video db verify` 零漂移 | **已完成**（2026-12-11）：文件→DB 导入、镜像对账（文件动过则文件赢）、`ordinal` 保序、`node:sqlite` 按需加载 |
| 2 | 切换真源：写路径只进 DB；`backlog.yaml` 改为导出物；`docs/USAGE.md` §15 改写；评审证据改走 SQL 聚合；bump `JUDGE_PROMPT_VERSION` | 关闭双写后全流程（add/drop/record/judge/auto/publish/status）无回归；评审不因换证据源复用旧排名 | 待做 |
| 3 | 灾备收口：Cloudflare 推送改为推 DB 导出；每日 JSONL 快照；恢复演练一次 | 从 Cloudflare / JSONL 恢复出可用的 DB | 待做 |
| 4（不做） | 「多机 / HTTP API / ORM」等扩展 | —— | —— |

## 8. 仍需拍板的三件事

1. **导出物 `backlog.yaml` 还入不入 Git？** 推荐入（保留 diff 留痕），但改成「按需导出、人工决定何时提交」，避免每次写都产生 Git 噪音；灾备推送不依赖入库。
2. **备份节奏**：推荐每次写后推 Cloudflare（沿用今天的凭据与端点）+ 每日一个 JSONL 快照 + 每周一次恢复演练。
3. **agent 写入口**：推荐明确「agent 只走 CLI，不直接编辑 YAML」；已有的 `video backlog add/drop/approve/record/reset` 足够覆盖。

---

## 附录 A：阶段 0 数据体检

10 条查询来自仓库里真实存在的判断点（`backlog stats` / `backlog status` / `backlog auto` / `backlog judge` / `backlog harvest` / `channel analytics` / `video retrospect`）。

| # | 问题 | 今天怎么答 | 能答？ | 入库后靠哪张表 |
|---|---|---|---|---|
| 1 | 哪个来源的选题投产率最高 | `video backlog stats`（三档 tier 靠文件存在性推导） | 能 | `ideas` + `idea_events` |
| 2 | 下一个做哪个选题 | `video backlog auto` 读 judge 缓存 | 能 | `judge_rankings` |
| 3 | 评分高但还没投产的选题 | `video backlog list` 已按分数排序 | 能 | `ideas` |
| 4 | 某赛道供给 vs 需求 | `channel-analytics-analysis` 的 `supplyRows` + `countOpenByLane` | 能 | `ideas` + `videos` + `video_metrics` |
| 5 | 某视频发布后第 N 天的播放 | 只能比对整份 JSON 快照 | **不能** | `video_metrics` |
| 6 | 每部片子花了多少 / 哪个赛道回本 | `video retrospect <project>` 按项目列 run 成本 | 半（无跨项目/跨赛道汇总） | `run_steps` ⋈ `videos` |
| 7 | 哪个 provider/模型出的片子表现更好 | 两域分离，无 join | **不能** | `run_steps` ⋈ `videos` ⋈ `video_metrics` |
| 8 | 失败卡在哪一步 / 哪个赛道失败率最高 | `video backlog status` 列失败 run | 半（按项目，无按赛道/步骤汇总） | `run_steps` + `ideas` |
| 9 | 哪些选题与已发布片子重复 | judge panel 的 `retells`（在 `runs/backlog-judge/*/ranking.json`，未进 YAML） | 半（要翻 runs 目录） | `judge_rankings` + `publish_receipts` |
| 10 | 完播率 / 订阅转化 | YouTube Analytics API 未启用 | **不能（DB 也不解决）** | —— |

**结论**：3 条今天答不了（5、7、10），3 条半能答（6、8、9）——达到阶段 0 的验收线（≥3 条）。第 10 条是拉取权限问题，**不计入数据库收益**。

**收益清单（数据库真正要解决的就是这 6 条）**：发布后曲线、按赛道的成本与回本、provider/模型与表现的关联、失败步骤的分布、按赛道汇总的重复检测、按项目汇总的成本。
