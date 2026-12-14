# Backlog 数据库：阶段 2（切真源）与阶段 3（灾备）设计（2026-12-13）

在 [2026-12-11 概要设计](./2026-12-11-backlog-analytics-db-design.md) 的裁决（DB 为真源）之下，给出阶段 2 与阶段 3 的可执行设计。本文只写这两个阶段；阶段 0/1a/1b 已完成，不再复述。

**本文的每个数字都是 2026-12-13 在本机实测的**，不是估算。凡是引用实测的地方都写明命令或输出。

---

## 1. 起点：阶段 1a/1b 已经交付了什么

概要设计的阶段表把 1a/1b 标成「已完成（2026-12-11）」，仓库里的代码确认了这一点：

| 已交付 | 位置 | 实测 |
|---|---|---|
| `data/factory.db`，10 张表 + `schema_version`=2 | `packages/cli/src/backlog-db.ts:41` | `db verify` 输出 10 行计数 |
| `video db import / verify / stats` | `packages/cli/src/db-command.ts:285` | `--help` 列出三个动词 |
| 镜像读：文件摘要一致时由 DB 应答 | `packages/cli/src/backlog-store.ts:255-292` | `loadBacklogStore` 中位 **2.21 ms**，`readBacklogFile` 中位 **17.30 ms**（n=20） |
| `ideas` 表带 `ordinal`，保住文件顺序 | `backlog-db.ts` v1→v2 迁移 | DB 回读顺序与文件一致 |

实测行数（`node packages/cli/dist/index.js db verify`）：

```
ideas: 148   idea_events: 246   publish_receipts: 34   links: 197
videos: 652  video_metrics: 2823 judge_runs: 2        judge_rankings: 136
lessons: 6   run_steps: 203
```

`backlog.yaml` 289,037 字节 / 4,695 行 / 148 条，工作区状态分布 `drafted 62 / dropped 43 / proposed 42 / idea 1`，其中 43 条带 `judge:` 块。

**结论**：阶段 2 不是「建库」，是「换权威」。物理 I/O 仍只有三个点（`backlog-store.ts` 的读、写，以及 `backlog-cloud.ts` 的原始字节读），所以阶段 2 的爆炸半径由 `backlog-store.ts` 一个模块决定，不由 16 个写点决定。

---

## 2. 实测推翻的三条前提

概要设计有三个前提在实测下不成立。它们各自指向阶段 2 的一项具体工作。

### 2.1 「6000 字符截断」不是活 bug

概要设计 §2.2 与 §5.2 把评审证据的 6000 字符上限列为阶段 2 的主要动机，并把它列为「最容易漏的一步」（指纹变更 + `JUDGE_PROMPT_VERSION` bump + 重跑评审）。

实测（按 `backlog-score.ts:215` 的 `evidenceExcerpt` 逻辑，对全部 10 份报告）：

```
2026-11-03  1896 → 1896      2026-11-25  8062 → 2709
2026-11-04  1953 → 1953      2026-11-26  8597 → 2704
2026-11-11  1990 → 1990      2026-12-02  8661 → 2724
                              2026-12-09  8561 → 2707
                              2026-12-10  9578 → 2938
                              2026-12-11  9630 → 2872
                              2026-12-13 11342 → 3433
```

最大摘要 3,433 字符，**上限 6000 从未触发**。原因是 `evidenceExcerpt` 先在第一个 `## 2.` 处截断，6000 只是第二道保险。

2026-11-25 那个「同一条目列了两次」的事故，代码注释（`backlog-score.ts:208-214`）说的是**按字符数截断落在表格中间**，不是 6000 上限。修法就是现在的「在 `## 2.` 处断开」。

**所以**：阶段 2 的评审证据改造不是修 bug，是换证据源。换成 SQL 聚合后，证据行数由型号决定而不是由字符数决定，这个收益是真的；但「根除 6000 字符截断」这个说法要删掉，指纹与版本号那套仍然要做。

### 2.2 「成本 ⋈ 视频 ⋈ 度量」这条查询今天返回 0 行

概要设计 §4.4 承诺 `run_steps ⋈ videos ⋈ video_metrics` 给出「每部片子花了多少、哪个赛道回本」。按设计文档描述的路径实测，全连接返回 **0 行**。三处断点，逐个量出来：

