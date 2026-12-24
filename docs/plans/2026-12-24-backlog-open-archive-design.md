# backlog.yaml 只保留未完成条目（2026-12-24 设计）

状态：**factory 侧已实现（2026-12-24）；website 侧待切换**。website 改动通知见
`~/workspace/website/docs/plans/2026-12-24-backlog-split-website-change.md`。

## 1. 现状与问题

`backlog.yaml` 是 `data/factory.db` 里 `ideas` 表的导出，但现在**全量导出**：未完成的和已完成的混在一起。

2026-12-24 实测：

| 指标 | 值 |
| --- | --- |
| `backlog.yaml` 条目 | 283 |
| 未完成（`proposed 12 / idea 12 / drafting 0`） | 24 |
| 已终结（`drafted 175 / dropped 84`） | 259 |
| `backlog.yaml` 体积 / 行数 | 547,761 字节 / 10,605 行 |

问题有两个：

1. **人读与 diff 噪声**：活跃队列只有 24 条，文件里 91% 是终结条目。每次 `video backlog`
   写入都会重写整份 548 KB 的导出，Git diff 全是历史条目的重排。
2. **消费方语义混杂**：`backlog.yaml` 同时被当作“待办队列”和“成片目录”。website 的
   `/videos` 页面正依赖后者（读取 `GET /api/v1/backlog` 的 `drafted` 条目的 `links` 生成画廊）；
   一旦文件只剩未完成条目，画廊会变空。必须先定义清楚契约，再改两边。

## 2. 决策

**数据库保留全量，文件按生命周期拆成两份导出。**

| 存储 | 内容 | 角色 |
| --- | --- | --- |
| `data/factory.db` `ideas` 表 | 全部状态（283 条） | **唯一真源**，不拆表、不改 schema |
| `backlog.yaml` | 仅未完成：`proposed`、`idea`、`drafting` | 活跃队列；Git 可读、可 diff |
| `backlog-archive.yaml` | 仅已终结：`drafted`、`dropped` | 归档；Git 可读、可 diff |

术语约定：

- **未完成 / active**：`proposed`、`idea`、`drafting` —— 还会进入后续流程的条目。
- **已完成 / archive**：`drafted`、`dropped` —— 生命周期已终结的条目。`dropped` 不是“做完了”，
  但它和 `drafted` 一样不再属于活跃队列，统一进归档。

不选“只存数据库、删掉归档文件”：`backlog.yaml` 的价值之一是可读、可 diff、随 Git 备份；
归档条目仍应保留这个价值。也不选“保留全量文件 + 页面自己过滤”：没有解决主诉（文件仍 548 KB）。

## 3. 数据契约与不变量

1. **唯一真源**：`loadBacklogStore` 继续从 `data/factory.db` 读全量条目；任何命令的行为不变。
2. **互斥且完备**：任一时刻，每条 `ideas` 记录恰好出现在一个导出文件中：
   - `status ∈ {proposed, idea, drafting}` → `backlog.yaml`
   - `status ∈ {drafted, dropped}` → `backlog-archive.yaml`
   - 两份文件的并集 = 数据库 `ideas` 全集；交集为空。
3. **同一 schema**：两份文件都写 `schema: backlog/1`，条目形状完全一致，顺序沿用数据库
   `ordinal`。消费方用同一个解析器即可。
4. **文件是派生导出**：手改任一 YAML 都不改真源；下次写入由数据库重新生成两份文件。
5. **状态越界即搬移**：`drafting → drafted` 或任意状态 `→ dropped` 的下一次 `saveBacklogStore`
   会把条目从 `backlog.yaml` 移到 `backlog-archive.yaml`；`backlog reset`（`drafting → idea`）
   留在 `backlog.yaml`。
6. **不新增数据库迁移**：`schema_version` 仍为 3；website 的 factory mirror 契约不变
   （`factory/ideas` 仍返回全部状态的行）。

## 4. Factory 侧改动清单

| 文件 | 改动 |
| --- | --- |
| `packages/cli/src/backlog-store.ts` | 定义 `OPEN_BACKLOG_STATUSES` / `ARCHIVE_BACKLOG_STATUSES` 与 `BACKLOG_ARCHIVE_FILE = "backlog-archive.yaml"`；`saveBacklogStore` 在写 DB 后同时写两份导出（open 到 `backlog.yaml`，archive 到 `backlog-archive.yaml`）；新增 `archivePath()`；`initBacklogStore` 同时生成两份文件；`readBacklogFile` 的现有语义改为读 `backlog.yaml`（open），另加 `readBacklogExports()` 合并两份供 `db verify` 使用 |
| `packages/cli/src/backlog-db.ts` | `exportStore(db)` 保持全量（内部/备份用）；新增按状态过滤的导出辅助（或参数），由 store 层分两次写出。`MIRROR_DIGEST_KEY` 改为记录两份导出的组合摘要（或新增 `backlog_archive_yaml_sha256`），仅用于一致性诊断 |
| `packages/cli/src/db-command.ts` | `runDbVerify` 改为比较数据库与两份导出的并集（`readBacklogExports`），报错仍指出具体 id；`runDbImport` / `runDbExport` / `runDbRestore` 不变（真源/全量备份仍是 DB） |
| `packages/cli/src/backlog-cloud.ts` | `syncBacklogToCloudflare` 继续把 `backlog.yaml`（open）推到既有 `PUT /api/v1/backlog`；新增 archive 推送：把 `backlog-archive.yaml` 推到 data-api 的 assets 命名空间 `assets/backlog-archive.yaml`（复用 `syncBytesToCloudflare`，不需要改 data-api worker） |
| `packages/cli/src/db-mirror-push.ts` | `syncStoreToCloudflareQuietly` 的顺序变为：open YAML → archive YAML（assets）→ D1 mirror。三者互不阻塞；失败只打错误行，不影响本地写入 |
| `packages/cli/src/backlog-command.ts` | `backlog sync` 输出分别报告两份导出的同步结果；`backlog status` 可显示「活跃 N / 归档 M」计数（读 DB） |
| `packages/cli/src/backlog-html.ts` | 现状已只渲染 open（过滤 `drafted`/`dropped`），不改 |
| `packages/cli/src/channel-analytics.ts`、`backlog-auto.ts`、`backlog-judge-panel.ts` 等 | 均经 `loadBacklogStore` 读 DB 全量，不改 |

