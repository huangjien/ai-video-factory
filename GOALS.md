---
description: 项目目标、成功标准与不可妥协的护栏。在规划新功能、评估改动价值以及提交代码前验收时调用。
---

# Project Goals（项目目标）

代码写完且语法通过**不等于完成**。任何改动只有在推进以下目标、满足量化标准且未触碰护栏时，才算真正完成。目标带稳定编号（G1–G4），实证研究结论按编号引用；编号永不复用。

## 项目目标

### G1 — 产出：话题到可发布成片

- **Metric:** 一支话题端到端产出 1080p 中文解说 MP4（横版 master + 竖版衍生），通过影片 QA 与基准验收。
- **Baseline:** v0.9 已多次端到端交付并发布（README 已发布视频表；2026-12-29 会话完成 judge 榜 #2 条目 draft→make→三平台发布，全链路无人工返工）。
- **Target:** 每支成片 `pnpm acceptance` 通过；`./bin/video qa <项目ID>` 零 error 级 findings。
- **Guardrail:** 人工决策点不被绕过——`article.md` 与 `audio-config.yaml` 的人工修改不得被流水线静默覆盖，重新生成必须显式确认。
- **Method:** `pnpm acceptance`（fixture 缺失时脚本自动 `pnpm data:restore`）；`./bin/video qa <项目ID>`。

### G2 — 代码质量与可维护性

- **Metric:** vitest 通过率与全仓覆盖率；lint / format / build 错误数。
- **Baseline:** 覆盖率阈值强制于 package.json scripts（lines 80 / functions 78 / branches 62 / statements 80）；2026-12-12 全量实测 functions 87.97%、branches 87.67%，高于阈值。
- **Target:** `pnpm build`、`pnpm lint`、`pnpm format:check` 零错误；`pnpm test` 通过，且改动文件自身覆盖率不低于所在包既有水平。
- **Guardrail:** 不为过阈值写无断言测试、排除文件或稀释断言。
- **Method:** `pnpm test`（脚本内含覆盖率阈值门禁）、`pnpm build`（tsc -b 项目引用全量编译）、`pnpm lint`、`pnpm format:check`。

### G3 — 成片质量与事实准确

- **Metric:** 成片稿 judge.absolute 分；影片 QA error 级 findings 数。
- **Baseline:** 排产门槛 judge.absolute ≥ 85（2026-12-29 会话确认）；近期成片稿实测 89–93/A：文字诞生 93/A（历史最高）、无双传 92.7/A、薛伟化鱼 90.9/A、太液池 90.7/A；judge 榜候选池均值 80.9（runs/backlog-judge-panel.yaml，n=10，区间 67.5–88.5）。
- **Target:** 每支成片稿 judge.absolute ≥ 85（跨 judge 模型成立，best-of-N 取优）；QA 零 error 级 findings。
- **Guardrail:** 事实准确——不得虚构可核查的史实或程序细节，史料依据与美术推断分开标注（见 CONTEXT.md）；先例：对照原始文献改写编造细节后，同一影片 judge 82.4 → 91.2（learnings/lessons.yaml "draft"）。
- **Method:** `pnpm prompts:eval`（离线回归）、`pnpm prompts:eval:judge`（LLM 打分）、`./bin/video qa <项目ID>`（error/warn 两级，阈值见 packages/qa/src/severity.ts）。

### G4 — 成本可控

- **Metric:** 月度付费 API 支出（USD）；单集动镜生成秒数与场景图像重生成张数。
- **Baseline:** 月预算 $60、warn_at 80%（$48）已账本化（config/model-prices.yaml `budget`）；动镜 meta-muse 直连 $0.08/s（同文件 2026-12-28 核价；16s ≈ $1.28 实测）；风格试验失控实测一次翻转整片 ~28 张图重付费（learnings/lessons.yaml "visuals"）。
- **Target:** 月支出 ≤ $60（已花 + 预估超限即拦截，$48 预警）；动镜走 MOTION_BUDGET_SEC 秒数门（超限跳过留收据）；重生成仅限缓存真正失效的场景。
- **Guardrail:** 缓存命中优先——不翻转正式项目的 `image_style` / provider / 主题（试验用项目副本）；跨场景图像 md5 去重后才允许重画。
- **Method:** `./bin/video credits --json`（deepseek/minimax/glm 余量）；backlog 费用预估闸门（按 config/model-prices.yaml 单价累计，`budget.monthly_usd` 拦截）。

## 跨目标护栏（任何情况下不得突破）

- **安全与密钥**：API key、凭据只进环境变量；不进代码、配置、日志或 git。
- **向后兼容**：已发布 npm 包的公共 API、VDSL schema、CLI 命令行为，不做无迁移方案的破坏性变更。
- **可回滚与可观测**：生产运行留档（runs/ + git）；数据库与 Data API 数据变更带恢复路径（`db restore` / `pnpm data:restore`）。

## 验收命令清单（提交或宣告完成前实际运行并确认通过）

- `pnpm build` — 全量编译（`make build` 同义）
- `pnpm lint` — eslint（`make lint`）
- `pnpm format:check` — prettier（`make format-check`）
- `pnpm test` — vitest + 覆盖率门禁（`make test`）
- `pnpm acceptance` — 基准样片端到端验收
- `pnpm benchmark:verify` — 基准一致性校验
- 提示词/文案改动：`pnpm prompts:eval`（离线回归）、`pnpm prompts:eval:judge`（LLM 打分）
- 影片级改动：`./bin/video qa <项目ID>`、`./bin/video make` 后抽查成片；付费重生成前先 `./bin/video visuals` 缓存核对