| 断点 | 实测 |
|---|---|
| `run_steps.project` 与 `ideas.project` 用不同的 slug 词汇 | run_steps 有 3 个非空 project，ideas 有 57 个，交集 3 |
| `publish_receipts.source` 一列两义 | 34 行里 32 行是 11 位 YouTube id，2 行是项目 slug；全部落在 `wechat-*` lane |
| `videos` 没有 project 列 | `PRAGMA table_info(videos)` 无 project / idea 字段 |

按原设计接法实测：`run_steps→ideas` 106 行 → `→publish_receipts` 22 行 → `→videos` 0 行。

**但换一条接法就通**：`links.url` 里带平台视频号。解析后 162/162 条 youtube 与 bilibili 链接命中 `videos` 行（69 bilibili + 93 youtube 全中）；wechat 35 条不中，因为 `videos` 里 wechat 的 id 是 `export/...`，而链接是 `weixin.qq.com/sph/...` 短链，两者没有共同键。

用这条接法，概要设计 §附录 A 的问题 5/6/7 全部能答（2026-12-14 在本机按 §3.2 的接法复测）：

```
问题 5 发布后第 1–3 天的播放     → 163 个观测行，101 个视频
问题 6 每部片子花了多少           → 2 个项目：0.1265 USD → 6 部 / 278 播放；0.0987 USD → 3 部 / 171 播放
问题 7 哪个 provider 表现更好      → 4 行 provider
```

**这里修正概要设计的两个数字**（2026-12-14 实测）：上面的「0.759 USD → 2,502 播放」「minimax 1.727 USD / 9 部 / 1,653 播放」是**扇出**造成的假数——同一个视频被多个 idea 连到时，费用与播放被重复累加。0.759 = 0.1265 × 6（影片数），2,502 = 278 × 9（provider 数）。按「一个视频在一个项目里只算一次」重算，真实值是 0.1265 USD / 278 播放。**所以**：概要设计 §附录 A 的问题 6/7 数字全部作废，以本节为准。

**provider 一行里的数必须同源**（2026-12-14 实测后修正）：费用与播放如果一个按「该 provider 全部步骤」算、另一个按「能连上视频的项目」算，一行里就混了两批项目。代价 1.3073 USD 里有 1.2281 USD 花在没发布任何视频的项目上，而播放只算能连上的那部分。现在的取法是**每行只描述能连上视频的那批项目**，另一半单列成「花出去但连不上视频的钱」——`packages/cli/src/db-payoff.ts` 的 `providerPerformance` 与 `unattributedSpend` 两张表相加等于总账（实测：能连上的 0.2252 + 连不上的 2.0699 = 全部 2.2951 USD）。

**所以**：阶段 2 真正缺的不是「DB 当真源」，是**一条 idea 到视频的连接键**。这一条不补，切真源之后这三条查询照样是 0 行。

### 2.3 概要设计把 `run_steps.project` 归给了「project 目录」，但那些目录已经不在了

`importRunRecords` 从 `projects/<slug>/runs/*.yaml` 取带 project 的记录。实测：本机 `projects/` 是**空目录**，DB 里 106 行带 project 的 `run_steps` 在磁盘上**一个源文件都找不到**（run_id 形如 `bilibili-2026-12-10T20:56:34Z-001`，`runs/` 下没有，`projects/*/runs/` 下也没有）。

而 `docs/analytics/*-data.json` 与 `runs/` 都在 `.gitignore` 里（`.gitignore:19` 与 `:54`）。实测一次「只含被追踪文件」的新克隆再 `db import`：

```
✓ ideas: 148 written        ✓ analytics: 0 video row(s), 0 observation(s)
✓ lessons: 6               ✓ run records: 0          ✓ judge rankings: 0
```

**新克隆重建出 148 条 idea，0 条视频、0 条观测、0 条 run、0 条评审。**

**这是阶段 2 之前必须解决的**：一旦 DB 成为真源，而它的输入既不在 Git 里也不在备份通道里，那么「重建 DB」这条路在灾难时不存在。概要设计 §4.5 的「每日一个 `video db export --jsonl` 落盘」方向对，但「落盘」不够——磁盘没了，导出也没了。

---

## 3. 设计

### 3.1 分层：写权威在 DB，导出物在 YAML

```
写入：  CLI → backlog-store.ts → SQLite（唯一权威，逐行 UPSERT）
导出：  SQLite → backlog.yaml（由 DB 生成，人读 + Git diff + 灾备推送）
重建：  备份通道 → SQLite
```

三条方向各自独立：

