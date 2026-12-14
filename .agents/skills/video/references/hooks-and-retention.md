# Hooks And Retention — 前 3 秒的留存心理

来源：2026-12-14 用户提供的前 3 秒留存心理文章（信息缺口、预期违背、情绪触发、
未完成事件、利益承诺、身份关联；三个注意力层次；留存指标诊断）。本页是它在本
仓库的落点索引：哪些 prompt 文件执行这些规则，留存数据怎么诊断开头失败。

### 核心标准：payoff + 留下一个问题

- 前几秒解决「为什么停下来」，之后的 30 秒解决「为什么还不离开」。
- 开头做两件事：交付 payoff（数字、可检验的断言、可命名的感受、观众认得的
  处境），同时留下一个观众真正想知道答案的问题，且影片在本片内回答它。
- 只刺激不提问的开头（爆炸、惊人的数字、无张力的情绪场面）买到的是一次停顿，
  不是观众；数据上是 3 秒留存尖峰、10 秒已崩。
- 三个注意力层次：感官让人停一下，认知悬念让人想知道，情感投入让人真正关
  心。建立长期观众的片子优先后两者；安静但令人困惑的画面可以胜过一场爆炸。

### 六种机制（hook 的 payoff 可以跑在哪条引擎上）

| 机制 | 一句话 | 适合 |
|---|---|---|
| 信息缺口 | 说出打开缺口的话，只有看完才能补上 | 通用 |
| 预期违背 | 画面与常识冲突，随后解释为什么 | 叙事、短剧 |
| 情绪触发 | 背景还没交代，感受先落地（损失、时限、困境） | 故事 |
| 未完成事件 | 从事件进行中开场，不从事件开始前讲起 | 通用 |
| 利益承诺 | 点名具体收益（方法、区分、数字）和适用人群 | 知识、教程、测评 |
| 身份关联 | 对具体人群说话，筛选观众而非讨好所有人 | 知识 |

诚实约束：抛出的问题必须在本片内兑现；承诺的收益必须有场景能撑住
（不做影片撑不住的「效率提高10倍」）；情绪强度与观众对处境的理解成正比。

### Prompt 落点

| 表面 | 文件 | 内容 |
|---|---|---|
| 知识/留存频道起草 | `packages/prompts/prompts/draft-channel-retention.md` | Rule 1 payoff 即奖励 + 必须留下问题 + 六机制 + 诚实约束 |
| 知识/留存频道评审 | `packages/prompts/prompts/review-channel-retention.md` | findings：`abstract opening`、`stimulation opening`、`bridge scene`、`overclaimed payoff`、`vague/missing loop`、`unresolved arc`、`forced elevation`、`cross-episode dependency` |
| 通用起草 hook 节 | `packages/prompts/prompts/draft-article.md` §9 | hook 标准（留下一个问题）+ 三条 craft 规则 |
| 通用质量闸 | `packages/prompts/prompts/draft-article-review.md` E3 | Reader-need fit：影片是否兑现 hook 设下的契约 |
| Shorts/平台包装 | `packages/prompts/prompts/youtube.md`、`douyin.md` | `shorts_hook` 只搭场景与张力就停；虚构按原著揭晓顺序（AGENTS 规则 17） |

虚构改编注意：开场受原著约束（按原著开场介绍，不得剧透）。六机制用来理解
原著开场为什么留人，以及剪辑时把第一拍落在哪个未解决的时刻上——不是用来
给改编加原著没有的反转。五种短剧套路（身份反转/危险倒计时/关系背叛/不可能
事件/道德困境）各有套路化风险，改编时不套用。

### 留存数据诊断

- 高 3 秒留存 + 10 秒留存骤降 = 开头买到了刺激，没建立故事期待。诊断信号，
  不能单凭它定原因；先看开头是否留下了问题，再看第 2-3 场是否接住。
- 数据面：`video channel-analytics` 拉 `retention_pct`（YouTube Analytics）。
- A/B 验证：同一部片做三个开头（先冲突 / 先反转 / 先人物困境），正片一致，
  对比 3/5/10 秒留存、完播、平均观看时长、下一集点击。
- 改开头的顺序：先按 `stimulation opening` / `abstract opening` findings 重写
  hook（落点见上表），再重出受影响的场景，不要只改包装文案。

### 改动流程

prompt 文件改动后：`pnpm prompts:eval`（build + 离线结构层，比对 envelope
快照）；提示词正文变了会报 `prompt-drift`，用
`node packages/cli/dist/index.js prompts eval --offline --update-snapshots`
重建快照。需要重打质量基线时再 `pnpm prompts:eval:judge`（花 judge token，
`--update-recorded` 回写 fixtures 的 recorded 分数）。