测试面：

- store / db / cloud 测试覆盖：新建条目只进 `backlog.yaml`；`drafting → drafted`、任意 `→ dropped`
  后条目进入 `backlog-archive.yaml` 并从 `backlog.yaml` 消失；`backlog reset` 留回 open；
  `db verify` 对并集无漂移；只改一份文件能被 `db verify` 发现。
- 更新现有断言「`saveBacklogStore` 后 `backlog.yaml` 包含全部条目」为「两份文件互补」。
- cloud 同步用假 fetch 断言两个远端路径与顺序；token 缺失时两份都 skipped。

## 5. 云端与备份

- **`GET /api/v1/backlog`**：语义收窄为“open backlog”，内容即 `backlog.yaml`；路径与鉴权不变。
- **`GET /api/v1/assets/backlog-archive.yaml`**：归档 YAML 的远端备份；沿用现有 assets 文件
  端点，无需新增 worker 路由。
- **D1 factory mirror（`GET /api/v1/factory/ideas`）不变**：仍镜像 `ideas` 全量与 `links`，
  是 website 读全量条目的权威镜像；`video db push` / quiet hook 已覆盖。
- **全量灾难恢复**仍走 `video db export --sqlite/--jsonl`（或 D1 mirror + Git 两份导出）；
  `backlog.yaml` 单独不再承担“全量备份”职责，文档需同步改口径。

## 6. Website 侧影响（已通知）

详见 `~/workspace/website/docs/plans/2026-12-24-backlog-split-website-change.md`。要点：

- `/videos` 当前用 `GET /api/v1/backlog` + `backlogParser` 生成成片画廊；拆分后必须改为读
  `GET /api/v1/factory/ideas` mirror（全量 ideas + links），否则画廊为空。`/videos` 是本次
  唯一会 **坏掉** 的页面。
- admin `BacklogTab` 已经读 factory mirror，数据不变；只需把筛选语义讲清（open＝
  proposed/idea/drafting；archive＝drafted/dropped）。
- data-api 的 `/backlog` 静态查看器将只显示 open backlog；需加说明或归档入口（可读
  `assets/backlog-archive.yaml`）。
- 不要求改 data-api worker。

## 7. 迁移与上线顺序

1. **先改 website**：`/videos` 切到 factory mirror，部署并确认画廊非空（当前 mirror 已包含全部
   283 条，线上可先验证）。
2. **再改 factory**：实现两份导出与推送；运行一次迁移生成 `backlog-archive.yaml`（由 DB 生成，
   `backlog.yaml` 剔除 259 条归档条目），提交两个文件。
3. **推送并核对**：`video backlog sync`（open → `/backlog`；archive → `assets/backlog-archive.yaml`）
   + `video db push`（mirror 全量）。核对：
   - `backlog.yaml` 24 条，全部 `proposed|idea|drafting`；
   - `backlog-archive.yaml` 259 条（`drafted 175 / dropped 84`）；
   - 两文件 id 集合无交集、并集 283 条 = DB `ideas`；
   - website `/videos` 画廊仍显示已发布成片；admin backlog tab 计数不变。
4. 更新文档：`README.md`、`docs/USAGE.md`、`docs/factory-db-reference.md` 的 `backlog.yaml`
   说明，及 website 仓的 `2026-12-22-video-factory-showcase-design.md` 数据源一节（改为 mirror）。

## 8. 边界与失败模式

- **`dropped` 的去向**：进归档，不留在活跃队列；`backlog status` 仍可查（DB 全量）。
- **写一半崩溃**：两次文件写入不是单事务；`db verify` 能发现并集不一致；下一次 `saveBacklogStore`
  或 `video db verify` 后的修复会重写两份文件。设计不要求跨文件原子性。
- **镜像滞后**：website `/videos` 依赖 quiet hook 推送的 mirror；`video db push` 是手工修复入口。
- **旧客户端**：任何仍把 `backlog.yaml` 当全量成片目录的脚本会少 259 条；必须按 §7 先切
  website；仓内消费方已按 §4 改成读 DB。
- **恢复**：`video db restore` 只接受全量 DB 导出；不要试图用 `backlog.yaml` 重建数据库
  （拆分前就不是这个用途，拆分后更明确）。

## 9. 验收

实现完成后跑：

```sh
bin/video db verify                       # 两份导出的并集与 DB 无漂移
bin/video backlog status                  # 活跃/归档计数正确
pnpm exec vitest run packages/cli/src/backlog-store.test.ts packages/cli/src/backlog-db.test.ts packages/cli/src/backlog-cloud.test.ts packages/cli/src/db-command.test.ts --coverage.enabled=false
```

判据：`backlog.yaml` 只含 24 条 open；`backlog-archive.yaml` 含 259 条终结；两文件互斥且并集
283 条；`db verify` exit 0；website `/videos` 与 admin backlog tab 在切换后功能不回退。
