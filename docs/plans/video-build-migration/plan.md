# Video Factory 构建流程迁移计划

迁移后的 `video make`、`video make --dry-run` 和 `video make --resume` 共用输入解析、适用的审批规则和产物复用判定。按顺序处理审批一致性、恢复正确性和重复规划，再把会改写正文的配音准备移到合成前，拆开 storyboard 的人工编辑与生成数据。独立的 `video resume` 继续支持旧项目，对 article 项目复用同一生产入口。

**首批验收条件。** 审批阻止执行时，生成、渲染和发布调用数为零。成功构建后重复运行时，无变更素材的付费生成调用数为零。修改输入后，恢复构建刷新受影响的产物，结果与相同输入的干净构建一致。先交付 PR 01–03，再用实际复现结果更新后续估算。

## PR 顺序和依赖

| PR | 改动 | Playbook | 分支来源与合并顺序 | 预估 |
| --- | --- | --- | --- | --- |
| 01 | 离线 CLI 验证与基线 | Feature | 从 `main` 开始，先合并 | 1–2 天 |
| 02 | 统一生产审批入口 | Bug fix | 依赖 01。与 03 可同时开始 | 1–3 天 |
| 03 | 恢复时按当前输入判断复用 | Bug fix | 依赖 01。与 02 可同时开始 | 2–4 天 |
| 04 | 共享 TTS 判定 | Refactoring | 依赖 02 和 03 | 2–4 天 |
| 05 | 共享图片判定 | Refactoring | 依赖 04 | 2–4 天 |
| 06 | 统一渲染和混音复用判定 | Refactoring，新增预测行为用 Feature | 依赖 05 | 2–5 天 |
| 07 | 将配音编辑移到合成前 | Feature + `architect` | 依赖 06 | 3–6 天 |
| 08 | 将人工覆盖项与生成时间线分开 | Prototype + Feature + `architect` | 原型读现有项目可提前做，生产改动依赖 07 | 7–15 天 |
| 09 | 精简重复的工作流进度和文档 | Refactoring | 依赖 08，按调用方清单决定删减范围 | 3–7 天 |

PR 01 合并后，PR 02 和 PR 03 各自从更新后的 `main` 创建 worktree。PR 02 主要改 CLI，PR 03 主要改 `@video/make`。两者需要调整同一份共享 fixture 时，由先合并的一方提交改动，另一方更新基线后复验。PR 04 到 PR 09 按依赖顺序开始。表中的时间是单人实现和验证的估算，外部服务等待时间另计。

**交付审阅。** PR 02、03、06、07、08 以及任何会修改 CLI 语义的 PR 09，在合并前给操作方展示受影响的命令输出或项目文件。PR 04、05 的搬迁保持现有 CLI 输出语义。对比发现错误预测时，把行为修正拆成明确的 Bug fix，纳入审阅。

## 实施约定

