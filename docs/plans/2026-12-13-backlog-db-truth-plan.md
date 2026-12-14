# Backlog 数据库：阶段 2（切真源）与阶段 3（灾备）实施计划（2026-12-13）

按 [本阶段设计](./2026-12-13-backlog-db-truth-design.md) 执行。**本文是计划，未开工**。

每个工作项含：改什么、验收、规模、依赖。验收里「实测」一栏的数字是设计文档 §1–§3 在 2026-12-13 测出来的基线，可直接重跑核对。

## 顺序与依赖

```
DB-01 连接键（`links` 加两列）
   │
   ├─→ DB-02 差量写：按字段，不按 payload
   │
DB-03 verify 覆盖全部表 + import 收敛
   │
DB-04 重建路径：export / restore / 恢复演练
   │
DB-05 切真源：写只进 DB，YAML 由 DB 生成
   │
DB-06 评审证据换源（指纹 + 版本号）
```

DB-01 → DB-02 → DB-03 → DB-04 → DB-05 是硬顺序。DB-06 依赖 DB-01（证据行集来自 `videos`/`video_metrics`，而 wechat 的连接键要先落到 `links` 上才能保证行集完整），但**不依赖 DB-05**，可以插在 DB-03 之后先做。

---

## DB-01 · 连接键（`links` 加两列）

**改什么**

- `packages/cli/src/publish-ref.ts`（新）：从链接 URL 反解平台与平台自己的视频号——纯函数，无 I/O。youtube `youtu.be/<11 位>` 与 `bilibili.com/video/BV<10 位>` 能反解，wechat 短链与 douyin 分享链接反解不出（平台知道，视频号不知道）。
- `packages/cli/src/backlog-db.ts`：`links` 加 `platform` 与 `video_id` 两列（可空），schema v2 → v3；迁移用 `ALTER TABLE` 补列，再回填既有行。
- `packages/cli/src/backlog-db.ts`：`upsertIdeas` 写 `links` 行时，两列一并写入——URL 反解优先，反解不出时取同一 lane 的发布收据里的 `videoId`。
- `packages/cli/src/backlog-store.ts`：`PublishReceipt` 加可选的 `videoId`——「这条发布在平台那边的视频号」。
- `packages/cli/src/backlog-auto.ts`：`wechatReceipt()` 把 `upload.json` 的 `objectId` 抄进收据的 `videoId`。**这是唯一需要的发布侧捕获**：youtube/bilibili 的视频号 URL 自带，再读一遍 `upload.json`/`bvid.txt` 就是同一个事实两个家。
- `packages/cli/src/db-payoff.ts`（新）：§2.2 的三个查询 + 缺口清单，纯函数，跑在 `DatabaseSync` 上。
- `packages/cli/src/db-command.ts`：`video db stats` 打印上面这一节。

**与原计划的偏离**（2026-12-14 实测后改，见设计 §3.2 与本文件末尾裁决记录）

| 原计划 | 实测后改成 | 为什么 |
|---|---|---|
| 新建 `publications` 表 | `links` 加两列 | `links` 主键 `(idea_id, lane)` 就是发布粒度；新表装不下 37 条没有视频号的 wechat 行（`video_id` 非空 → 缺口从表里消失）；验收口径本来就是对着 `links` 写的 |
| wechat 视频号归一化成 `export/<objectId>` | **不做归一化** | `upload.json` 的 `objectId` 本来就是 `export/` 前缀（实测 50/50），`videos` 里也是；再加一层会变成 `export/export/...` |
| youtube/bilibili 从 `upload.json`/`bvid.txt` 取号 | 从 URL 反解 | URL 就是那两个文件的产物；结果一致（162/162 全中），但只有一个家 |
| 只改 3 个文件 | 6 个文件 + 单测 | 反解是纯函数，查询要能被单测覆盖 |

**验收**

