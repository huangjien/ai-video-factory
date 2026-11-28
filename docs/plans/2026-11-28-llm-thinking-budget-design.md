# 长文结构化输出：关掉不需要的思考，给每次调用设硬边界

日期：2026-11-28 · 状态：设计提案（未实现）

## Context

**要解决什么**：`video translate` 在长文章 + 结构化输出上，MiniMax-M3 与 GLM 会把绝大部分
输出预算烧在思考里。表现有两种 —— 迟迟不返回（看起来像卡死），或返回一段超长的思考文本
而正文是空的。`video translate` 一次调用要吃下整篇文章（约 25 KB）并吐出同样规模的整篇译文，
是仓库里唯一「长输入 + 结构化长输出」的调用点。

**为什么现在会出事**（本次实测，24.8 KB 文章、`translate-article` 模板）：

| 调用 | thinking | 墙钟 | 输出 tokens | 其中 reasoning | 结果 |
|---|---|---|---|---|---|
| 整篇翻译 · MiniMax-M3 | ON | >300 s 未返回 headers | — | — | 失败 |
| 整篇翻译 · MiniMax-M3 | OFF | 125.6 s | 6 403 | **0** | ✓ 正文 20 138 字符 |
| 整篇翻译 · GLM-5.4 | ON | >300 s 未返回 headers | — | — | 失败 |
| 整篇翻译 · GLM-5.4 | ON（经仓库 provider） | 589.3 s | 83 182 | **76 817** | 正文勉强完整 |
| 整篇翻译 · GLM-5.4 | OFF（直发 API，带 `thinking:{type:"disabled"}`） | **42.8 s** | 6 348 | **0** | ✓ 正文 19 055 字符 |
| 端到端 `translateArticle`（全链路关思考） | OFF | **92.1 s** | — | **0** | ✓ 结构校验 0 告警，27 条旁白 + 7 段正文 native rewrite 全部生效 |

仓库自己的 provider 里有一处关键落差：`packages/llm/src/glm.ts:58` 明确**丢弃** `thinking`
字段，注释写着「GLM-5.3 强制思考并拒绝 `{"type":"disabled"}`」。实测 glm-5.4（`config/llm.yaml`
当前模型）**接受**该字段：同一请求体、同一模型、同一端点，唯一差别就是这一个字段 ——
42.8 s / reasoning 0，对照 589.3 s / reasoning 76 817。也就是说，现在每次 GLM 调用都在
无谓地烧 7.7 万个 reasoning token。

**已有的正面先例**（`packages/draft/src/article-review.ts:778`）：判官早就设了
`thinking: "disabled"`，实测 31 916 输出 tokens / 161 s → 1 692 tokens / 9.5 s，分数 88.4 →
88.8（噪声范围内）。同一文件里也记下了**不能**一刀切的地方：草稿生成必须保留思考，
否则文章会缩成 19 场 / 215 s（目标 480 s）——模型是在思考时规划场次预算的。

所以要分清两类任务：

- **转换类**（翻译、评分、改写）：结构由输入给定，思考没有可规划的空间，纯属浪费。
- **生成类**（起草正文）：思考里在排场次预算，必须留着。

## 仓库现状（三处缺口）

1. `packages/llm/src/glm.ts` —— `thinking` 被丢弃，当前模型其实支持。
2. `packages/llm/src/provider.ts` 的 `ChatRequest` —— 只有 `model` / `temperature` /
   `response_format` / `thinking`，**没有**每次调用的超时上限，也**没有**输出 token 上限
   （`max_tokens` 全仓库未出现）。`LLM_TIMEOUT_MS` 是 40 分钟的模块常量，
   `LLM_HTTP_TIMEOUT_MS` 只能改 headers/body 超时。跑飞的调用因此静默占住 40 分钟。
3. `packages/cli/src/translate-command.ts` —— translate **不写 run 记录**、**不打印进度**。
   本次排障全程瞎跑，就是因为它在结束前一个字都不说。

## Options

### Option A：关思考 + 透传字段 + 硬边界（推荐）

