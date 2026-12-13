# 图像生成返工与消耗：修复计划（2026-12-13）

把《公主与美洲狮》图像生成复盘（本文 §2）定位出的五个根因，落成七个可执行工作项。**本文是计划，未开工**；每项含改什么、验收标准、规模与依赖。裁决点显式标注（§3.1、§3.4）。

> 背景数据：66 镜共 111 次场景图调用（1.79×），45 张返工（41% 调用浪费，52% 的镜返工过）。直连 minimax 端点承担首轮全部出图与失败重试；返工 46 张全部由 cloudflare-minimax-h3 一次过（套餐内≈0）。逐项证据见项目 `production/log.md` 与会话 served-by 日志；TTS/chat 消耗与视频生成不在本计划范围。

## 1. 成功标准（总验收）

下一部版画族画风（woodcut/ink-wash/paper-cut 等调色板锁定类）影片：

1. 首帧一次通过率 ≥85%（本轮 48%：34/66 镜零返工）；
2. 每镜供应商可从磁盘对账（cache.json 可查），无需控制台日志；
3. `visuals`/`make` 结束时自动落账本轮图像估算成本进生产日志。

## 2. 证据摘要（压缩版）

| 返工类别 | 张数 | 根因编号 |
|---|---|---|
| 画风漂移（image-01 收到 woodcut 后缀仍出写实） | ~21 | R1 |
| 身份漂移（金发/红狮/脸部色块/双女） | ~15 | R3（+R1 放大） |
| 语义状态错误（死狮画活、冒出真狗、缺口不可辨） | ~8 | R2 |
| 限流/网络 429 | ~1–2 | —（R1 的直连偏好放大） |

关键事实：① `config/llm.yaml` 的 `scene_image` 只按「参考图数量」分流（`reference_fallback`），没有画风维度，`default: minimax` 使单参考镜全部进 image-01；② H3 edit 端点会复刻参考图姿势——死亡镜挂活狮参考时文字否定词失效，摘参考才修复；③ woodcut 是仓库首次整片使用（角色圣经 woodcut 参考 6 张全来自本项目 + 1 张旧候选），无历史校准；④ `servedBy` 只打控制台，cache.json 仅含 hash+时间戳，事后无法按供应商对账。

## 3. 工作项

### IR-01 · scene_image 路由按画风分流（配置 + 小段代码）⚠️ 需裁决

**改什么**
- `config/llm.yaml`：`scene_image` 增加 `style_overrides`（名暂定）：

```yaml
scene_image:
  default: minimax            # 写实类维持现状
  fallback:                   # 不动
    minimax: [cloudflare-minimax-h3]
    minimax-h3: [cloudflare-minimax-h3]
    cloudflare-minimax-h3: [minimax-h3]
  reference_fallback:         # 不动（可用性优先）
    minimax: [minimax-h3, cloudflare-minimax-h3]
    minimax-h3: [cloudflare-minimax-h3]
    cloudflare-minimax-h3: [minimax-h3]
  # 新增：版画族画风整条链改从 H3 家族起步（服从度实证：返工 46 张全部一次过）
  style_defaults:
    woodcut: minimax-h3
    ink-wash: minimax-h3
    paper-cut: minimax-h3
    gongbi: minimax-h3        # 是否纳入由裁决②定
```

- `packages/llm/src/config.ts`：`sceneImageRouting()` 增加按 `image_style` 查 `style_defaults` 的分支；`video make --image-provider` 显式传参仍最高优先。
- 文档：`config/llm.yaml` 内注释补一句「image-01 对调色板锁定类画风服从差（2026-12-13 实测 21/33 漂移）」。

**验收**：`video make <woodcut 测试项目> --dry-run` 日志显示单参考镜首跳 minimax-h3；写实类项目不受影响（`image_style` 缺省仍走 minimax）。
**规模**：配置 ~10 行 + 代码 ~15 行 + 单测 1 个。
**裁决点**
- ① ink-wash/paper-cut/gongbi 是否一并纳入（本轮只实证了 woodcut；其余按同类「调色板锁定」推定）。
- ② gongbi 工笔多项目使用过 image-01 且无漂移记录——倾向不纳入，待有反例再改。

### IR-02 · 小样门（流程文档）

**改什么**：`.agents/skills/video/workflows/manual-draft-approvals.md` 在「第二次审批 · 分镜首帧」开头增补一步：

> 放量前先出小样：从 `production/shots.json` 选 ≤6 张代表镜（每个说话角色各 1 + 状态特殊角色 1 + 空景 1），单独 `video visuals` 后肉眼审风格与身份；通过后才对全片放量。小样镜即最终帧，不重复计费（走缓存）。

- `SKILL.md` 对应决策规则加一行指针（不复制正文，Rule 19）。

**验收**：下一次手动起草流程在放量前出现小样审批点；文档评审通过（`bin/test-hub` 的文档检查不涉及，人工过目）。
**规模**：两处文档 ~15 行。依赖：无。

### IR-03 · 状态冲突场景不挂参考（流程文档 + 一行代码护栏）

