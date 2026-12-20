# 小说写作功能 —— 设计 v2（2026-12-20）

状态：**设计待评审**（未实现）。

结论先行：**不重建写作管线，也不用再新开项目。**
写作管线已经在 `~/workspace/pi-novel-scribe` 建成（v0.4，15 阶段，357/357 测试），
并且它读的就是 wst 的语料。本仓库（ai-video-factory）只做**视频桥接**。
用户清单里的七项上游能力（大纲/细纲/世界观/政治/人物/剧情/套路）**全部缺上游阶段**，
但**供给（语料）在 wst 里已经齐备**——缺的是把语料接到阶段上的那一层。

本文件记录 v1 → v2 的变更理由、wst 数据库实测清单、覆盖度分析、三仓分工与落地清单。

---

## 0. v1 → v2：结论为什么改

v1 结论是"集成进本 monorepo，建 `video novel` CLI 子命令组"。读完 wst 数据库后作废，两条实测依据：

1. **`pi-novel-scribe` 已经是一个建成的 pi 扩展**（`~/workspace/pi-novel-scribe`）。
   实现 Director / Planner / Writer / Critic / Continuity 五 agent、Canon Change 生命周期
   （编辑器门禁 = 人审章节）、`/novel write`、中英双语、wiki-first 上下文、多章规划。
   它已通过 `~/.pi/agent/settings.json` 的 `packages` 挂载进本会话——
   本会话可用的 `delegate_to_planner` / `delegate_to_writer` / `delegate_to_critic` /
   `delegate_to_continuity` / `canon_propose` / `canon_approve` / `run_director` / `wiki_search`
   就是它注册的。

2. **它读的就是 wst 语料**。`extensions/wiki/db.ts`：

   ```ts
   export const DEFAULT_WIKI_DB_PATH =
     "/Users/huangjien/workspace/wst/novel_harness/data/snapshots/scribe-2026-08-07-authorconsole-restore.db"
   ```

   `wiki_search` 的五张表（`story_lines` / `character_templates` / `scene_templates` /
   `writing_patterns` / `prompts`）与 wst `scribe.db` 完全对应。

v1 若照做 = 在 ai-video-factory 里重建一套五 agent 管线 + Canon 门禁 + LLM 调用循环
+ 一份 wst 语料副本。四处重复，且两边的 prompt 修复从此漂移。

**唯一支持 v1 的理由**：想要"一个仓库全包"。代价见 §3 表第一行。

---

## 1. wst 数据库实测清单

| 路径 | 大小 | 内容 | 判定 |
| --- | --- | --- | --- |
| `wst/novel_harness/.scribe/scribe.db` | 14 MB | 主库：5 张语料表 + FTS 索引 + `novel_index` 7 条 / `chapter_index` 131 章 | **只读语料源** |
| `wst/novel_harness/.scribe/sync.db` | 2.1 MB | Flutter 阅读器同步库：4 个项目 / 121 章正文 | **评测与风格参考**（版权敏感，勿再发布） |
| `wst/novel_harness/data/snapshots/scribe-2026-08-07-authorconsole-restore.db` | 12 MB | 语料快照 | **已是 pi-novel-scribe 默认语料源** |
| `wst/novel_harness/data/archetypes/{en,zh-CN,zh-TW}/` | 8 × 3 文件 | 人物原型 YAML | 可用（见 §1.3） |
| `wst/novel_harness/data/kb/wiki/templates/` | 412 页 | 语料渲染成的 wiki 页 | 可用（见 §1.3） |
| `wst/.scribe/scribe.db` | 0 B | 空文件 | 无用 |
| `wst/novel_harness/.logs/logs.db` | — | 运行日志 | 无关 |
| `wst/frontend/test/fixtures/db/golden.db` | — | 前端测试夹具 | 无关 |

### 1.1 语料表（`scribe.db`）

