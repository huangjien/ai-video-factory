# 设计：AI 模型价格表（A+C 合并版，单文件，网站同页展示）

日期：2026-12-06 · 状态：v3（v2 A+C 合并基础上加入**套餐维度**：窗口感知决策） · 影响面：provider 链序、auto-producer 闸门、选题费用估算、website 新页面

## 需求（用户原话拆解）

1. 一个 AI models 价格表——**人工核实为准**（方案 A 的纪律）。
2. 同时要 C 的自动化部分：成本**账本**（真实花费回流）、**价格参与决策**（花费闸门、tier+价格参与链序）。
3. **存入一个文件**：价格 + 账本同文件，不拆两处。
4. **另一个项目（website）会在网站上展示**，且 `config/llm.yaml` 内容同页展示。
5. **套餐现实（v3 新增，决策第一输入）**：MiniMax coding plan＝5 小时滚动额度、**周额度无限**；GLM coding plus＝5 小时滚动、**周额度有限**；Cloudflare Workers AI＝10k neurons/天免费。含义：**窗口内 minimax 的 chat/TTS/image 边际成本≈0**，比任何单价都先影响决策；GLM 周额度有限 → 留给调研/评审等小消耗；Cloudflare 免费日额度适合预览与溢出。

## 单文件：`config/model-prices.yaml`

一个文件三个段，git 管控，zod schema 校验。

```yaml
schema: model-prices/1
updated: "2026-12-06"

# ── 0. 套餐（v3：窗口与限额，决策第一输入）──
plans:
  - provider: minimax
    plan: coding-plan
    window: 5h rolling
    weekly: unlimited        # 周维度无限 → 批量生产首选
    covers: [chat, tts, image]
    quota_source: "Token Plan API general bucket（fetchMiniMaxQuota 已实现）"

# ── 1. 价格表（方案 A：人工核实为准，机器只出 diff 报告，永不自动落表）──
prices:
  - provider: openai
    model: gpt-image-2.6-flare
    capability: image            # image | chat | tts | video
    quality: low
    unit: per-image              # per-image | per-1k-tokens | per-minute | per-video
    price: 0.0203
    currency: usd
    tier: 1                      # 人工定的档位：1=首选 2=备选 3=兜底（C 的排序依据）
    plan: minimax                # 走哪家套餐：窗口内边际成本≈0
    source: measured             # measured > official > third-party
    source_url: "https://platform.openai.com/docs/pricing"
    verified: "2026-11-16"
    note: "622 output tokens @ low，实测 8.1s"

# ── 2. 账本（方案 C：真实花费回流，make 结束时自动聚合追加）──
ledger:
  month: "2026-12"               # 滚动当月；跨月归档到 runs/ 后清零
  by_model:
    - key: "openai/gpt-image-2.6-flare/image/low"
      runs: 3
      units: 47                  # 张 / 千 token / 分钟
      spent: 0.95                # currency 同 prices 条目
      last_run: "2026-12-06T11:25Z"
  recent_runs:                   # 封顶 20 条，防文件膨胀
    - { run: "make-2026-12-06T09-31", spent: 0.42, at: "2026-12-06T11:25Z" }

# ── 3. 预算闸门 ──
budget:
  monthly_usd: 60
  warn_at: 0.8                   # 80% 时 make/auto 打 warning
```

## 窗口感知决策规则（v3）

1. **窗口内（5h 滚动未耗尽）**：chat/TTS/image 一律 minimax 优先——边际成本≈0，周维度无限，用量不心疼。
2. **窗口耗尽（2056）**：链内自动落到付费 provider（图片 flare/gemini，TTS edge 免费），窗口滚动后回到 minimax；不要为省窗口而降质量。
3. **GLM（周额度有限）**：只承担 research/review 等小消耗角色；批量 chat 生成压给 minimax。
4. **Cloudflare 日额度**：≈29 张 flux 免费图/天 → 预览、草稿、minimax 干涸时的溢出；别把它当主力。
5. **OpenAI 按量**：保真/速度赢家，窗口内让位给 minimax，保真要求或窗口干涸时上。
6. 闸门读数：minimax 窗口余量已有 API（fetchMiniMaxQuota）；GLM 周额度无 API → 用本表账本自记账；Cloudflare neurons 用账本估算。