- 实测口径（2026-12-14）：`SELECT count(*) FROM links` = 203，能反解出 `(platform, video_id)` 的 = 166，其中命中 `videos` 行的 = 162。剩下 37 条 wechat 短链反解不出，**如实留在缺口清单里，不假装能补**。（原口径 197/162/162 是 2026-12-13 的数；这两天新发了 6 条链接，4 条能反解、2 条是 wechat 短链。）
- 实测口径：设计 §2.2 的三个查询各能出数——问题 5 得 163 个观测行（101 个视频），问题 6 得 2 个项目，问题 7 得 4 行 provider。
- 实测口径：DB 导出的 `backlog.yaml` 与磁盘上的文件逐字节相同（315,699 = 315,699，`BYTE-IDENTICAL: true`）。

**规模** 中（6 个文件 + 迁移 + 回填 + 单测）

**依赖** 无

---

## DB-02 · 差量写：按字段，不按 payload

**改什么**

- `packages/cli/src/backlog-patch.ts`（新）：字段级差量的词汇表——`diffRecords`（两版之间变了什么）与 `applyMerge`（把差量落到记录上）。纯函数，无 I/O，可单测。
- `packages/cli/src/backlog-db.ts`：新增 `patchIdeas`（按字段合并写入）+ `removeIdeas`/`pruneIdeas`。`upsertIdeas` 仍是**权威写**（整份替换），职责不变。
- `packages/cli/src/backlog-store.ts`：`saveBacklogStore` 从「整店 payload 覆盖」改为「只写调用方真正改过的字段」——加载时记住调用方看到的那一版，保存时算出差量，落到**文件当前内容**与数据库行上。

**与原计划的偏离**（2026-12-14 实测后改，见本文件末尾裁决记录）

| 原计划 | 实测后改成 | 为什么 |
|---|---|---|
| 改 `upsertIdeas` 的冲突规则为按字段合并 | 新增 `patchIdeas` 走按字段合并，`upsertIdeas` 仍是整份替换 | `upsertIdeas` 同时是**权威写**（`video db import` 与文件追平）：那里「文件就是全部」，字段被文件删掉就必须跟着消失。改成合并会让 `judge --refresh` 清掉的评分留在库里，导出也不再与文件逐字节相同（DB-01 的契约） |
| 只改 `saveBacklogStore` 的写库一侧 | 文件一侧也走差量 | 阶段 1b 真源是文件：只改库那一侧是假绿——下次读会把库按文件重建，文件里丢的字段照样丢 |
| 2 个文件 | 3 个源文件 + 2 个测试文件 | 差量词汇表（纯函数）与数据库层分开，才能拿属性测试把「文件侧的合并」与「库侧的合并」钉成同一条规则 |

**验收**

- 用设计 §3.3 的复现脚本：两个写者分别改 `topic` 与 `status`，最终两个改动**都在**。当前实现下 `topic` 会丢。
- 同字段后写覆盖仍然成立（与 `state.yaml` 既有约定一致，不追求更强语义）。
- 现有 `backlog-store.test.ts` 全绿（基线：49 个测试通过，`vitest run --coverage.enabled=false` 三个文件）。

**规模** 中（3 个文件 + 字段级 diff 逻辑 + 并发单测）

**依赖** DB-01（`links` 的两列写入也要走同一条按字段的路）

---

## DB-03 · `verify` 覆盖全部表，`import` 收敛

**改什么**

- `packages/cli/src/backlog-db.ts`：新增 `SOURCE_TABLES`（每张表的行怎么命名）、`tableRows`、`pruneTable`、`pruneTables`、`verifyTable`、`verifyTables`、`tableKey`——行身份只有一处定义，源与库不可能各说各话。
- `packages/cli/src/db-command.ts`：`runDbVerify` 不再只比 `ideas`，逐表比：ideas（按 payload）/videos/video_metrics/judge_runs/judge_rankings/run_steps/lessons/idea_events/publish_receipts/links（按行的身份）。
- `packages/cli/src/db-command.ts`：`runDbImport` 对每张表做收敛（源没了就删对应行），不只收敛 `ideas`。

**验收**