| 表 | 行数 | 语言 | 内容 | 覆盖用户哪一项 |
| --- | --- | --- | --- | --- |
| `character_templates` | 49 | en 48 / zh 1 | 历史人物模板：韩信、曹操、唐僧、林黛玉、袭人、诸葛亮、鲁智深、基督山伯爵、福尔摩斯… 每条含人物原型、核心驱动力、心理张力、语言模式、成长弧 | **人物构建（历史人物模板）** |
| `writing_patterns` | 338 | zh | 套路库。`usage_rules` JSON 带 `tags` / `genre` / `suitable_scenes` 三维标注 | **套路选择** |
| `story_lines` | 13 | en 6 / zh 7 | 叙事结构模板：三幕式、英雄之旅 12 阶段、Save the Cat 15 拍、起承转合、丹·哈蒙 8 步、费希特曲线、内在觉醒型 | **大纲结构 + 剧情选择** |
| `scene_templates` | 30 | en 12 / zh 18 | 场景模板。物理向：南极、冥王星、侏罗纪丛林、三叠纪地球、寒武纪地球、马里亚纳海沟底、珠峰顶。政治向：王安石变法、庆历新政、汉武帝巫蛊之乱、开元盛世、玄武门之变、鸿门宴、辽沈/淮海战役、2010 与 1990 年代改革开放 | **世界观构建（物理）+ 政治形式（历史模板）** |
| `prompts` | 26 | en 13 / zh 13 | Snowflake 方法提示词（`snowflake.refine` / `.refine_paragraph` / `snowflake_page` / `snowflake_paragraph` / `.expanded_synopsis`）+ `character.convert` + `scene.convert` + `pattern.improve` + `story_line.improve` + QA | **大纲 / 细纲生成的提示词来源** |

`prompts` 表每行的结构都是 **身份 → 硬约束 → 目标 → 流程 → 输出 schema → 示例**，
且输出是可解析 JSON（`status` / `critique` / `question` / `suggestions[]` / `refined_summary`），
与人审拍板流程天然吻合。Snowflake 的 `suggestions` 三选项 = 天然的"AI 提 3 案、人删到剩 1 案"。

### 1.2 快照 vs 活库：无语料漂移

对 5 张语料表做内容 SHA256 比对，快照与活库**逐字节相同**：

```
character_templates  snapshot=69defbd176c0  live=69defbd176c0  SAME
scene_templates      snapshot=cd87c9aeceb5  live=cd87c9aeceb5  SAME
writing_patterns     snapshot=866958cb63c6  live=866958cb63c6  SAME
story_lines          snapshot=9a69e9ae8ce4  live=9a69e9ae8ce4  SAME
prompts              snapshot=cf86b4b8fda3  live=cf86b4b8fda3  SAME
```

活库比快照多 3 本示例小说 + 4 章（`novel_index` 7 vs 4，`chapter_index` 131 vs 127）。
**结论**：继续用快照当只读语料源是安全的。不必切活库，更不必把语料复制进任何仓库。

### 1.3 语料外的文件资产

- **`data/archetypes/{en,zh-CN,zh-TW}/`** —— 8 个原型 × 3 语言：
  `hero` / `guardian` / `innocent` / `mentor` / `rebel` / `shadow` / `shapeshifter` / `trickster`。
  每份 YAML 含 `core_traits` / `behavioral_patterns` / `emotional_responses` /
  `psychological_tensions` / `language_patterns` / `behavioral_logic`。
  已经是**成长型**结构（`hero` 的 core_traits 明写 "Growth-oriented — learns from failure and adapts"）。
  注意：zh-CN / zh-TW 两份的 `core_traits` 仍是英文原文，只有 `description` 等少数字段本地化——
  接入时需人工翻译，否则中文 prompt 会混入英文特质。
- **`data/kb/wiki/templates/`** —— 语料渲染成的 wiki 页：
  `character_blueprint` 47 / `narrative_trope` 335 / `plot_structure` 2 / `scene_blueprint` 28。
  是 DB 表的可读视图，**不是新增语料**，接入价值低于直接读表。

### 1.4 语料的已知空白

- **无 `world_building` 语料**。`core/kb/knowledge_harvester.py` 的 `_VALID_KINDS` 里有
  `world_building`，但库里 0 行（kb 目录只有 4 类）。
  → 世界观只能从 `scene_templates` 的物理环境条目里"借"，或新造。
- **无政体/权力结构语料**。政治形态散在 `scene_templates` 的政争场景里
  （王安石变法、庆历新政、汉武帝巫蛊之乱…），不是独立的"政体模板"条目。
- **`scene_templates` 的 `scene_synopses` 大量为空**（如「玄武门之变」为空），
  实际内容集中在 `scene_summaries`。接入时按 `summaries` 取，别只读 `synopses`。

