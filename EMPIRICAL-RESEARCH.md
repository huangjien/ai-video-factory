---
description: 实证研究与现实检验协议。在接到陌生需求、复杂 Bug、性能问题或存在多种技术方案时，写正式代码之前必须先调用。
---

# Empirical Research（实证研究）

禁止仅凭猜测或过时记忆直接编写业务代码。在承诺某条实现路径前，必须先通过真实证据验证假设。选**最便宜的、可能证伪假设的检查**先做，而不是最容易证实它的检查。

## 1. 强制触发场景

遇到以下任意情况时，必须暂停直接编码，先执行实证研究：

1. **复杂或偶发 Bug**：无法一眼定位根因的报错、状态异常或环境差异（渲染帧错位、字幕不同步、QA palette drift、provider 池崩溃等）。
2. **性能与资源瓶颈**：渲染时长、单集生成费用、LLM token 成本、包体积的优化。
3. **多方案权衡**：存在 2 种及以上可行实现（provider/模型选型、动镜 vs 静帧+push、索引与检索策略、prompt 模板改写）。
4. **陌生/新版本依赖**：调用当前锁定版本的库 API（Remotion 4、TS 7、provider SDK）或框架特性时。
5. **会失效生成缓存键的参数改动**：`image_style`、provider、主题等任何会让已付费场景重新生成的改动——先估算失效半径（实测先例见 docs/research/2026-12-21-style-trial-cache-blast-radius.md：一次风格试验翻转导致整片 ~28 张图重付费）。
6. **prompt 模板或评测阈值改动**：先跑 `pnpm prompts:eval` 建立改动前后对比，再决定是否落地。

## 2. 验证步骤（Reality Check）

按以下顺序收集证据：

1. **查本地真实环境**：
   - 先查 `learnings/lessons.yaml`——本项目已沉淀的实证教训（按 scope 索引：draft / visuals / render / motion / image-prompt），多数重复踩坑在此有记录；再看 `docs/research/` 已有的研究笔记。
   - 再看依赖真实版本：根与各包 `package.json`、`pnpm-lock.yaml`；不要假设"应该是最新版"。
   - 看现有实现与配置：`docs/architecture.md`、`docs/schema.md`、CONTEXT.md（叙事风格领域语言）、config/model-prices.yaml（单价与预算）。
2. **查权威文档或源码**：API 用法疑问直接查 `node_modules` 中安装版本的源码或对应版本文档；跨包行为看包内实现，不凭记忆。
3. **构建最小复现 / 小规模实验**：
   - **修 Bug**：单场景/单镜头最小复现，默认用 mock provider 或 `--offline` 模式（不花钱），捕获真实报错堆栈和输入输出。
   - **做优化/选型**：用代表性小样本跑 `pnpm prompts:eval`（离线）、`pnpm benchmark:verify` 或 `./bin/video qa` 指标对比；需要付费 A/B 时在**项目副本**上做，胜出方案才回到正式项目执行一次。
   - 实验脚本放临时目录（不进 git 的 scratch 位置），验证完毕按需清理，不污染正式业务代码。

## 3. 输出格式要求

在修改正式业务代码前，先按以下结构简要汇报：

- **假设（Hypothesis）**：当前面临的问题及初步猜测，改写成可证伪的表述（"改 X 会改善 <G 指标> 若干、不触碰 <护栏>，且符合 <P 原则>"）。
- **证据（Evidence）**：实际运行的命令、测试数据、日志片段或文档/源码依据；对比多个方案时用简洁表格列出实测数据，并附护栏指标的读数。
- **结论与方案（Decision）**：结合 `PRINCIPLES.md`（引用 P 编号）与 `GOALS.md`（引用 G 编号），给出唯一结论——采纳 / 改造后采纳 / 拒绝（写明杀死它的事实）/ 需人工决断（仅限品味、策略类问题），及原因。

待方向明确（或经用户确认）后，再开始修改正式代码。

## 4. 证据沉淀

- 研究笔记写入 `docs/research/`（文件名 `YYYY-MM-DD-标题.md`，含 `**Verdict:**` 一词结论与 P/G 编号引用），先例见 2026-12-21-style-trial-cache-blast-radius.md。
- 结论落地的可复用教训：按现有 schema 追加到 `learnings/lessons.yaml`（含 scope、projects、日期、置信度）。
- 需要代码/规则改动的系统性改进：写 `learnings/improvement-proposals/` 提案，不直接改库。
- 一次性实验脚本不提交；证明原则或目标本身错了，带证据提案修订 PRINCIPLES.md / GOALS.md，不单方面改。
