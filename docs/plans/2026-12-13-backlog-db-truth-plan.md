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

- `packages/cli/src/backlog-db.ts`：`upsertIdeas` 的冲突规则从 `payload = excluded.payload` 改为按字段合并（`json_set` 或等价做法）。
- `packages/cli/src/backlog-store.ts`：`saveBacklogStore` 从「整店 payload 覆盖」改为「只写调用方真正改过的字段」。

**验收**

- 用设计 §3.3 的复现脚本：两个写者分别改 `topic` 与 `status`，最终两个改动**都在**。当前实现下 `topic` 会丢。
- 同字段后写覆盖仍然成立（与 `state.yaml` 既有约定一致，不追求更强语义）。
- 现有 `backlog-store.test.ts` 全绿（基线：49 个测试通过，`vitest run --coverage.enabled=false` 三个文件）。

**规模** 中（2 个文件 + 字段级 diff 逻辑 + 并发单测）

**依赖** DB-01（`links` 的两列写入也要走同一条按字段的路）

---

## DB-03 · `verify` 覆盖全部表，`import` 收敛

**改什么**

- `packages/cli/src/db-command.ts`：`runDbVerify` 不再只比 `ideas`，逐表比：ideas/videos/video_metrics/judge_runs/judge_rankings/run_steps/lessons/idea_events/publish_receipts/links。
- `packages/cli/src/db-command.ts` + `backlog-db.ts`：`runDbImport` 对每张表做收敛（源没了就删对应行），不只收敛 `ideas`。

**验收**

- 假绿消失：把 `video_metrics`、`videos`、`judge_runs`、`judge_rankings`、`run_steps` 全清空后跑 `video db verify`，**必须报漂移并 exit 1**。当前实测是「✓ no drift」+ exit 0。
- 收敛成立：删掉一份 `docs/analytics/*-data.json` 后重跑 `video db import`，该日期的观测行消失。当前实测：删掉 `2026-12-13-data.json` 后，543 行残留。
- 导入幂等：连跑两次 `video db import`，第二次输出「ideas: 0 written, 148 unchanged」，且 `db verify` 各表计数不变（基线：ideas 148 / videos 652 / video_metrics 2823 / run_steps 203 / judge_rankings 136）。

**规模** 中（2 个文件 + 逐表对账逻辑 + 单测）

**依赖** DB-01（`links` 的两列要进 verify 的比较范围）

---

## DB-04 · 重建路径：导出、恢复、演练

**改什么**

- `packages/cli/src/db-command.ts`：新增 `video db export --jsonl` 与 `video db export --sqlite`。
- `packages/cli/src/db-command.ts`：新增 `video db restore <file>`。
- 备份推送：DB 导出走 Cloudflare data API 的 `assets/<path>`（实测 `backlog` 命名空间只放一个 YAML 文档，`assets/` 放任意文件，25 MB 上限，DB 导出 1.4 MB 在限内）。
- 恢复演练：一次从空目录恢复到可用 DB。

**验收**

- `node:sqlite` 的 `backup()` 可用（实测：备份 1,462,272 字节，`integrity_check` = ok，恢复后 ideas 148 / metrics 2823 / steps 203 / rankings 136 逐项相等）。
- **恢复演练**：在空目录里从一份导出恢复，恢复后 `video db verify` 零漂移，`video db stats` 计数与恢复前逐项相等。
- `video db export --jsonl` 的行数与各表行数之和一致。

**规模** 中（1 个文件 + 推送接线 + 演练脚本）

**依赖** DB-03（恢复后要用 verify 证明收敛）

---

## DB-05 · 切真源

**改什么**

- `packages/cli/src/backlog-store.ts`：`saveBacklogStore` 先写 DB，再由 DB 生成 `backlog.yaml`。写顺序反过来。
- `packages/cli/src/backlog-store.ts`：`loadBacklogStore` 只读 DB。DB 缺失或损坏**抛错退出**，不落空库、不退回 YAML 路径（`openMirror` 的警告分支改抛错）。
- `packages/cli/src/backlog-cloud.ts`：推送的内容改为 DB 导出的 YAML（内容不变，字节级相同）。
- `packages/cli/src/production-gates.ts`：读不到 store 时 exit 2（现在已经是 fail closed，消息里写的是 `backlog.yaml`，改成 DB 措辞）。
- `docs/USAGE.md` §15：改写「单一真源」的表述。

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

### 其余待回填

已知待拍板的三条（概要设计 §8）与本文的处理：

| 概要设计 §8 的问题 | 本文结论 |
|---|---|
| 导出物 `backlog.yaml` 还入不入 Git？ | 入。字节级一致使 Git diff 仍干净，移出等于放弃这个收益 |
| 备份节奏？ | 每次写后推 Cloudflare `assets/`；导出可 diff 的 JSONL；每周一次恢复演练 |
| agent 写入口？ | 只走 CLI。DB 为唯一权威后，直接编辑 YAML 会被下次写入覆盖 |