| 方向 | 规则 | 今天的实测状态 |
|---|---|---|
| 读 | 只读 DB。YAML 是导出物，不是输入 | 已经是（`readThroughMirror` 在摘要一致时答 DB） |
| 写 | 只写 DB。YAML 由 DB 生成 | 今天反过来：先写 YAML，再 upsert DB |
| 重建 | 从备份通道恢复 DB | **不存在**。新克隆只能重建 148 条 idea |

阶段 2 把「写」和「重建」这两行补上。读已经是目标状态。

### 3.2 连接键：给 idea 一条到视频的路

这是 §2.2 的直接修复，也是阶段 2 唯一不可省的新增数据结构。

**当前的三张表各自说一半的事**：`links(idea_id, lane, url)` 有 idea 和平台但没有平台视频号；`publish_receipts(idea_id, lane, source)` 有 idea 但 `source` 一列两义；`videos(platform, video_id, ...)` 有视频但没有 idea。

**目标**：给 `links` 加两列，让一条链接自己说清「发到了哪个平台、平台自己的视频号是什么」。

```
links(
  idea_id      TEXT NOT NULL,
  lane         TEXT NOT NULL,   -- 'yt-zh' | 'bili-zh' | 'wechat-short-zh' ...
  url          TEXT NOT NULL,
  platform     TEXT,            -- 'youtube' | 'bilibili' | 'wechat' | 'douyin'
  video_id     TEXT,            -- 平台自己的视频号；反解不出时为 NULL
  PRIMARY KEY (idea_id, lane)
)
```

**为什么不新建 `publications` 表**（2026-12-14 实测后修正）：`links` 已经就是「一次发布」的表——主键 `(idea_id, lane)` 就是发布粒度，URL 也在里面。再建一张表装同一件事，就是同一个事实两个家（仓库自己的原则：Model the Domain / Separate Before Serializing Shared State）。两条实测理由：

1. **新表的键装不下这个缺口。** 主键若含 `video_id`，那 35 条反解不出视频号的 wechat 短链就**一条都进不去**（`video_id` 非空），缺口会从表里消失。留在 `links` 里、`video_id` 可空，缺口就是一句 `WHERE video_id IS NULL`——可数、可查、不会消失。
2. **计划自己的验收口径就是对着 `links` 写的**（「`SELECT count(*) FROM links = 197`，能反解出 `(platform, video_id)` 的 = 162」）。沿用 `links` 列，验收语句不必改写。

**视频号从哪来**：发布那一刻就有，不用事后猜。

- youtube / bilibili：URL 自带。`https://youtu.be/<11 位>`、`https://www.bilibili.com/video/BV<10 位>` 里就是平台自己的视频号（实测 162/162 条全部命中 `videos` 行，youtube 93 + bilibili 69）。**不用再读一遍 `upload.json` 与 `bvid.txt`**——那两个文件本来就是 URL 的来源，读成第二份就成了同一个事实两个家。
- wechat：短链 `https://weixin.qq.com/sph/<短码>` 不带视频号。它只存在于发布收据里，所以收据多带一列（`PublishReceipt.videoId`），由 `wechatReceipt()` 从 `upload.json` 的 `objectId` 抄进来。

**wechat 的 ID 冲突不存在**（2026-12-14 实测推翻）：本节原写「`videos` 里 wechat 的 id 是 `export/...`，而 `upload.json` 的 `objectId` 是裸值」，并要求把 wechat 行归一化成 `export/<objectId>`。实测：`output/` 下 50 个 `upload.json` 的 `objectId` **全部已经是 `export/` 前缀**（50/50），`videos` 里 wechat 的 79 条也全部是 `export/` 前缀，两边**本来就在同一个键空间**。真按原设计加一层前缀，反而会变成 `export/export/...`，把本来能连上的 38 条连不上。所以**不做归一化**。

**回填**：现有 203 条 `links` 里 166 条能从 URL 反解出平台视频号（youtube 95 + bilibili 71），其中 162 条命中 `videos` 行。剩下 37 条 wechat 链接是短链，URL 反解不出——**这 37 条只能靠 wechat 的发布记录回填，而那些记录已经随 `projects/` 一起没了**（实测 `projects/` 下 `upload.json` 数量为 0）。这是历史数据永久缺口，计划里如实标注，不假装能补。

### 3.3 写路径：从整店重写改成按行 UPSERT

**今天的并发丢写，已实测复现**。两个写者各自 `load → mutate → save`，后写的覆盖先写的：

```
writer W1 wrote status=dropped
writer W2 wrote project=projX
最终文件：status: dropped      ← W2 的 project 写丢了
```