---

## 2. 覆盖度分析：用户清单 × 现状

| 用户清单 | pi-novel-scribe 现状 | wst 语料供给 | 缺口 |
| --- | --- | --- | --- |
| 制作大纲 | ✗ 只有逐章 plan | `story_lines` 13 + snowflake 提示词 | **需新增 `/novel outline`** |
| 细纲 | ✗ 只有章级 plan | `story_lines` 拍表 + `scene_templates` 30 | **需新增 `/novel beats`** |
| 世界观构建（物理） | △ 只有手写的 `state/world-truth.yaml` | `scene_templates` 物理环境 ~9 条 | **需新增 `/novel bible --world`** |
| 政治形式（历史模板） | ✗ | `scene_templates` 政治 ~8 条 | **需新增 `/novel bible --politics`** |
| 人物构建（历史人物模板，人物会成长） | △ `characters/*/profile.yaml` 手写 | `character_templates` 49 + archetypes 24 | **需新增 `/novel bible --characters`** |
| 剧情选择 | △ `story/story-lines.yaml` 手写 | `story_lines` 13 | **需新增 `/novel choices --plot`** |
| 套路选择 | △ 只在 Critic 当 `pattern_ref` 引用 | `writing_patterns` 338 | **需新增 `/novel choices --tropes`** |
| AI 审章节 | ✓ Critic（带 `pattern_ref`） | `writing_patterns` | 无缺口 |
| 人审章节 | ✓ 编辑器门禁（`canon_approve` 保存=批准 / 不保存=回滚） | — | 无缺口 |
| 出插画 / 视频 | ✗ | — | **本仓库的活**（见 §5.2） |

**读法**：七项上游全部缺阶段，但全部有料；两项下游（AI 审 / 人 审）已建成；
视频那一端在本仓库也已建成（`video story` / `video character` / `video make`）。
所以这次要补的是**上游五个阶段 + 一条桥**，不是一整套小说系统。

---

## 3. 为什么不在 ai-video-factory 重建

| 维度 | 在本仓库重建（v1） | 扩 pi-novel-scribe（v2） |
| --- | --- | --- |
| 五 agent + Canon 门禁 | 新写约 3000 行 | **已有**，357 测试 |
| LLM 调用循环 | 复制一份 `@video/llm`（v0.1.0 未发布 npm，新项目无法干净依赖） | 已有（pi `ctx.model.complete()`） |
| 语料接入 | 复制 wst 语料进本仓库 | **已在用同一份** |
| 迭代节奏 | 两边 prompt 修复各改各的 | 一处 |
| 运行时 | Node CLI（`pnpm` / tsx） | pi 扩展（同一 pi 会话内可用） |
| 插画 / 视频出口 | 需自己搭 | **本仓库已有** |

结论：**小说写作归 pi-novel-scribe，插画/视频归本仓库**，中间以 novel repo 的章节文件为契约。
不新开项目——因为需要的东西已经在了。

---

## 4. 三仓架构

```mermaid
flowchart LR
    W["wst 只读语料<br/>scribe.db · 338 套路 / 49 人物 / 13 结构 / 30 场景 / 26 提示词"]
    N["pi-novel-scribe<br/>/novel bible · outline · beats · choices<br/>/novel write（plan→write→critic→continuity）<br/>Canon 门禁 = 人审"]
    V["ai-video-factory<br/>video novel-story（桥）<br/>video story → video make<br/>assets/characters/ 角色圣经"]

    W -- "wiki_search（已接）" --> N
    N -- "novel repo 章节文件<br/>status: approved" --> V
```

契约：**novel repo 的章节文件**。`pi-novel-scribe` 的 ADR-0001 已定"novel repo = 独立 git 仓库，
路径由 `.pi/settings.json` 声明"，本仓库只读文件、不写文件。

---

## 5. 落地清单

### 5.1 pi-novel-scribe（主体）

> **已落到对方仓库的设计文档**：`pi-novel-scribe/docs/plans/2026-12-20-upstream-authoring-stages-design.md`
> （含本节每一条的落地形状、跨仓契约 §8、以及从本项目吸收的六条工程约定）。本节只做索引。