- 假绿消失：把 `video_metrics`、`videos`、`judge_runs`、`judge_rankings`、`run_steps` 全清空后跑 `video db verify`，**必须报漂移并 exit 1**。当前实测是「✓ no drift」+ exit 0。
- 收敛成立：删掉一份 `docs/analytics/*-data.json` 后重跑 `video db import`，该日期的观测行消失。当前实测：删掉 `2026-12-13-data.json` 后，543 行残留。
- 导入幂等：连跑两次 `video db import`，第二次输出「ideas: 0 written, 148 unchanged」，且 `db verify` 各表计数不变（基线：ideas 148 / videos 652 / video_metrics 2823 / run_steps 203 / judge_rankings 136）。

**规模** 中（2 个文件 + 逐表对账逻辑 + 单测）

**依赖** DB-01（`links` 的两列要进 verify 的比较范围）

**与原计划的偏离**（2026-12-14 实测后改，见本文件末尾裁决记录）

---

## DB-04 · 重建路径：导出、恢复、演练

**改什么**

- `packages/cli/src/backlog-db.ts`：新增 `exportRows`（一行一个 JSON 对象：表名 + 该行的列）、`restoreRows`（把导出写回库里）、`backupDatabase`（`node:sqlite` 的 `backup()` 快照）。`tableCounts` 现在也数 `meta`——导出的行数与各表行数之和因此相等。
- `packages/cli/src/db-command.ts`：新增 `video db export --jsonl|--sqlite [--out <file>] [--push]` 与 `video db restore <file>`。
- `packages/cli/src/backlog-cloud.ts`：抽出 `syncFileToCloudflare`（`backlog.yaml` 的推送与 DB 导出的推送共用同一套 API 形状），新增 `syncDatabaseExportToCloudflare`——导出走 `assets/db/factory-<日期>.*`（`backlog` 命名空间只放一个 YAML 文档，`assets/` 放任意文件，25 MB 上限，DB 导出 1.4 MB 在限内）。
- 恢复演练：一次从「库没了」恢复到可用 DB。

**验收**

- `node:sqlite` 的 `backup()` 可用（实测：备份 1,462,272 字节，`integrity_check` = ok，恢复后 ideas 148 / metrics 2823 / steps 203 / rankings 136 逐项相等）。
- **恢复演练**：在空目录里从一份导出恢复，恢复后 `video db verify` 零漂移，`video db stats` 计数与恢复前逐项相等。
- `video db export --jsonl` 的行数与各表行数之和一致。

**规模** 中（1 个文件 + 推送接线 + 演练脚本）

**依赖** DB-03（恢复后要用 verify 证明收敛）

**与原计划的偏离**（2026-12-14 实测后改，见本文件末尾裁决记录）

---

## DB-05 · 切真源

**改什么**

- `packages/cli/src/backlog-store.ts`：`saveBacklogStore` 先写 DB，再由 DB 生成 `backlog.yaml`。写顺序反过来。
- `packages/cli/src/backlog-store.ts`：`loadBacklogStore` 只读 DB。DB 缺失或损坏**抛错退出**，不落空库、不退回 YAML 路径（`openMirror` 的警告分支改抛错）。
- `packages/cli/src/backlog-cloud.ts`：推送的内容改为 DB 导出的 YAML（内容不变，字节级相同）。
- `packages/cli/src/production-gates.ts`：读不到 store 时 exit 2（现在已经是 fail closed，消息里写的是 `backlog.yaml`，改成 DB 措辞）。
- `docs/USAGE.md` §15：改写「单一真源」的表述。

**与原计划的偏离**（2026-12-14 实测后改，见本文件末尾裁决记录）

**验收**

- **字节级一致**：DB 导出的 `backlog.yaml` 与切源前的文件逐字节相同。实测当前 DB → YAML 往返已经字节相同（213,635 = 213,635，`BYTE-IDENTICAL: true`），切源后必须保持。
- 现有命令行为不变：`add` / `drop` / `approve` / `reset` / `record` / `list` / `harvest` / `stats` / `html` / `judge` / `auto` / `status` / `sync` 全部照旧（16 个写点、10 个读点，签名一行不动）。
- DB 缺失时 CLI 报错退出，不是空库。
- `git diff backlog.yaml` 只显示真实改动（字节级一致的直接收益）。

**规模** 大（4 个文件 + 文档 + 全流程回归）

**依赖** DB-02（字段级差量写）、DB-04（重建路径必须先存在）