同一个问题在 DB 层一模一样。`upsertIdeas` 的冲突规则是 `payload = excluded.payload`，整份 payload 覆盖：

```js
// writer A 改 topic，writer B 改 status，A 的改动被 B 覆盖
const final = { id:"x", topic:"original", status:"dropped" };   // A 的 topic 写丢了
```

**所以「切到 DB 就修好并发」是假的**。真源换到 DB，只把丢写从「整文件丢」变成「整行丢」。要真正修好，写入必须是**按字段**的，不是按 payload 覆盖的。

**目标写路径**：一次写入只声明它要改的字段。

```js
// 概念形态，不是最终签名
updateIdea(db, id, { status: "dropped" });   // 只碰 status
```

实现上，SQL 用 `json_set(payload, '$.status', ...)` 或等价做法，让两个写者改同一行的**不同字段**时互不覆盖。改**同一字段**时仍然后写覆盖，这符合仓库既有约定（`state.yaml` 同样 last-writer-wins），不追求更强语义。

**这一条改变了阶段 2 的形状**。概要设计 §4.3 说「把整店保存换成差量 upsert（按 id 比对）」——按 id 比对只能避免**没改的行**被重写，改了同一行不同字段的写者仍会互相覆盖。差量的粒度必须是**字段**，不是 id。

### 3.4 读路径：读只走 DB

`loadBacklogStore` 已经满足，但要加一条硬规则：**DB 缺失或打不开时必须报错退出，不得当作空库**。

概要设计 §4.5 已经写对了这条，代码目前是 `openMirror` 失败时打印一行警告继续走 YAML 路径（`backlog-store.ts:243-252`）。切真源后，这条分支必须变成抛错。

理由实测：YAML 缺失读作空是安全的（文件就是全部），DB 缺失读作空会把 148 条 idea 悄悄变成 0 条。

### 3.5 导出契约：YAML 由 DB 生成，且能逐字节复现

**实测：DB → YAML 的往返是逐字节相同的。**

```
db->yaml bytes: 213635   file bytes: 213635
BYTE-IDENTICAL: true
```

这条性质比概要设计要求的更强。概要设计 §4.5 要求「导出契约 schema 仍是 `backlog/1`，今天的字段一个不少」；实测说明还能做到**字节级一致**，也就是说导出物在 Git 里不会有任何无谓 diff。

两个前提要保住：

- **`ideas.payload` 是权威副本**，导出时从 `payload` 读，不从分列重建。分列（`topic`/`status`/…）只服务 SQL 查询。这条 `backlog-db.ts:373` 已经这么写了，保持。
- **`ordinal` 保住顺序**。导出按 `ordinal` 读，不按 id 排。

### 3.6 灾备：重建路径必须先存在，切真源才有意义

§2.3 的实测：新克隆重建出 148 条 idea，0 条视频、0 条观测、0 条 run、0 条评审。切真源之前，这条路必须先修。

**需要三样东西**：

1. **备份通道能装下 DB 导出**。实测 Cloudflare data API 的形状：`backlog` 命名空间只放**一个** YAML 文档（`worker.mjs:207-213`，`file(request, env, "backlog", "backlog.yaml")`）；`assets/<path>` 与 `projects/<id>/files/<path>` 放任意文件，带 sha256 头、单文件上限 25 MB（`worker.mjs:117-124`）。所以 DB 导出走 `assets/`，不走 `backlog`。

   **实测**：1.4 MB 的 DB 导出远在 25 MB 之内。

2. **导出命令**。`video db export --jsonl`（概要设计 §4.5 已命名）产出可 diff、可 grep 的 JSONL；另有 `video db export --sqlite` 直接拷贝库文件。`node:sqlite` 自带 `backup()`，实测可用：

   ```
   backup bytes: 1462272   integrity: ok
   restored counts: ideas 148 / metrics 2823 / steps 203 / rankings 136
   ```

   `backup()` 产出的快照保留了 `meta` 里的 YAML 摘要，说明它连「YAML 是否被手改过」这条对账信息一起带走。

3. **恢复演练**。概要设计 §4.5 要求「从 Cloudflare / JSONL 恢复出可用的 DB」。验收标准定死：**在空目录里从一份导出恢复，恢复后的 `video db verify` 必须零漂移，且 `video db stats` 的计数与恢复前逐项相等**。

### 3.7 评审证据：换源，但不叫「修截断」

