# 生产项目验收复跑（失败项修复后）

本轮针对 [生产项目验收](production-acceptance.md) 中判定为**失败**的七项（PR 03、PR 05、PR 06、PR 07、PR 08、PR 09，以及 PR 01 里被列为「未落地」的 dry-run 混音判定）逐项修复，并在同一批归档生产项目上重跑复验。

复跑方式与原验收一致：真实 CLI（`packages/cli/dist/index.js`）、真实 FFmpeg / Remotion 渲染、本地配音顾问与上传 stub；生产外部调用 0。归档副本来自 `/tmp/vf-production-audit.GLWSYk/archive/projects`（相邻网站仓库的 `services/data-api/restore.mjs` 还原产物），原件未被修改。

## 逐项结果

| 计划项 | 验收前 | 验收后 | 复跑证据 |
| --- | --- | --- | --- |
| PR 03 · 中断恢复（Title 隐式用图） | 换 `scene_1.jpg` 后恢复沿用旧画面，2 秒处 1,174,397 像素不同 | 恢复帧与干净构建逐字节一致，只有受影响的一场重渲染 | `restored-edits.json`：`sameCleanForImage=true`、`changedImage=true`、`unchangedSecondFrame=true` |
| PR 03 · 旁白改动后的预报 | dry-run 报两场和混音均命中缓存 | dry-run 报「1 场将重渲染、1 场命中缓存」「混音将重混」 | `candidate-probe`：`wasPredictedCached=false`、`renderedSceneOne=true`、`reusedSceneTwo=true`、`digestEqual=true` |
| PR 05 · 视觉审批 | 提示词改动后 dry-run 同时报 `1 regenerate` 与 `visuals gate: ok`，make 改写已批准图并出片 | dry-run 在花费前就报 `visuals gate: stale — stale scenes: scene_1`，make 退出 1，不出片，已批准图与回执均未变 | `approval-mutation.json`：`preGateOk=false`、`madeExit=1`、`mediaExists=false`、`approvedSceneChanged=false`、`checkpointUnchanged=true` |
| PR 05 · 归档《玄武门之变》 | 六条来源边车与批准参考哈希一致 | 替换已批准文件被拦截，来源边车、ATTRIBUTION 均未变 | `archived-visuals.json`：`blockedExit=1`、`unchangedAttribution=true`、`unchangedSidecars=true` |
| PR 06 · 供稿长度 | 0.600 秒片段给 5 秒场景：dry-run 返回 0，实际构建返回 1 | dry-run 与构建都返回 1，同一口径 | `short-footage`：dry-run 退出 1、构建退出 1，均报 `is too short (0.600s for a 5.000s scene)` |
| PR 06 · 供稿受控路径 | 替换一段只重渲染对应场景 | 保持通过 | `footage.json`：`sameFrame=true`、`sceneOneChanged=true`、`sceneTwoUnchanged=true`、`providers=0` |
| PR 07 · 配音暖缓存 | 无改动恢复仍向顾问请求 1 次（计划上限 0） | 无改动重建请求 0 次，决策从 `voice-cast.json` 读回 | `pr07-archived.json`：`warmAdviserCallsForRebuild=0`、`warmMode=multi` |
| PR 07 · 中文引号 | 《雨钱》两处 `「…」` 对白识别为 0 条，退化为单旁白 | 两处均识别，模式为 multi（2 roles, 2 quoted lines） | `pr07-archived.json`：`rain.mode=multi`、`recognized=[1,1]` |
| PR 08 · 场景重排绑定 | 《仙人掌》第一场手改 13.28 秒并交换头两场后，13.28 秒与动画挂到原 `scene_2` | 13.28 秒与 `title-entrance` 跟随场景内容（仍属 `scene_1`） | `pr08-archive-reorder.json`：`correctBinding=true` |
| PR 08 · 归档只读推导 | 八个归档版本的只读推导保持文章与 storyboard 的 SHA-256 | 保持不变 | `pr08-archived.json`：八项 `unchangedOriginalInputs=true` |
| PR 08 · 迁移命令 | CLI 未提供显式迁移预览与应用 | 新增 `video storyboard-migrate <project>`（默认只预览，`--apply` 写入并留 `overrides.yaml.bak`） | 命令测试与预览输出 |
| PR 09 · 重复上传 | 同一测试 MP4 跑两次，每次都发一次上传 PUT | 第一次 1 次 PUT，第二次 0 次 PUT，回执保持第一次的 | `publish-repeat-summary.json`：attempt 1 `uploads=1`，attempt 2 `uploads=0` |
| PR 01/PR 02 · dry-run 混音判定 | 预报与实际混音不一致 | 混音预报与执行同源（渲染尾缓存 + 旁白与图片变更） | `verify.mjs all` 18/18 通过 |