---

## DB-06 · 评审证据换源

**改什么**

- `packages/cli/src/backlog-score.ts`：`evidenceExcerpt` 换成一条 SQL，输出「赛道 × 平台 × 格式」的行集。
- `packages/cli/src/backlog-judge-cache.ts`：`judgeFingerprint` 覆盖新的证据源（否则同一份指纹复用旧排名）。
- `packages/cli/src/backlog-judge-cache.ts`：`JUDGE_PROMPT_VERSION` 从 `"2"` 升到 `"3"`。
- `packages/cli/src/db-command.ts`：`importJudgeRun` 额外读 `runs/backlog-judge/<ts>/ranking.json`，把 `panel.retells` 落库（实测现在只有 1 条，磁盘上有 142 条）。

**验收**

- 证据行集行数由型号决定（实测约 20 行），不受字符数限制。基线：youtube/其他 93 部均播 22.6、youtube/军制与战争史 57 部均播 42.2、bilibili/其他 57 部均播 31.6。
- 证据源变了，指纹必然变：同一批 idea 在新证据下拿到不同 `fingerprint`。
- `retells` 落库后，问题 9（按赛道汇总的重复检测）能答：基线是磁盘 15 份 `ranking.json` 里共 142 条带 `retells`，入库后条数相等。
- 旧排名不被复用：`JUDGE_PROMPT_VERSION` = `"3"`。

**规模** 中（4 个文件 + 指纹与版本号 + 单测）

**依赖** DB-01（连接键到位后证据行集才完整）。**不依赖 DB-05**，可提前

---

## 明确不做

- 不做 ORM、不做通用迁移框架
- 不改渲染缓存判定、不引入 HTTP API 层
- 不把 `backlog.yaml` 移出 Git
- 不追求强于 last-writer-wins 的并发语义
- 不补那 35 条 wechat 短链的历史连接（发布记录已随 `projects/` 一起没了）

## 裁决记录

### DB-01（2026-12-14）：形状改了，两条前提实测为假

**偏离一：不新建 `publications` 表，给 `links` 加两列。**

理由（都带实测）：

1. `links` 的主键 `(idea_id, lane)` 就是发布粒度，URL 也在里面。再建一张表装同一件事，就是同一个事实两个家——仓库自己的原则是 Model the Domain / Separate Before Serializing Shared State。
2. 新表的键装不下缺口：主键含 `video_id`（非空）的话，37 条反解不出视频号的 wechat 短链一条都进不去，缺口会从表里消失。留在 `links` 里、`video_id` 可空，缺口就是一句 `WHERE video_id IS NULL`。
3. 验收口径本来就对着 `links` 写（「`SELECT count(*) FROM links = 197`」），沿用 `links` 列，验收语句不必改写。

**前提一（实测为假）：wechat 的视频号要归一化成 `export/<objectId>`。** 原写「`videos` 里是 `export/...`，`upload.json` 的 `objectId` 是裸值」。实测：`output/` 下 50 个 `upload.json` 的 `objectId` **全部已是 `export/` 前缀**（50/50），`videos` 里 wechat 的 79 条也全是。两边本来同键空间，再加一层前缀会变成 `export/export/...`，把本来能连上的 38 条连不上。**不做归一化。**

**前提二（实测为假）：youtube/bilibili 的视频号要去 `upload.json`/`bvid.txt` 取。** 那两个文件本来就是 URL 的来源（`publishLink()` 读它们拼出 URL），URL 里已经带着平台自己的视频号（实测 162/162 全部命中 `videos`）。再读一遍就是同一个事实两个家。**改为从 URL 反解，纯函数，可单测。**

**前提三（实测为假）：概要设计 §附录 A 的问题 6/7 数字。** 「0.759 USD → 2,502 播放」「minimax 1.727 USD / 9 部 / 1,653 播放」是扇出造成的假数（0.759 = 0.1265 × 6 部；2,502 = 278 × 9）。按「一个视频在一个项目里只算一次」重算，真实值是 0.1265 USD / 278 播放。**概要设计的这些数字作废。**