§2.1 说清了。仍然要做，因为收益是真的：证据行数由型号决定。

**新证据源**：一条 SQL 出「赛道 × 平台 × 格式」的行集。实测可行：

```
youtube / 其他            93 部   均播 22.6  均赞 0.4  短竖 37
youtube / 军制与战争史    57 部   均播 42.2  均赞 0.4  短竖 12
bilibili / 其他          57 部   均播 31.6  均赞 1.1
```

20 行左右，可控。行数不再受字符数约束。

**必须一起做的两件事**（概要设计 §6.4 已点名，是最容易漏的一步）：

- `judgeFingerprint` 必须覆盖新的证据源。否则同一份指纹会复用旧排名，等于换了证据却没换结论。
- `JUDGE_PROMPT_VERSION` 从 `"2"` 升到 `"3"`（`backlog-judge-cache.ts:28`）。

**顺带修一个实测发现的缺口**：评审的「重复选题」证据（`retells`）在 `judge_rankings` 里查不到。实测 `panel` JSON 里有 `retells` 的行只有 **1** 条，而磁盘上 15 份 `runs/backlog-judge/*/ranking.json` 里有 **142** 条。原因是 `importJudgeRun` 只读 `runs/backlog-judge*.yaml` 两个缓存文件（`db-command.ts:110-113`），没读 `runs/backlog-judge/<ts>/ranking.json` 里的完整排名。阶段 2 的证据改造顺带把这个补上，问题 9（按赛道汇总的重复检测）才算真能答。

---

## 4. 与概要设计的分歧

| 概要设计 | 本文 | 依据 |
|---|---|---|
| 阶段 2 主因是「根除 6000 字符截断」 | 截断不是活 bug；换证据源是收益，理由要改 | 10 份报告实测，最大摘要 3,433 < 6,000 |
| 评审证据改造与切真源同阶段 | 拆开。评审证据改造可独立做，不依赖切真源 | 证据来自 DB 的 analytics 表，与 ideas 表权威无关 |
| 差量 upsert 按 id 比对 | 差量粒度必须是**字段** | 同 id 不同字段的并发写实测丢失 |
| 阶段 2 = 切真源 + 换导出 | 阶段 2 加一件事：**先建重建路径** | 新克隆实测重建出 0 条视频/观测/run/评审 |
| 未提 idea→视频连接键 | 给 `links` 加 `platform` / `video_id` 两列（2026-12-14 实测后由「新增 `publications` 表」改来，见 §3.2） | 原设计的三表连接实测返回 0 行 |

**唯一与裁决冲突的一条**：概要设计 §3 选「DB 为真源」，本文保留这个目标，只调整**顺序**——先补连接键与重建路径，再切真源。原因是实测：新克隆重建出 148 条 idea、0 条其余数据。在这个状态下切真源，等于把「磁盘上没备份的东西」提升为唯一权威。

---

## 5. 明确不做

- 不做 ORM、不做通用迁移框架（沿用概要设计 §4.7）
- 不改渲染缓存判定、不引入 HTTP API 层
- 不把 `article.md` 等创作内容搬进 DB
- 不删 `docs/analytics/*-report.md`
- **不把 `backlog.yaml` 移出 Git**。它仍是人读与 diff 载体，只是由 DB 生成。移出 Git 等于放弃 §3.5 的字节级一致性收益
- 不追求强于 last-writer-wins 的并发语义（同字段后写覆盖，与 `state.yaml` 一致）

---

## 6. 验收（阶段 2 收尾时全部成立）

1. `video db verify` 覆盖**全部 10 张表**，不只是 `ideas`。实测当前清空 analytics/judge/run 后仍输出「✓ no drift」且 exit 0，这个假绿必须消失
2. `video db import` 是**收敛**的：删掉一份 snapshot 后重跑，相关行消失。当前只删 `ideas` 的孤儿，其余表只增不减
3. 并发写不同字段不再丢写。复现脚本见 §3.3
4. `links` / `publish_receipts` / `videos` 能用一条 SQL 连起来，产出 §2.2 的问题 5/6/7 三个答案（连接键在 `links` 上，见 §3.2）
5. DB 缺失或损坏时 CLI **报错退出**，不落空库
6. 从备份导出在空目录恢复，`video db verify` 零漂移，`video db stats` 计数逐项相等
7. 评审证据换成 SQL 行集后，`judgeFingerprint` 覆盖新证据源，`JUDGE_PROMPT_VERSION` 为 `"3"`
