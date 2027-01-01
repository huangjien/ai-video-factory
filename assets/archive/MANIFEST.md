# 项目图库归档（2027-01-01）

四部已发布片子的成片图库。文本源已由 `pnpm data:sync project <slug>` 备份到
数据 API（`projects/<slug>/files` 命名空间）；**图片不在那条通道里**（项目同步
按策略跳过 `image/*`、`video/*`），所以图库单独存放在这里，走资产通道上传。

## 目录结构

```
assets/archive/<片名>/<变体>/scene_N.jpg
```

| 变体 | 含义 | 来源目录 |
| --- | --- | --- |
| `zh` | 中文横版 16:9 | `projects/<片名>/assets/images/` |
| `zh-vertical` | 中文竖版 9:16 | `projects/<片名>/vertical/assets/images/` |
| `en` | 英文横版（与 `zh` 同图，仅字幕/旁白不同） | `projects/<片名>/l10n/en-US/assets/images/` |
| `en-vertical` | 英文竖版 | `projects/<片名>/l10n/en-US/vertical/assets/images/` |

`en` / `en-vertical` 与 `zh` / `zh-vertical` 逐字节相同（同一批图片，翻译只换
文字层），恢复时可直接复用，不必重复存放。

## 随图保存的记录

- `ATTRIBUTION.md` — 外部图片的来源、作者、授权（127师为 Wikimedia Commons
  的公有领域史料照，含朱德/陈毅/林彪/粟裕肖像、泸定桥铁索实物、沙飞平型关
  战照、1979 年战事地图等）
- `HISTORICAL.md` — 各图的史实出处说明
- `scene_N.source.json` — 单张图的来源与授权元数据
- `scene_N.cache.json` — 出图缓存键（决定重渲时是否复用）
- `scene_N.prompt.txt` — 生成该图用的提示词

## 还原

```sh
# 文本源
pnpm data:sync project <片名>            # 已备份；restore.mjs 可拉回
# 图库
# 从 https://data.huangjien.com/api/v1/assets/archive/<片名>/<变体>/ 下载，
# 或从本目录 assets/archive/<片名>/<变体>/ 直接复制回 projects/<片名>/...
```

## 为什么单独存放

2026-12-08 有八棵项目树在未同步的情况下被删除，源文件永久丢失。仓库自带的
`pnpm project:retire` 是"同步 → 校验 → 才允许删除"的受保护流程，但它只备份
文本；图库若不另行备份，重渲一张片子就再也回不来了。