- [ ] 用 `figure-it-out` 跟踪整轮实施。每个 PR 按上表对应 playbook 执行。改动涉及多调用方或数据格式时，用 `architect` 定输入的所有者、调用顺序和兼容范围。只有实验能决定方案时，才用 Prototype。遇到仍有争议的设计时，用 `interrogate` 复查可复现的问题。
- [ ] 从当时的 `main` 建独立 worktree，记录基线 SHA。当前工作目录有既有修改。分支涉及这些修改时，先确认哪一份代码会进入 `main`。当前 pstack 文件未跟踪，给 Codex 当前技能目录的绝对路径。需要设定角色模型时再用 `setup-pstack`。参见 [Codex 适配说明](../../../.agents/skills/poteto-mode/SKILL.md#harness)。
- [ ] Bug fix 先记录失败用例，再修复并重跑。Refactoring 先固定当前行为，再迁调用方，最后删除旧实现。内部 helper 和调用方同批迁完。旧项目数据由显式兼容读取和可回滚的转换处理。
- [ ] 每个 PR 记录父分支与候选 SHA、命令、退出码、provider 调用数、产物证据、性能样本和已知限制。由未写该改动的人或 agent 用真实 CLI 重跑。用 Opening a PR 提交证据，用 Babysit 跟进检查，用 Shipping 合并已验证的 PR。委托到验证完成后交还时用 Autopilot-stack。
- [ ] 保留实际生产用到的中文和英文版、竖版、供稿视频、角色参考及来源记录、视觉和小说审批、发布回执。QA 报告和经测量的音轨时长参与交付验收。把审批回执当作人工决定，把 journal 当作历史记录，把缓存当作可重建数据。发布和排程继续消费已完成产物。

### 已知基线与待验证项

- 在当前工作树运行 `run-make`、`render-cache`、`make-command`、`workflow-commands`，上轮观察到 34 项通过。本轮运行 `storyboard-sync`、`preserve-motion-plan`、`impact`、`tts-cache`，31 项通过。两组结果都来自当前工作树。以 PR 01 的干净基线为实施对照。
- 本轮用已构建的 `bin/video` 和临时项目运行 dry-run。合法 backlog 返回 0，报告一条待合成旁白。损坏 backlog 返回 2。两个场景的项目文件内容均未变化。完整的调用拦截和支出断言列入 PR 01。
- 本轮用临时文件调用现有渲染缓存和 journal helper。修改 storyboard 后观察到 `tailHit=false`、`journalDone=true`。这验证了两个判定能够冲突。实际 CLI 恢复后是否返回旧 MP4，列入 PR 03 的红测。
- `video resume` 对 article 项目直接调用 `runMake`。审批绕过来自静态走查，PR 02 要用本地 provider stub 拿到端到端证据。旧 storyboard 的覆盖项范围、已批准来源的迁移方式和真实渲染耗时仍待采样。[审批入口](../../../packages/cli/src/make-command.ts#L99) · [恢复入口](../../../packages/cli/src/workflow-commands.ts#L95) · [journal 判定](../../../packages/make/src/make-journal.ts#L160)

### 共同验证方式

用专门的临时项目和本地 provider stub。清除继承的生产凭据，将外部调用计数并拦截，避免验证写入真实 backlog 或触发发布。保留真实 CLI、FFmpeg 和 Remotion。使用实际已合成的测试音频与固定图片，避免模型波动干扰比较。远程 fixture 缺失时，核心测试仍可运行。完整 acceptance 可能用数据 API 恢复历史 benchmark，适合另跑。[现有 CI](../../../.github/workflows/test.yml) · [acceptance 脚本](../../../scripts/acceptance.mjs)

```bash
pnpm run build
pnpm exec vitest run --coverage.enabled=false packages/make/src/run-make.test.ts packages/make/src/render-cache.test.ts packages/cli/src/make-command.test.ts packages/cli/src/workflow-commands.test.ts
./bin/video make sample --cwd "$fixture_root" --dry-run --fake --image-provider none --image-sources off --voice-cast off
ffprobe -v error -show_streams -show_format -of json "$rendered_mp4"
```

`sample`、`fixture_root` 和 `rendered_mp4` 由 PR 01 的 runner 提供。上述 `--fake` 命令只验证离线规划。涉及真实路由的测试用本地 stub 走对应的 provider，独立 `video resume` 按原有参数测试。

**性能比较。** 每项先在当前 `main` 记录共享基线，再在该 PR 的父版本与候选版本上使用同一 runner、机器和 fixture 测量。比较前预热 Node 和 Chromium。每组记录 5 次中位数，冷构建和热缓存分别测量。短 CLI 的时间失败线为超过父版本中位数的 `max(100 ms, 15%)`。实际渲染的失败线为超过父版本中位数的 15%。这些数值是计划采用的初始验收预算。若基线波动越过预算，先复测并明确记录无法判断的项目。调用或重建次数按下文各 PR 的精确上限判定。

## PR 01 建立离线 CLI 验证

- [ ] **依赖与范围。** 从 `main` 开始。改动限于 `scripts/` 下的迁移验证 runner 和 fixtures、配套测试。复用现有 CLI 测试的临时项目布局和本地 HTTP stub。
- [ ] **交付。** 提供一个可重复运行的命令。用两个场景、可变旁白、固定图片和音频生成独立项目。准备审批齐全与缺失、损坏 backlog、缓存已预热三种状态。支持中断后续跑。为后续 PR 追加供稿视频、英文版和竖版 fixture。
- [ ] **单测。** 验证 fixture 根目录、输出路径和调用计数。确认故障注入可稳定停在指定步骤，CLI 仍从正常入口启动。
- [ ] **真实 CLI。** 用 `make --dry-run` 检查退出码和目录内容。运行一次带本地素材的 `make`，保存退出结果、日志、调用计数和 `ffprobe` 结果。另跑一次故意缺素材的命令，验证 runner 会判失败。
- [ ] **性能。** 先测 `main` 上直接执行同一 CLI 的时间与调用计数。接入 runner 后比较 CLI 子进程中位数，套用共同时间预算。runner 引入的生产外部调用上限为 0。
- [ ] **回滚。** 移除 runner 和 fixture 即可。保存验证输出供后续 PR 复跑。

## PR 02 统一生产审批入口

- [ ] **依赖与范围。** 依赖 01。改 `packages/cli/src/make-command.ts`、`workflow-commands.ts` 和对应测试。用测试覆盖 `backlog-auto.ts`、`vertical-command.ts` 等调用方。若需要从 CLI 内拆出审批 helper，移完同一规则的调用点。沿用 `novelGatesPending` 与现有视觉审批，保持 `@video/make` 的项目级职责。
- [ ] **交付。** article 项目的独立 `resume` 走相同生产审批。测试项目路径、原项目与语言工作目录的身份解析、缺失审批、损坏 backlog 和录入完整审批。核对独立 `resume` 路由是否会新增完成回执或同步。保留已有回执行为，任何有意更改写入评审。
- [ ] **单测。** 运行 `make-command.test.ts`、`workflow-commands.test.ts`、`backlog-store.test.ts`、`visuals-command.test.ts`。验证小说路径缺任一回执时退出 2，损坏 backlog 也退出 2，旧流程的状态与提示保持兼容。
- [ ] **真实 CLI。** 用同一临时项目分别驱动 `make`、`make --resume`、独立 `resume`。检查拦截结果、退出码、待补事项和文件写入。审批齐全时应进入原流程。加一组热缓存用例，确保缓存存在时仍检查当前必需审批。供稿视频、竖版和自动排程另跑对应入口或集成测试。
- [ ] **性能。** 在 `main` 先测普通 `make --dry-run` 和缺审批用例的前置检查时间。候选按短 CLI 预算比较。被拦截路径的模型、媒体生成、渲染和发布调用数上限为 0。
- [ ] **回滚。** 提交只改变入口和检查。回归时回滚该 PR，按原入口执行生产任务，保留已有回执。独立 `resume` 在修复重新验证前只用于明确允许的路径。

## PR 03 按当前输入恢复构建

- [ ] **依赖与范围。** 依赖 01。改 `packages/make/src/index.ts`、`make-journal.ts` 和关联缓存、测试。需要更新 `--resume` 帮助时，与 PR 02 的 CLI 改动顺序合并。
- [ ] **交付。** 保留 journal 的故障位置、状态和诊断。删除以成功记录与文件存在为条件的通用复用分支。允许 TTS、图片和渲染各自用当前输入判断。缺少可信缓存身份的步骤重新计算。保留已有 sidecar 版本，必要的失效限定到受影响的步骤或文件。
- [ ] **单测。** 先在 `run-make.test.ts` 加入旧产物尚存时的输入变更红测，配合 `render-cache.test.ts` 验证缓存 miss 后确实执行。覆盖损坏或缺失 sidecar、部分输出缺失、相同输入重试。将现有“跳过 TTS 步骤”断言改为“未变化场景合成 0 次”。
- [ ] **真实 CLI。** 预热，注入中断，分别改旁白、替换图片、调整混音配置，然后运行 `make --resume`。对照同输入的干净构建，检查字幕时间、`ffprobe`、固定帧和音频内容。保持一条未变更场景作为复用对照。重复运行应成功且无重复生成。
- [ ] **性能。** 在 `main` 记录热构建时长、分步骤调用数和一次冷渲染基线。候选按共同时间预算比较。无变更时合成、图片生成、重渲染和混音次数均为 0。单场景旁白编辑的 TTS 调用上限为 1，单改混音的前置媒体调用上限为 0。
- [ ] **回滚。** 保留旧 journal 和可复用素材。回滚后需要重跑的任务用普通 `make`，并检查相关 sidecar 和最终产物。保留出问题的 fixture 作复现。

## PR 04 共享 TTS 判定

- [ ] **依赖与范围。** 依赖 02 和 03。改 `packages/make/src/impact.ts`、`tts-cache.ts`、`narration.ts`、`index.ts` 和测试。CLI 只在透传相同解析参数需要时调整。
- [ ] **交付。** 每个场景由同一实现解析旁白、语言、voice、provider、model、停顿和 WAV 缓存身份。dry-run 输出合成、复用或需进一步确定。执行消费相同判定。只在执行发生实际调用时选择重试或 fallback。保留现有缓存键，删除 dry-run 中重复的推导。
- [ ] **单测。** 运行 `tts-cache.test.ts`、`impact.test.ts`、`narration.test.ts`、`run-make.test.ts`。覆盖显式 voice、默认 voice、翻译、父版音频复用、缺 WAV、provider 或 model 变更。
- [ ] **真实 CLI。** 对中文主版、已有英文 workdir 和竖版旁白复用各执行 dry-run 与 make。比较预报的场景和 stub 调用。测试一次 provider 回退。dry-run 期间比较临时项目文件和 journal，生成调用与写入均为 0。
- [ ] **性能。** 在 `main` 先测相同 seed 的 dry-run 和热 TTS。候选短 CLI 套用时间预算。相同输入的 TTS 调用数上限等于父版本。既有合格缓存命中后该场景调用上限为 0。
- [ ] **回滚。** 恢复两个旧调用方。保留 WAV 和 sidecar。若行为无法保持，拆出差异对应的 Bug fix。

## PR 05 共享图片判定

- [ ] **依赖与范围。** 依赖 04。改 `packages/make/src/impact.ts`、`visual-cache.ts`、`image-sources.ts`、`scene-cast.ts`、`index.ts` 及测试。关联 `visuals` 调用方在同批迁移。
- [ ] **交付。** 共用生成、复用和接纳旧素材的判定，统一 provider、尺寸、画风、角色参考和来源 digest 的输入。历史搜索与 provider fallback 在执行时解析。无法确定的计划项要标记原因。保留来源归属、批准过的角色参考和已采用的视觉素材。
- [ ] **单测。** 运行 `impact.test.ts`、`visual-cache.test.ts`、`image-sources.test.ts`、`attribution-refresh.test.ts`、`scene-cast.test.ts`。覆盖旧图无 sidecar、批准参考变化、引用来源变化、无图模式和跳过自绘场景。
- [ ] **真实 CLI。** 对历史图片、批准关键帧和角色参考 fixture 运行 dry-run、`visuals` 和 `make`。对照实际调用序列和来源 sidecar。修改一张输入图后检查受影响场景和视觉审批状态。若本次决策改变实际画面，先按 Bug fix 对照旧输出并审阅。
- [ ] **性能。** 在 `main` 先测热图片路径、dry-run 和源检索次数。候选套用短 CLI 预算。已有可复用图片的生成和搜索调用数上限为 0。只改一幅图的已知场景时，其他场景的调用数上限为 0。
- [ ] **回滚。** 回转代码并保留图片、来源 sidecar 与审批。缓存键有变化时用同一 fixture 证明能继续读取旧键，或记录哪些受影响的素材要重算。

## PR 06 统一渲染和混音复用判定

- [ ] **依赖与范围。** 依赖 05。改 `packages/make/src/impact.ts`、`render-cache.ts`、`index.ts` 和 `packages/video-renderer/src/scene-cache.ts` 的相关调用方及测试。保持 VDSL、Remotion 和 FFmpeg 的现有使用方式。
- [ ] **交付。** 共用场景缓存、预览和混音所需的当前输入。覆盖 VDSL、字幕、图片、文字叠加、供稿片段、音轨、混音参数和实现版本。修改文件的内容对复用有影响时验证内容身份。按媒体体积测量是否复用已有 digest 或需补充内容检查。依赖待生成 WAV 或图片的判断到素材就位后重算。若发现现有键漏掉输入，先独立交付能复现的修正，再迁移输出计划。
- [ ] **单测。** 运行 `render-cache.test.ts`、`scene-cache.test.ts`、`impact.test.ts`、`run-make.test.ts`、`mix.test.ts`。检查缺输出、同名换内容、只改音轨、只改字幕和供稿片段替换。
- [ ] **真实 CLI。** 对静帧版与供稿片段版运行 dry-run、make、make-footage 和恢复构建。比较可确定的计划、实际重渲染场景、混音触发和成片。验证 `ffprobe` 的流、时长、分辨率，以及固定时点的视频帧和字幕。
- [ ] **性能。** 在 `main` 先测冷渲染、热缓存和编辑一场的渲染时长。候选套用渲染预算。无变更时渲染和混音次数上限为 0。只改一段供稿视频时，无关场景重渲染次数上限为 0。
- [ ] **回滚。** 保留旧版可读的缓存和成片路径。键修订需带版本。回滚时按版本选择旧 sidecar 或局部重建，保留最后一次通过 QA 的成片。

## PR 07 把配音编辑移到合成前

- [ ] **依赖与范围。** 依赖 06。改 `packages/make/src/voice-cast-stage.ts`、`voice-cast.ts`、`index.ts`、`packages/cli/src/draft-command.ts` 或选定的准备入口及其调用方。用 `architect` 确认配音文本、角色绑定和导出物的位置。
- [ ] **交付。** 在合成之前完成会改写内容的配音准备。让人工能检查建议和批准修改。构建读取确认后的旁白文本和角色配置。保留单旁白、`--voice-cast off`、已批准角色绑定、已有 per-scene WAV、语言版以及回退行为。内容变更仅让与其相关的审批重新检查。
- [ ] **单测。** 运行 `voice-cast.test.ts`、`voice-cast-stage.test.ts`、`voice-cast-dub.test.ts`、`voice-cast-stage` 与 `make` 的衔接用例。覆盖单人旁白、已引用对话、转述改写、明确关闭、顾问不可用、角色缺 voice。
- [ ] **真实 CLI。** 对含转述对白和已有批准角色的小说 fixture，跑准备、人工确认、make、resume。留存审核前后的文本，比较构建前后的 `article.md`、人工配置摘要和实际角色音轨。既有项目的配音回执仍可读。
- [ ] **性能。** 在 `main` 用固定顾问响应先记录一次改写造成的 TTS 调用和时长。候选每段最终文本最多合成 1 次，构建过程中合成已被替换的旁白次数上限为 0。未改输入的重复构建顾问和 TTS 调用上限为 0。无改写路径应用共同渲染预算。
- [ ] **回滚。** 保存已有 `article.md`、角色绑定和 per-scene WAV。回滚版本前为历史项目保留原入口和产物格式。确认旧版本读取新准备结果的方式；无法读时用原项目副本。

## PR 08 拆开人工覆盖项和生成时间线

- [ ] **依赖与范围。** 依赖 07。原型从临时项目副本读取。生产范围为 `packages/make/src/index.ts` 中的 storyboard 同步、`packages/draft/` 的派生逻辑、`packages/vdsl/`、受影响的渲染与 CLI 读写方及迁移测试。仅经调用方盘点后触及 schema。
- [ ] **原型判定。** 取手工改过 motion、布局、时长和供稿绑定的现有项目副本。比较“继续把旧 storyboard 作为显式作者输入”和“可无歧义提取的字段迁到 scene ID 对应的覆盖项”。用现有 VDSL 渲染逐项对照。凡缺少可比较的源版本或存在冲突，列出字段供人工审阅，并让该项目继续通过旧读取路径。
- [ ] **交付。** 新路径明确以 article、audio config、覆盖项和已解析媒体生成可验证的 VDSL。根据实测音频生成时间和字幕。保留旧 storyboard 的兼容读取。转换提供 diff、备份和显式应用，按稳定 scene ID 匹配。不得因为字段不认识而静默删除。审批与来源引用的内容有变化时，给出明确的重新确认提示。
- [ ] **单测。** 运行 `storyboard-sync.test.ts`、`preserve-motion-plan.test.ts`、`sync-durations.test.ts`、`text-overlay-script.test.ts` 和 VDSL schema 测试。覆盖场景重排、ID 兼容、覆盖项冲突、审批范围、同一转换重复运行。
- [ ] **真实 CLI。** 对中文节目、带角色参考的改编、已有英文版和竖版、供稿视频各选一份。用只读迁移预览比对，再在副本应用。保留旧版和新版解析产物以及 render diff。用 `ffprobe`、抽帧、音轨和字幕时间比对。任何非预期差异在迁移前修正或留在旧读取路径。
- [ ] **性能。** 在 `main` 用相同 fixture 先测 storyboard 同步、热构建和冷渲染。候选比较各自预算。只转换格式且解析结果相同的已合格媒体，付费再生成次数上限为 0。记录真正需要重渲染的场景和原因。
- [ ] **回滚。** 按项目恢复备份并选择旧读取路径。保留人工覆盖、所有批准项与来源记录。完成前避免批量写入生产项目。

## PR 09 精简重复工作流和文档

- [ ] **依赖与范围。** 依赖 08。盘点 `packages/workflow/src/` 的状态与失效逻辑，`packages/cli/src/` 的 CLI 和 backlog 消费者，以及 `docs/workflow.md`、`docs/USAGE.md`、`docs/USAGE.zh-CN.md`、README 与生成文档。仅删除已经没有调用者的内部状态或分支。
- [ ] **交付。** article 项目从当前产物显示构建进度，保留阶段审批、checkpoint、rollback、发布回执与运维记录。明确旧 storyboard 项目的恢复和批准入口。公开命令退役单独提交并附调用方清单，作为可选后续。已有必要兼容项保留到业务确认迁完。
- [ ] **单测。** 运行 `workflow-commands.test.ts`、`status-command.test.ts`、`command-guards.test.ts`、`backlog-auto.test.ts` 和 `packages/workflow/src` 的测试。核对 [workflow 状态与审批](../../../docs/workflow.md) 引用的命令，运行 `node scripts/generate-command-docs.mjs --check`。
- [ ] **真实 CLI。** 用临时项目驱动 `make`、`resume`、`status`、`approve`、`rollback`，以及旧 storyboard 的 preview 和 final。对照操作结果和回执。自动排程和发布只用 stub 或项目已有离线验证，查看完成状态和幂等记录。
- [ ] **性能。** 在 `main` 先测 status、resume 和相同回执上的重复执行。候选按短 CLI 预算比较。无变更重复调用产生的付费生成和上传次数上限为 0。
- [ ] **回滚。** 保留 checkpoint、旧状态和发布回执格式。回滚后用现有记录恢复，检查最后产物与发布目标，避免重复执行已完成的上传。

## 迁移结束条件

- [ ] PR 02 至 06 的审批、重建、复用和 dry-run 结论在真实 CLI 一致。已知工作准确列出，条件性工作标明依赖。
- [ ] 代表项目通过音视频 QA。中英文、竖版、供稿视频、人工覆盖和角色参考都有可复跑证据。
- [ ] 正常构建保留已确认的编辑输入。只有明确的编辑命令或批准动作改变作者数据与审批。旧格式保留的范围、转换风险和回滚步骤随交付记录。
- [ ] 所有合并的 PR 有验证证据与清楚的依赖。暂缓的 PR 或兼容移除有具体验证缺口。进一步合并 package 只有在能删除重复逻辑、减少调用方依赖且覆盖现有行为时才单独立项。