**顺带修掉的一个真 bug**：`providerPerformance` 一行里，费用原本按该 provider 的全部步骤算，播放却只算能连上视频的那批项目——一行混了两批项目（1.3073 USD 里有 1.2281 USD 花在没发布视频的项目上）。现在每行只描述能连上视频的那批项目，另一半单列成「花出去但连不上视频的钱」；两张表相加等于总账（实测 0.2252 + 2.0699 = 2.2951 USD）。

### DB-02（2026-12-14）：差量的粒度是字段，写入要落在两个地方

**偏离一：`upsertIdeas` 的冲突规则不动，按字段合并是新增的 `patchIdeas`。**

原计划写「`upsertIdeas` 的冲突规则从 `payload = excluded.payload` 改为按字段合并」。实测这条改不成立：`upsertIdeas` 不只是写库那条路，还是**权威写**——`video db import` 与文件追平都走它，那里「文件就是全部」，文件删掉的字段必须跟着消失。改成合并，`video backlog judge --refresh` 清掉的评分会留在库里（库里多一份事实），导出也不再与文件逐字节相同（DB-01 的契约实测是 `BYTE-IDENTICAL: true`）。**合并规则落在新函数 `patchIdeas` 上**：它只带调用方改过的字段，走 `json_patch` 合并进行。

**偏离二：文件一侧也要走差量，不只是写库那一侧。**

原计划只提「`saveBacklogStore` 改为只写调用方真正改过的字段」，没说文件怎么写。阶段 1b 真源是文件，所以文件的写也必须是「当前内容 + 调用方改过的字段」：只改库那一侧是假绿——下次读会按文件把库重建，文件里丢掉的字段照样丢。实测（设计 §3.3 的复现脚本，真实 151 条的 `backlog.yaml`）：

```
writer A 改 topic、writer B 改 status，两个写者各自 load → mutate → save
file  -> topic: A 的新题目 | status: dropped        ← 两个改动都在
db->yaml bytes: 328884   file bytes: 328884
BYTE-IDENTICAL: true                                    ← DB-01 的契约没破
```

同一次写入的 `diff backlog.yaml` 只有 5 行（那一条 idea 的 topic 与 status），其余 150 条的排版一字未动——差量写不会重排文件。

**前提（实测为假）：调用方「改了哪些字段」不用调用方声明。**

原计划的形状是「一次写入只声明它要改的字段」（`updateIdea(db, id, { status: "dropped" })`）。仓库里 16 个写点没有一处声明，改 `saveBacklogStore` 的签名也不在 DB-02 的范围内（DB-05 的验收写死了「签名一行不动」）。所以差量只能由**加载时的那一版**推出来：加载时记住调用方看到的那一版（按 store 对象记，WeakMap），保存时两版相减。代价是每次加载多一次深拷贝（实测 151 条 0.3ms，对比加载本身 2.2ms）。

**实测：SQLite 的 `json_patch` 不是严格的 RFC 7396。**

RFC 7396 说「patch 的值是对象、目标的对应值也是对象时才递归合并」，否则整份替换。SQLite 实际是「patch 的值是对象就递归，目标那边不是对象就用空对象当底」——于是 patch 里嵌套的 null 也会被当成删除：

```
json_patch('{}',              '{"a":{"b":null}}')  →  {"a":{}}
json_patch('{"a":1}',         '{"a":{"b":null}}')  →  {"a":{}}
json_patch('{"a":{"c":1}}',   '{"a":{"b":null}}')  →  {"a":{"c":1}}
json_patch('{}',              '{"a":[null,1]}')    →  {"a":[null,1]}   ← 数组里的 null 不删
```

文件侧是 TypeScript 自己合并的，库侧是 `json_patch` 合并的——两边不一致就是「文件说 A、库说 B」。所以 TS 侧照 SQLite 的规则写，并拿属性测试（200 组随机 JSON，200 组随机差量）把两边钉在一起；第一次跑就抓到上面这条差异。另一条实测差异是 SQLite 的 JSONB 把「像整数的键」排在前面（存储细节，不是合并规则）——store 的键是字段名、阶段名、lane 名，不会是整数，所以测试里把这种键排除掉。