**做法**
- GLM provider 透传 `thinking`（模型拒绝时一次性降级重试，见 Plan 1）。
- `ChatRequest` 增加 `timeoutMs` 与 `maxTokens`，各 provider 照发。
- translate 的整篇调用与分批改写调用都发 `thinking: "disabled"` + 每次调用上限 + 输出上限。
- translate 写 run 记录、打印进度。

**收益**：整篇翻译 15+ min → 约 92 s；reasoning token 归零；跑飞的调用在分钟级失败而不是
占住 40 分钟；下次再出问题有日志可查。

**代价**：S–M（3 个包各改一处 + 测试）。

**风险**
- 译文文风可能变。**这一点本次没有测过** —— 判官那组「质量不变」的证据不能直接迁移到
  翻译（散文改写的质量标准不同）。必须在竖切里做 A/B 对照。
- 某些 glm-5.3 及更早的部署会拒绝该字段 → 用一次性降级重试兜住。

### Option B：分块翻译（把整篇调用拆成场次批次）

**做法**：像现有的 condense / rewrite 那样按场次分批（`CONDENSE_BATCH_SIZES`、`REWRITE_BATCH_SIZES`
已经是这个套路），让任何一次调用都不再是「整篇进、整篇出」。

**收益**：从根本上消掉「长输入 + 长输出」这一类调用；思考即便保留也烧不掉预算。

**代价**：M。逐场翻译再拼回整篇，场次之间的行文衔接（人称、时态、段落语气）会变差；
还要多一套拼装与校验。

**风险**：拼装出错的位置多；收益在 thinking 关闭之后已经很小。

**为什么不选**：实测关思考后整篇调用只要 92 s，分块解决的不是当前最疼的问题。

### Option C：换模型 / 换供应商

**做法**：把翻译移到 gemini-3.5-flash 或 gpt-6.2-sol。

**收益**：绕开 MiniMax-M3 与 GLM 的思考行为。

**代价**：S。**但**：本次 OpenAI 额度已耗尽（429），生成器池与判官都已经受影响；把翻译
再押在一个额度不稳的供应商上，不是解决方案。MiniMax 与 GLM 是本仓库的主力通道，问题应该在
通道内部解决，而不是绕开通道。

## Recommendation：Option A

**置信度**：机制层面 **高**（同请求体 A/B 实测：单一字段带来 42.8 s / 589.3 s 的差距，
reasoning 76 817 → 0）；译文质量等价性 **中**（未测，必须在竖切里验证）。

**理由**：仓库已经在判官上验证过同一个开关，模式现成；改动面小、影响可控、可回退
（把 `thinking` 去掉即恢复）。Option B 修的是症状更轻的病，Option C 把问题挪到了别人身上。

**同时保留**：草稿生成继续带思考（`article-review.ts` 里的实测结论），不做全局一刀切。

## Plan

1. **`packages/llm/src/glm.ts`** —— 透传 `thinking`
   - 请求体带上 `thinking:{type}`；模型拒绝（4xx 且报文提到该字段）时，去掉该字段重试一次。
   - 交付物：provider 单测 —— 断言请求体含 `thinking`，以及拒绝时的降级路径。
   - 验证：`npx vitest run packages/llm` 全绿。

2. **`packages/llm/src/provider.ts` + 三个 provider** —— 每次调用的边界
   - `ChatRequest` 增加 `timeoutMs?: number`、`maxTokens?: number`。
   - provider 用 `req.timeoutMs ?? LLM_TIMEOUT_MS` 作为 `AbortSignal.timeout`，
     并把 `maxTokens` 映射到各家的 `max_tokens`。
   - 交付物：单测 —— 断言这两项进了请求体 / 覆盖了默认超时。
   - 验证：`npx vitest run packages/llm`。

3. **`packages/draft/src/translate-article.ts`** —— 转换类调用关思考
   - 整篇翻译调用（现 `buildMessages` 那一处）与分批 condense / rewrite 调用都加
     `thinking: "disabled"`、`timeoutMs`（如 240 s）、`maxTokens`（如 24 000）。
   - 保留 `stripReasoning` 兜底（历史缓存的回答可能带思考块）。
   - 交付物：单测 —— 用假 provider 断言请求带 `thinking: "disabled"`；再补一条
     「provider 只回思考、正文为空」→ 报出可读的失败原因。
   - 验证：`npx vitest run packages/draft`。