## 两条纪律（A 与 C 的边界）

- **价格条目只由人写**。`video prices check` 拉聚合源（OpenRouter pricing、LiteLLM JSON）生成 diff **报告**，永不自动落表；MiniMax/自建网关条目完全手工。季度人工核 routines：跑 `check`、过 diff、改表、刷 `updated`/`verified`。
- **账本只由机器写**。make 结束时按表价 × 实际用量（LLM usage、图片张数/输出 token、TTS durationMs）聚合并追加，人不去改它。

## 消费路径（C 的决策接入）

1. **费用预估**：backlog 选题的 `费用` 字段改为计算值（scenes × 单价 + 时长 × TTS + LLM 估算），标注 verified 日期。
2. **花费闸门**：auto-producer 现有 Token Plan 余量门旁加月度花费门——`本月已花 + 本次预估 > budget.monthly_usd` → 拒绝并提示。账本超 `warn_at` → make/auto 打 warning。
3. **链序参与**：图片/LLM 链内按 `(tier 升序, price 升序)` 排序，**tier 人工定**——把 C 的自动排序建立在人工判断上，而不是稀疏遥测上。同 tier 内价低者先行；capability/provider 能力约束仍先行（参考图支持等）。
4. 失效策略不变：`verified` >30 天 warning，>90 天依赖价格的闸门拒绝工作（宁可没有价格，不要过期价格）。

## 网站同页展示

- website 项目（`workspace/website`）的 data API（`data.huangjien.com/api/v1/`）已有 `project`/`asset` 两种 kind（`services/data-api/sync.mjs`）。新增第三种 **`config`**：本仓库 `pnpm data:sync models`（或 `video prices publish`）把两个 YAML **转成 JSON** 后 PUT：
  - `config/model-prices.json`（价格 + 账本 + 预算）
  - `config/llm.json`（`config/llm.yaml` 原样转 JSON：roles + models）
- 网站新页一个：上半页 llm.yaml（角色 → 主/备模型表），下半页价格表（按 capability 分组，`verified` 与 tier 标注）+ 当月账本与预算余量。JSON 在同步时转换，前端不引 YAML 解析器。
- website 侧需要：policy 允许 `config/` 前缀、新页面路由。属于 website 仓库的改动，本文档只定契约：**两个稳定 JSON 文件、一个 API 前缀**。

## 更新机制（A 的「时不时」如何不退化）

| 触发 | 动作 | 谁 |
|---|---|---|
| launchd 月任务（沿用 backlog schedule 的 plist 模式） | 跑 `video prices check`，diff 写 runs/，可选通知 | 机器 |
| 人工过目 diff | 改表、刷 `updated`/`verified` | 人 |
| make/auto 结束 | 账本自动聚合追加 | 机器 |
| 任何消费路径 | `verified` 超期 warning / 拒绝 | 机器 |

## 实施计划

1. schema + 加载器 `packages/llm/src/prices.ts`（含 ledger 聚合与超期分级）。验证：单测（缺 verified 拒载、超期分级、ledger 追加封顶）。
2. `video prices list`（本地表 + 新鲜度标注）。验证：对 llm.yaml 真实模型名全命中，缺价显式 unknown。
3. `video prices check`（聚合源 → diff 报告，不动表）。验证：录制 fixture 离线单测。
4. make 结束时账本聚合（读表价 × 遥测，写回单文件）。验证：golden 对比（固定用量 → 精确 ledger 增量）。
5. `video prices publish`：YAML→JSON → data API `config/` 前缀。验证：本地 stub API 单测 + 一次真实推送抽查。
6. 消费接入：费用预估 → 花费闸门 → tier+价格链序（逐个独立可回退）。
7. website 页面（website 仓库，按上面契约）。

并行：1-2 与 3 无依赖；4 依赖 1；5 依赖 1；6 依赖 1；7 依赖 5。

## 垂直切片（最先做）

`config/model-prices.yaml` 填当前真实在用的组合（gpt-image-2.6-flare low、minimax image-01、MiniMax TTS、edge=0、glm-5.4 chat）+ schema + `video prices list` + `video prices publish` 推到 data API。端到端证明：一个文件、website 能取到 JSON、`verified` 超期有标注。账本与闸门随后接入。
