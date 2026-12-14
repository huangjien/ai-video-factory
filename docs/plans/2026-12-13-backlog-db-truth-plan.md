# Backlog 数据库：阶段 2（切真源）与阶段 3（灾备）实施计划（2026-12-13）

按 [本阶段设计](./2026-12-13-backlog-db-truth-design.md) 执行。**本文是计划，未开工**。

每个工作项含：改什么、验收、规模、依赖。验收里「实测」一栏的数字是设计文档 §1–§3 在 2026-12-13 测出来的基线，可直接重跑核对。

## 顺序与依赖

```
DB-01 连接键 publications 表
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

DB-01 → DB-02 → DB-03 → DB-04 → DB-05 是硬顺序。DB-06 依赖 DB-01（证据行集来自 `videos`/`video_metrics`，而 wechat 的连接键要先有 `publications` 才能保证行集完整），但**不依赖 DB-05**，可以插在 DB-03 之后先做。

---

## DB-01 · `publications` 连接键

**改什么**

- `packages/cli/src/backlog-db.ts`：新建 `publications` 表，列与主键见设计 §3.2。主键 `(idea_id, platform, video_id)`，`lane` 是普通列。
- `packages/cli/src/backlog-db.ts`：`importAnalyticsSnapshot` 写 wechat 行时，视频号统一成 `export/<objectId>` 形式（实测 snapshots 里 79 条 wechat id 全是这个前缀）。
- `packages/cli/src/backlog-store.ts`：`recordLinks` / `recordPublish` 落库时，多写一行 `publications`，`video_id` 从发布收据取：
  - youtube → `projects/<slug>/youtube/upload.json` 的 `videoId`
  - bilibili → `projects/<slug>/bilibili/bvid.txt`
  - wechat → `projects/<slug>/wechat/upload.json` 的 `objectId`
- 回填：导入时从既有 `links.url` 反解平台视频号。实测 162/162 条 youtube 与 bilibili 命中 `videos`。

**验收**

- 实测口径：`SELECT count(*) FROM links` = 197，能反解出 `(platform, video_id)` 的 = 162，其中命中 `videos` 行的 = 162（全部命中）。剩下 35 条 wechat 短链反解不出，**如实留在缺口清单里，不假装能补**。
- 实测口径：设计 §2.2 的三个查询各能出数——问题 5 得 163 行，问题 6 得 2 个项目，问题 7 得 4 行 provider。

**规模** 中（3 个文件 + 迁移 + 回填脚本 + 单测）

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

**依赖** DB-01（`publications` 的写入也要走同一条按字段的路）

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

**依赖** DB-01（`publications` 要进 verify 的比较范围）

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

**依赖** DB-01（`publications` 到位后证据行集才完整）。**不依赖 DB-05**，可提前

---

## 明确不做

- 不做 ORM、不做通用迁移框架
- 不改渲染缓存判定、不引入 HTTP API 层
- 不把 `backlog.yaml` 移出 Git
- 不追求强于 last-writer-wins 的并发语义
- 不补那 35 条 wechat 短链的历史连接（发布记录已随 `projects/` 一起没了）

## 裁决记录

（空——待回填。）

已知待拍板的三条（概要设计 §8）与本文的处理：

| 概要设计 §8 的问题 | 本文结论 |
|---|---|
| 导出物 `backlog.yaml` 还入不入 Git？ | 入。字节级一致使 Git diff 仍干净，移出等于放弃这个收益 |
| 备份节奏？ | 每次写后推 Cloudflare `assets/`；导出可 diff 的 JSONL；每周一次恢复演练 |
| agent 写入口？ | 只走 CLI。DB 为唯一权威后，直接编辑 YAML 会被下次写入覆盖 |
