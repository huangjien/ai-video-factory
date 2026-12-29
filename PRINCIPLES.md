---
description: 项目设计原则与工程权衡过滤器。当面临多种实现方案、技术选型、依赖引入或重构边界判断时调用。
---

# Design Principles（设计原则）

原则按优先级从高到低排列：冲突时，高优先级覆盖低优先级。每条原则带稳定编号（P1–P5），实证研究笔记与评审按编号引用；编号永不复用。

## P1 — 简单与可读性优先，拒绝过度抽象

- **Rule:** 局部直观的代码优先于为"未来可能复用"引入的抽象层；相同逻辑在 3 个以上真实场景稳定出现时，才抽公共模块；已有 `@video/*` 公共包能完成的事，不在私有实现里重写。
- **Because:** 多层抽象、工厂模式或元编程让一次性修复在包间漂移，读代码与改代码的成本高于省下的重复。
- **Example:** LLM 结构化调用只走 `@video/llm` 一份共享 agent loop（README Stack 注明理由：reasoning-strip 修复不能在 agent 间漂移），禁止各包另起一套；`@video/cli` 只做命令编排（依赖全部能力包、无人依赖它），provider 调用统一走 `media-generators`/`tts`，零私有副本。

## P2 — 依赖克制

- **Rule:** 优先使用 Node 标准库与工作区现有包（`@video/*`）；新第三方包须同时满足自研成本更高、维护活跃、无已知安全漏洞、体量匹配需求，缺一不引入。
- **Because:** 每个依赖都是长期维护与安全负担；装上容易，拆下难。
- **Example:** `typescript-eslint` 不支持 TS 7 时移出 lint（见 eslint.config.mjs 头注释），回归条件与再评估日期记录在 docs/roadmap/typescript-eslint-ts7.md，而不是硬留一个装不上的类型感知规则集。

## P3 — 显式优于隐式，失败要快

- **Rule:** 所有外部 I/O（LLM 调用、图像/TTS/视频 provider、Data API、文件读写）显式配置超时、错误处理与降级路径；provider 池失败必须可显式指定 fallback；禁止静默吞异常（空 catch），错误日志含定位上下文但不泄敏感信息。
- **Because:** 静默失败把成本推迟到成片 QA 甚至发布之后；显式失败让问题在发生点暴露。
- **Example:** learnings/lessons.yaml "draft"：openai key 无余额时池 fallback 仍命中 openai，整 run 崩溃——此后显式 pin `--model glm` 成为惯例。

## P4 — 最小修改半径

- **Rule:** 修复 Bug 或新增局部功能时仅修改直接相关代码；不顺手重构、格式化或重命名无关文件；发现潜在债务只在回复中指出。
- **Because:** 无关改动放大评审面与回归面，并把意图噪声混进 diff。
- **Example:** 把成片 QA 措辞从"high-severity"修正为 packages/qa/src/severity.ts 实际的 error/warn 两级时，只改 GOALS.md 一行，未动 QA 包代码。

## P5 — 契约与边界清晰

- **Rule:** 跨包、跨流水线阶段的数据结构必须有明确类型定义与入口校验（zod schema + TS 类型）；`article.md` 与 `audio-config.yaml` 是唯一人工编辑契约，其余一切文件由流水线派生。
- **Because:** 派生文件被手改后会在下次派生时静默丢失；边界无校验时，坏数据要到付费生成阶段才爆炸。
- **Example:** captions_source 改动只编辑 article.md、由 make 重派生（packages/make/src/index.ts 派生跟踪 + storyboard-sync 回归测试覆盖），不直接改派生 storyboard。

## 技术栈专属约束（本项目：pnpm + TypeScript monorepo）

- **TypeScript**：
  - `tsconfig.base.json` 已开启 `strict` / `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` / `verbatimModuleSyntax`；禁止用 `any`、`@ts-ignore`、`eslint-disable` 或在单个包里关闭 strict 来绕过。
  - 全仓 ESM（`"type": "module"`）+ NodeNext 解析，Node ≥ 22；新包继承 base 配置，不另立 compilerOptions。
- **结构与配置**：
  - 进入流水线的结构化数据（storyboard、audio-config、VDSL）在边界处过 zod 校验；schema 变更须同步 docs/schema.md。
  - 影片调色板只来自 `@video/theme` 的 9 套 `style.theme`，经 theme prop 流入渲染组件（theme 包自述只管词汇与解析规则，不定义像素）；组件局部的非调色板色值（品牌签名常量 `SIGNATURE_INK`/`SIGNATURE_CINNABAR`、代码语法主题 `darkTechTheme`、特效色）不属影片调色板，允许与消费者同处，但不得用作影片调色板色。
- **Remotion / 渲染**：
  - 组合必须确定性：同一输入渲染出同一输出；时长、帧率等数值在 schema 或主题配置中定义，不在组件里隐式计算。
- **LLM 与付费 provider 调用**：
  - 统一走 `@video/llm` 与 provider 抽象层；API key 只从环境变量读取。
  - 测试与试验默认 mock / `--offline` 模式；真实付费调用必须能命中缓存键，且失败路径明确。

## 明确的反模式（Anti-patterns）

- 不要为了消除警告而关闭静态检查或 lint 规则（含 tsconfig 与 eslint）。
- 不要在业务代码中硬编码环境配置、密钥、魔法数字或绝对路径。
- 不要在未确认影响范围前修改已发布 npm 包的公共 API、VDSL schema 或 CLI 命令行为。
- 不要在正式项目上直接翻转 `image_style` / provider / 主题做风格试验：这会失效全部场景图像缓存键，等于整片重新付费生成；试验用项目副本（见 docs/research/2026-12-21-style-trial-cache-blast-radius.md 与 learnings/lessons.yaml "visuals"）。
- 不要绕过缓存与去重（如跨场景图像 md5 去重）重复调用付费生成 API。