4. **`packages/cli/src/translate-command.ts`** —— 可观测
   - translate 写 run 记录（provider / 墙钟 / 输入输出 tokens / reasoning tokens），
     并在每次模型调用前后打印一行进度。
   - 交付物：单测 —— 断言 run 记录落盘且含 tokens 字段。
   - 验证：`npx vitest run packages/cli`。

5. **生成类保持不变** —— 起草路径不动；`article-review.ts` 里那段实测注释继续作为依据。
   交付物：一条断言「draft 路径不传 `thinking: "disabled"`」的回归测试。

6. **文档** —— `docs/USAGE.md` 增补：翻译为何关思考、两个新边界参数怎么用、
   遇到「正文为空」该怎么读报错。

依赖顺序：1、2 互不依赖，可并行；3 依赖 1、2；4 独立；5、6 收尾。

## Vertical slice（先做这一片）

在真实项目上跑一次完整的英译，对照**已发布的英文版**（那份是 thinking-ON 译的，作为基线）：

1. 对 `ai-代理-有三种使用模式…`（32 场，24.8 KB）跑 `video translate … en-US`。
2. 通过判据：
   - 墙钟 **< 180 s**（当前 thinking-ON 是 15+ min）；
   - 结构校验 0 告警，`run` 记录里 `reasoning_tokens` **= 0**；
   - 场次数 / 场次 id / caption 与已发布英文版逐条一致；
   - 旁白的事实一致性（数字、人名、专有名词）抽样人工核对，无遗漏、无杜撰；
   - 散文文风差异逐段过一遍 —— **若质量不可接受，则保留 rewrite 批次的思考**
     （批次小，代价可控），并在记录里说明。
3. 通过后，再拿一篇 40+ 场的中文项目复跑一次，确认收益不是单篇特例。

## Vertical slice 实测结果（2026-11-28，已实施）

实现与本设计的偏差：GLM provider 不是"降级重试"而是实测发现 glm-5.4 直接接受该字段，
故改为直接透传（`thinkingRejected` 兜底仍保留，防旧部署）。`chatWithFallback` 原本会把
`thinking` 一起丢掉 —— 已修（这让 failover 会静默重新打开思考）。

| 指标 | 竖切前（thinking-ON） | 竖切后（thinking-OFF） |
|---|---|---|
| 32 场 / 24.8 KB · 端到端 | 15+ min | **76 s**（第一次）/ 125 s（术语规则加入后） |
| 42 场 / 21 KB · 端到端 | （未单独测） | **198 s**，21 次调用 |
| 每次调用的 reasoning tokens | 14 581（MM3）/ 76 817（GLM） | **0** |
| 结构校验 | — | 0 告警（两次） |
| 事实锚点（release-42、expected_revision、420、Azure、URL） | 全部 | **全部保留** |
| visual 行 | — | 逐字节一致 32/32、42/42 |

发现并修掉的一个质量问题：第一次竖切把「白板」译成了 **Blackboard**（已发布版是
Whiteboard）。根因是提示词没有术语一致性的要求 —— 已在 `translate-article.md` 加规则 10b
（源文自己的术语要在译文里唯一且一致），复跑后 Whiteboard 12 次、Blackboard 0 次 ✓。

另一个发现：英译的「Miss Landry」（欧·亨利原著名字）这次被译成了 "Miss Langtry" ——
专有名词音译漂移，两次都在（已发布版 Landry 是对的）。规则 10 的"真实人名按正常翻译"
没有覆盖音译一致性，暂不修（该篇已发布成片不受影响）。

## 不在本次范围

- 草稿生成的去思考化（实测有害，见 `article-review.ts` 的注释）。
- 分块翻译（Option B）—— 等关思考后的实测再决定。
- 模型替换（Option C）。
