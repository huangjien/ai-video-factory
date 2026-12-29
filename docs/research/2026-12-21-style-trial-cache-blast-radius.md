# 风格试验的缓存爆炸半径（style-trial blast radius）

日期：2026-12-21 ｜ 项目：战败的神去哪儿了 ｜ scope：visuals

**Claim:** 在正式项目上翻转 `image_style` 做 A/B 对比，只会影响目标场景的图像。

**Verdict:** adapt

**Evidence:** 实测 2026-12-21《战败的神》：`video visuals --reject <n>` 做单场景两候选风格对比（意图成本 2 张图），每次风格翻转实际触发全量重生成 ~28 张场景图（flat-vector 全集被 ink-wash 全集覆盖，经 cloudflare-minimax-h3）。根因：`image_style` 与 provider 参与全部场景图像缓存键（`judgeImageSceneCache`：cached/adopt/regenerate，key 含 visual 文本），翻转即整体失效，`--reject` 只强制场景 n、不阻止其余缓存失效场景回填。

**Decision:** 改造后采纳——风格对比只允许两种做法：① 在项目副本上试验，败者永不触碰正式缓存；② 在任何场景图生成之前完成风格对比，正式项目只按胜出风格生成一次。依据 GOALS.md G4（成本护栏：只重新生成缓存真正失效的场景）；对应 PRINCIPLES.md 反模式"不在正式项目上翻转缓存键参数"。已按此固化到 GOALS.md G4 与 EMPIRICAL-RESEARCH.md 触发场景 5。