**改什么**
- 文档（同 IR-02 文件，定妆章节后）：「角色在某镜处于与参考图相反的状态（死亡、被束缚、严重受伤、变形）时，该镜 `characters:` 不列此角色，由 visual 文字主导；揭晓纪律（如缺耳）同样优先于参考。」
- 代码护栏（可选，二档）：`packages/make/src/scene-cast.ts` 的 `resolveSceneCast` 不动；护栏做在文档层即可，代码校验需要语义标注（场景加 `state:` 字段），成本大于收益，**不做**。

**验收**：下一次改编含死亡/重伤角色的影片时，相关镜 characters 不含该角色（人工核对送审页）。
**规模**：文档 ~8 行。依赖：无。

### IR-04 · 锚点措辞规范（流程文档 + 模板）

**改什么**：`.agents/skills/video/references/rendering-and-visuals.md`（或 character 章节所在 reference，写计划时定稿落点）增补「锚点措辞三条」：
1. 肤色/毛色形容词必须带对冲（「小麦色、均匀、无色块」而非「橄榄色」；「深棕（不是金色）」）；
2. 动物毛色必须避开该画风调色板主色（woodcut 的 block red 会染浅褐动物，写「土黄、非红、无条纹无斑纹」）；
3. 有多语言歧义风险的词（橄榄色、黄褐）直接删换，不留「美术设定再判断」空间。

**验收**：新写角色档案抽查 3 份，颜色锚点全部带对冲。
**规模**：文档 ~10 行。依赖：无。本项目 3 份档案已按此改完（puma_josefa/givens/lion），即首个样例。

### IR-05 · servedBy 落盘（代码）

**改什么**
- `packages/make/src/index.ts` 的 `generateSceneVisuals`（现 ~L1716–1747，`servedBy` 只拼进控制台文案）：把每镜 `{scene, provider: servedBy, fallback: servedBy !== requested}` 追加进数组；
- 写两处：① `assets/images/scene_N.cache.json` 增加 `provider` 字段（复用现有写入点）；② visuals 收尾把数组整份写进 `runs/visuals-<ts>.yaml`（复用 `writeRun()`，schema `RunRecord` 增加可选 `images[]`）。
- 单测：`run-make.test.ts` 加一例断言 cache.json 含 provider。

**验收**：任一项目跑 `video visuals` 后，`scene_1.cache.json` 含 `"provider"`；`runs/` 出现带 images 数组的 visuals 记录。
**规模**：~40 行 + 单测。依赖：无。

### IR-06 · 成本自动落账（代码，依赖 IR-05）

**改什么**
- 复用 `config/model-prices.yaml`（`video prices` 已有单价与「待核实」标注）：visuals/make 收尾按 IR-05 的 images 数组 × 单价估算本轮图像成本，打印 + 追加一行进 `projects/<slug>/production/log.md`（存在才追加，不存在跳过）；
- 单价「待核实」的条目按表内注释倍率估算并在日志行标注「≈」。

**验收**：跑一次 visuals，生产日志新增成本行，含调用数、分供应商张数与估算值。
**规模**：~50 行。依赖：IR-05。

### IR-07 · 经验录入 skill wiki（跨仓库）

**改什么**：`~/.agents/wiki/` 记 3 条 pattern（按 skill-wiki 流程建页并编译）：
1. PAT-image-rework-style-drift：风格漂移首选换 provider，其次才是改提示词；扩写链路不可靠传递否定词；
2. PAT-h3-reference-pose-bleed：H3 edit 复刻参考姿态，状态不符镜必须摘参考；
3. PAT-literal-color-anchors：肤色/毛色形容词要「非X」对冲，避开画风调色板主色。
每条带本项目实证引用（production/log.md 对应段落）。

**验收**：wiki 页存在且被 compile 轮次处理；不阻塞本仓库。
**规模**：3 页。依赖：无。

## 4. 顺序与工作量

| 顺序 | 项 | 规模 | 依赖 |
|---|---|---|---|
| 1 | IR-02 小样门 | 15 行文档 | 无 |
| 2 | IR-03 状态冲突 | 8 行文档 | 无 |
| 3 | IR-04 措辞规范 | 10 行文档 | 无 |
| 4 | IR-01 路由分流（待裁决） | 25 行 + 单测 | 裁决①② |
| 5 | IR-05 servedBy 落盘 | 40 行 + 单测 | 无 |
| 6 | IR-06 成本落账 | 50 行 | IR-05 |
| 7 | IR-07 wiki 三页 | 3 页 | 无 |

文档三项一次会话可完成；代码两项一次会话可完成；IR-01 在裁决后随 IR-05/06 同轮交付。

## 5. 明确不做

- 不动 TTS/chat/视频生成的路由与计费（另有价格表「待核实」清单，独立事项）；
- 不给 scene-cast 增加语义状态字段（IR-03 已论证成本大于收益）；
- 不回溯改本项目已发布成片（sfx 占位重跑属另一个决定，见 production/log.md 待办）。

## 6. 裁决记录

（空——待用户对 §3.1 裁决①② 及整体排期批示后回填。）