**顺带钉住的一条**：`judge --refresh` 清掉的评分不会留在库里（权威写整份替换，`patchIdeas` 的差量里字段消失即 null = 删除）。

### DB-03（2026-12-14）：逐表比的是「行的身份」，不是「行的内容」

**偏离一：除 `ideas` 外，每张表按行的身份比，不按每一列比。**

原计划写「逐表比」，没说比什么。按列比要在每张表上写一份字段清单（十张表、几十列），清单和导入的写法一旦不同步，漂移就永远查不出来。改成按「行的身份」比：每张表有一把键（`videos` 是 `platform|video_id`，`video_metrics` 是 `platform|video_id|observed_at`，`run_steps` 是 `run_id`……），源与库用**同一把键**（`SOURCE_TABLES` 只定义一次，源侧用 `tableKey()` 取），比的是「该有的行在不在」。

**偏离二：漂移按表报数，不逐行报。**

一次观测空表就是 2,832 行，逐行打印会把终端淹掉。按表报：「`video_metrics: 2832 row(s) missing in db`」，再附前 5 行的样本。

**实测（真库，2026-12-14）**：把 `video_metrics`、`videos`、`judge_runs`、`judge_rankings`、`run_steps` 全清空后 `video db verify`：

```
改之前：✓ no drift — the database and backlog.yaml agree   exit 0      ← 假绿
改之后：! videos: 665 row(s) missing in db, 0 row(s) only in db
        ! video_metrics: 2832 row(s) missing in db, 0 row(s) only in db
        ! judge_rankings: 136 row(s) missing in db, 0 row(s) only in db
        ✗ 10 difference(s) — the database wins               exit 1
```

**收敛（真库副本）**：删掉 `docs/analytics/2026-12-13-data.json` 后重跑 `video db import`：

```
改之前：556 行残留（该日期的观测行永远留着）
改之后：✓ video_metrics: 556 stale row(s) dropped
        ✓ videos: 79 stale row(s) dropped
        ✓ run_steps: 106 stale row(s) dropped
        第二次 import：各表计数不变，verify → ✓ no drift（exit 0）
```

那 106 行 `run_steps` 是设计 §2.3 已记录的孤儿（`projects/<slug>/runs/` 目录早没了，行还在库里）——收敛规则正是为它们写的。

**顺带钉住的一条**：`ideas` 仍按 payload 比（逐行逐字段），其余表按身份比。所以「文件里少了一个字段」这种漂移仍会被抓到，而「表里多了一行没有源的行」现在也会。

### DB-04（2026-12-14）：演练的形状是「库没了」，不是「目录空了」

**偏离一：演练的落点是「库没了」，不是「目录空了」。**

原计划的验收写「在空目录里从一份导出恢复，恢复后 `video db verify` 零漂移」。实测：真·空目录里恢复后 verify 报 201 处差异并 exit 1——因为源（`backlog.yaml`、快照、run 日志）都不在那儿，库里的 151 条 idea 与 2,832 行观测在磁盘上没有对应物。**verify 说「库里有的、磁盘上没有」是正确的**，不是漂移。

真正要证明的是灾难场景：**库没了，源还在（源在 Git 里）**。实测这一步：

```
[1] 先收敛（video db import 清掉 4 行陈旧观测 + 106 行孤儿 run_steps）→ verify exit 0
[2] 导出：jsonl 4,441 行 == 各表行数之和 4,441
[3] 删掉 data/factory.db（模拟库没了）
[4] 从 jsonl 恢复 → 各表计数逐项相等，verify exit 0（✓ no drift）
    从 sqlite 字节副本恢复 → 同样，integrity_check = ok，备份 1,425,408 字节
```

空目录那一步也实测了：恢复成功（表都在），verify 如实报出「磁盘上什么都没有」。

**偏离二：`restore` 认两种文件，靠文件头分辨。**

`video db restore <file>` 一个参数：文件头是 `SQLite format 3` 就是字节副本（直接拷，旧库的 `-wal`/`-shm` 一并删掉——那不是副本的日志），否则按 JSONL 逐行写回。

**顺带钉住的两条**：