## 修复清单（代码）

| 编号 | 修复 | 位置 |
| --- | --- | --- |
| 1 | 场景缓存身份纳入「哪张图」：Title 卡按命名约定读取的 `assets/images/scene_N.jpg` 现在是渲染输入；`VideoBackground` 的静帧不是 | `packages/video-renderer/src/scene-cache.ts`、`pipeline.ts` |
| 2 | 计划与执行共用同一份图片判定（键组装、旁车比较、旧图收养规则），执行侧不再另算一套 | `packages/make/src/image-plan.ts`（新）、`impact.ts`、`visual-cache.ts` |
| 3 | 视觉审批门按「这次运行将要产出的图片集」判定：将替换的已批准图在花费前就判 stale；`make` 拒绝出片 | `packages/make/src/visual-cache.ts`、`index.ts` |
| 4 | dry-run 不再低报：旁白将重合成、画面将重渲染、混音将重混，三者同源 | `packages/make/src/impact.ts` |
| 5 | 供稿覆盖检查按渲染真正使用的时长判定（实测旁白时长 → 已解析时长 → 文章声明时长），dry-run 与构建同一口径 | `packages/make/src/index.ts` |
| 6 | 配音暖缓存：`voice-cast.json` 记录决策与其输入摘要，无改动重建不再调用顾问；已配音的场景不重配 | `packages/make/src/voice-cast-stage.ts` |
| 7 | 中文引号 `「」`/`『』` 计入对白，配音提示词同步 | `packages/make/src/voice-cast.ts`、`packages/prompts/prompts/voice-cast-analyze.md` |
| 8 | 人工覆盖改按文章的 scene id 归档（跟随内容而非位置），并提供 `video storyboard-migrate` 预览/应用 | `packages/make/src/storyboard-overrides.ts`、`overrides-migration.ts`（新）、`packages/cli/src/storyboard-command.ts`（新）、`packages/media/src/storyboard-timing.ts` |
| 9 | YouTube 发布幂等：回执记录已发布文件的摘要，同一文件再次发布不发起上传 | `packages/cli/src/youtube-command.ts` |

## 复跑命令

```bash
pnpm run build
node scripts/migration/verify.mjs all --repo .          # 18/18 通过
npx vitest run --coverage.enabled=false                  # 2826 项：2824 通过
```

定向用例（归档生产项目）：`restored-edits.mjs`（PR 03）、`candidate-probe.mjs`（PR 03 预报）、`approval-mutation.mjs` 与 `archived-visuals.mjs`（PR 05）、`footage.mjs` 与 `short-footage.mjs`（PR 06）、`pr07-production.mjs`（PR 07）、`pr08-reorder.mjs`、`pr08-archive-reorder.mjs`、`pr08-archives.mjs`（PR 08）、`repeat-publish.mjs`（PR 09）。脚本副本与产物在 `/tmp/vf-production-recheck`。

## 未通过项与说明

完整测试套件（2826 项）有 2 个失败文件：`packages/cli/src/backlog-judge-panel.test.ts` 与 `packages/draft/src/agent.test.ts`。这两处与本轮改动无关——把工作树里未提交的 `packages/llm/src/index.ts`、`packages/llm/src/retry.ts`（限流冷却窗口）暂存后，两个文件 41 项全部通过。它们属于工作树中另一项未完成的改动，本轮未触碰。

本轮只覆盖原验收判为失败的项目。原验收中「受控路径通过」的 PR 04 只做了回归复跑（冷构建合成 2 场，随后 dry-run 预报复用、恢复实际零合成），未重新核对整片重建（归档没有保留原始 WAV 与 TTS 缓存）。

没有修改项目原件、发布平台或归档副本；没有调用付费服务。