| # | 事项 | 依据 | 规模 |
| --- | --- | --- | --- |
| 1 | `lookup_wst_prompt(prompt_key, language)` 工具 | ADR-0013 §6 已登记为 v0.5 候选（`prompts` 表摄取） | S |
| 2 | `/novel bible` —— 世界观 / 政治 / 人物三步，各引语料条目 | `scene_templates` / `character_templates` / archetypes | M |
| 3 | `/novel outline` —— 选 `story_lines` 结构 + snowflake 展开段落级 | `story_lines` 13 + `snowflake_page` | S |
| 4 | `/novel beats` —— 每章节拍表 | `story_lines` 拍表 + `scene_templates` | M |
| 5 | `/novel choices` —— 套路（338）+ 剧情（13）各出 2–3 案，人拍板 | `writing_patterns` / `story_lines` + snowflake 的 `suggestions` 三选项 | M |

一致性机制沿用已有设计：**任何单次调用的上下文都有界**——
bible 摘要 + 卷大纲 + 本章细纲 + 滚动 recap + 上一章结尾。
全书正文不进上下文。漂移由 Critic（`pattern_ref` 打 `writing_patterns`）+ 人审双关兜底。

新增的人审点建议全部走**同一个门禁机制**（`.yaml.draft` → `$EDITOR` → 保存=批准），
不另造一套审批流。

### 5.2 ai-video-factory（桥接，本仓库唯一的新代码）

新增一个命令：

```text
video novel-story <novel-repo> --chapters 1-3 [--project <film>]
```

- **输入**：novel repo 里 `status: approved` 的章节（`chapters/NNNN.md`）。
- **输出**：`projects/<film>/article.md` —— frontmatter + `## Scenes` YAML block，
  字段契约照 `examples/jiuyou/article.md`（`project` / `language` / `duration_target_sec` /
  `voice` / `image_style` / `require_visual_approval` / `story.roles` + `scenes[]`）。
  章节正文 → `scenes[].narration`；章节小节标题 → `scenes[].caption`；
  人物 → `story.roles.<key>.look`。
- **之后**：走现有 `video story <project> --plan`（MiniMax 出场景形象与说话角色）
  → `--apply` → `video make`。
- **人物复用**：novel 人物卡 → `assets/characters/<slug>/`（`video character sheet`），
  跨作品复用形象，与 `video story` 的 `story.roles` 对齐。

范围纪律：**不改** `@video/workflow` 电影 10 态机、**不碰** VDSL、
**不进** `backlog.yaml` ideas（ideas 会被选题评审面板当视频选题排名）。

---

## 6. Vertical slice（最先做的那一刀）

**在 pi-novel-scribe 侧**（证明上游阶段真的接上语料）：

`/novel bible --characters` → 选 1 个 `character_templates` 条目（如「韩信」）+
1 个 archetype（`rebel`）→ 产出一张人物卡（含成长弧线）→ 人工编辑保存。
验证：人物卡里的原型与弧线能追溯到具体语料 id。

**在本仓库侧**（证明桥接真的通）：

拿 demo novel `examples/novel-scribe-demo/`（5 章，已 approved）→
`video novel-story` → 产出 `article.md` → `video story --plan`（mock provider）→
断言 `article.md` 场景数与章节小节数一致、`narration` 非空、角色 key 与 `story.roles` 对齐。

两刀都做完，再进真实 provider 冒烟。

---

## 7. 风险

| 风险 | 缓解 |
| --- | --- |
| 语料是快照，可能与 wst 活库漂移 | 已实测逐字节相同；接入时加一条"快照 SHA256 与活库比对"的检查脚本，漂移即报警 |
| `archetypes` 的 zh-CN/zh-TW 仍是英文特质 | 接入时人工翻译那 2 份 × 8 条；或先用 `character_templates`（49 条中文内容）起步 |
| 世界观 / 政体语料不足 | `scene_templates` 只能借场景，不能直接当政体模板；政体条目需要新造（数据，不是代码） |
| 两个仓库的运行时不同（pi 扩展 vs Node CLI） | 契约只用文件（章节文件 → article.md），不跨进程调用 |
| 版权：sync.db 里有真实小说《随遇而安》114 章 | 只作评测/风格参考，不进仓库、不再发布、不进 prompt 语料 |
| 长篇一致性漂移 | bible+beats+recap 有界上下文；Critic + 人审双关 |