- 导出行数 == 各表行数之和：`meta` 表（YAML 摘要）也算进去，所以 `tableCounts` 现在也数它。
- 恢复会覆盖旧库，所以旧库留一份 `data/factory.db.bak`——拿错导出物不该赔上原来那个库。

### DB-05（2026-12-14）：切源的前提是「差异写」先落地

**偏离一：导入不再导入 idea，`video db import` 只管分析表。**

原计划没说导入怎么办。切源后 `backlog.yaml` 是导出物——把它导回库里，等于「源由导出物定义」，真源又回到了文件。所以 `video db import` 不再写 `ideas` 表（它现在报「ideas: N（the database is their source）」），只收敛分析表（快照、lesson、run 日志、评审缓存——那些文件的源仍然是文件）。重建库走 `video db restore`（DB-04）。

**偏离二：测试的播种方式变了，源文件从 2 个变成 17 个。**

原来的 17 个测试文件是「写一个 `backlog.yaml` 再读」；切源后读的是库，所以每个测试的 fixture 都要先有库。新增 `packages/cli/src/test-backlog-seed.ts`（唯一一处 YAML → 库的桥），测试用它播种；「库坏了」的场景改成往 `data/factory.db` 写垃圾文件。命令行为没变——变的只是测试怎么摆数据。

**实测（真库，2026-12-14）**：

```
DB 导出 328,988 字节 == backlog.yaml 328,988 字节   BYTE-IDENTICAL: true
库缺失 → loadBacklogStore 抛错：the backlog database is missing or broken
         — restore it with `video db restore <export>`
```

**顺带钉住的一条**：`backlog.yaml` 里的手改不再是「文件赢」——库赢，下一次写会把文件重写成库的导出。手改文件的人会看到自己的改动消失（这是切源的意思，写在 USAGE §15 里了）。

### DB-06（2026-12-14）：评审证据与复述已入库

**三处改动，同一件事：评委读的证据、评审发现的复述，都从库/磁盘拿到，不再靠一份被截到 6,000 字符的报告。**

1. **证据 = 行，不是字符。** 新增 `evidenceRows(db)`：每个平台 × 赛道一行（片子数、平均播放、平均点赞、shorts 数），按最新观察日算。`evidenceText` 把它渲染成评委读的行。`backlog score`、`backlog judge-panel`、`backlog harvest` 三处调用点全部换成它。**行数由数据定，不由字符预算定**——这是设计 §2.2 的 acceptance（不会因为证据大而截断）。
2. **复述入库。** `video db import` 现在读 `runs/backlog-judge/*/ranking.json`（面板自己的 run 目录，带 `panel.retells`），不再只读两份缓存。实测真库：磁盘 142 条带 retells 的行，入库 143 条（多的一条是缓存自己的，也算证据）。缓存与面板 run 是两行（PK = run_id + idea_id），不互相覆盖。
3. **指纹升级为 v3。** 指纹只盖证据本身（不再是报告的全文），prompt 版本 `2 → 3`——旧缓存全部作废，下次评审重新跑。证据与排名之间的因果链因此可验证：同一证据 → 可复用；证据变了 → 重跑。

**实测（真库 2026-12-14）**：

```
evidenceText: 4 行（2 平台 × 2 赛道），date = 2026-12-13
retells: 磁盘 142 → 入库 143（缓存 1 + 面板 142）
```

**回执问题（Q1 的硬约束）没动**：它要的是「发布后曲线」——按片子按天的序列。`video_metrics` 已是按片子按天的行（2,853 行），序列已经有了；差的只是「发布时间从 receipt 来」这一步。等下一个需求真要画曲线时，再加。

### 其余待回填

已知待拍板的三条（概要设计 §8）与本文的处理：

| 概要设计 §8 的问题 | 本文结论 |
|---|---|
| 导出物 `backlog.yaml` 还入不入 Git？ | 入。字节级一致使 Git diff 仍干净，移出等于放弃这个收益 |
| 备份节奏？ | 每次写后推 Cloudflare `assets/`；导出可 diff 的 JSONL；每周一次恢复演练 |
| agent 写入口？ | 只走 CLI。DB 为唯一权威后，直接编辑 YAML 会被下次写入覆盖 |
