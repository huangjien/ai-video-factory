# 各 provider 余量（credits）进项目 —— 设计（2026-12-19）

状态：**已实现**（2026-12-19）。经用户批准的范围：显示点 **1+2+3+4**；provider **只做 HTTP 三个**（deepseek / minimax / glm）；命令名 `video credits`；顺手改了 `config/model-prices.yaml` 里 glm 的 `quota_source`。

实现落点：
- `packages/llm/src/credits.ts` — `collectCredits` / `fetchMiniMaxQuota`（从 backlog-auto 迁来，加了 reset 小时）/ `formatCreditLine`
- `packages/llm/src/secrets-env.ts` — `readSecretsEnv` 从 cli 的 backlog-schedule 迁来共用
- `packages/cli/src/credits-command.ts` — `video credits [--json] [--provider <name>]`
- `packages/cli/src/credits-display.ts` — 显示点 #2（`video draft` 后 `credits:` 行）、#4（配额报错追加余量，每 run 一次；`VIDEO_CREDITS=off` 关）
- `packages/cli/src/backlog-auto.ts` — 显示点 #3：`quota: 5h x% (reset 1.0h), week y% (bar 80%)`
- 配额报错接入：`index.ts` 顶层 catch、`make-command.ts` failed steps、`translate-command.ts` catch

来源：`~/bin/credits`（Python，16.8 KB，2026-12-19 读）。

## 0. 需求

- 把 `~/bin/credits` 的能力做进本项目（TypeScript，`video` CLI 自己实现），**不 shell 出去调那个脚本**。
- **在需要的时候显示**（命令按需 + 决策点自动显示）。

## 1. `~/bin/credits` 做了什么

每个已配置的 AI provider 打一行：剩余额度 / 套餐窗口。

| provider | 数据源 | 认证 | 输出示例 |
| --- | --- | --- | --- |
| deepseek | `GET https://api.deepseek.com/user/balance` | `DEEPSEEK_API_KEY`（Bearer） | `USD 0.00 + CNY 35.98` |
| glm/bigmodel | `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit` | `GLM_API_KEY`（Bearer） | `5h 100% left \| week 0% left, reset 5.2h \| MCP month 98% left, reset 148.1h` |
| minimax | 控制台 web API `coding_plan/remains`，cookie 文件 `~/.config/ai-balance/minimax.cookies` | 控制台会话 cookie + `X-Group-Id` | `general: 0% 5h-left, reset 1.0h \| 100% week-left \| video: 100% 5h-left, reset 10.0h \| 100% week-left` |
| openai | 浏览器渲染的 billing 页 + limits 页，经 Chrome CDP 读 `document.body.innerText` | Chrome profile `~/.config/ai-balance/chrome-profile`（已登录） | `US$24.95 left \| US$55.42 spent this month` |
| gemini | 浏览器渲染的 AI Studio billing 页 + `payments.google.com` iframe | 同一个 Chrome profile | `€19.81 left \| €9.98 spent this month` |

脚本另有 `--refresh-minimax` / `--refresh-openai`：开 Chrome 窗口让用户手动登录。脚本用 15 s 超时、多线程并发、每个 provider 独立报错。

## 2. 本项目里长什么样

### 2.1 模块：`packages/llm/src/credits.ts`（新）

```ts
export type CreditProvider = "deepseek" | "openai" | "minimax" | "glm" | "gemini";

export interface ProviderCredit {
  provider: CreditProvider;
  ok: boolean;
  text: string;      // "US$24.95 left | US$55.42 spent this month"
  error?: string;    // ok=false 时的原因（"no key (X unset)" / "HTTP 500" / "timeout" ...）
}

export interface CollectCreditsOptions {
  providers?: readonly CreditProvider[];  // 默认全部
  fetchImpl?: typeof fetch;               // 测试缝
  timeoutMs?: number;                     // 默认 15 000
}
export async function collectCredits(opts?: CollectCreditsOptions): Promise<ProviderCredit[]>;
```

- **HTTP 的三个**（deepseek / glm / minimax）直接 `fetch` + JSON 解析，纯函数解析、可单测。
- **minimax 不再用控制台 cookie**：项目已有 API-key 版 `fetchMiniMaxQuota`
  （`https://api.minimax.io/v1/token_plan/remains`，Bearer `MINIMAX_API_KEY`），返回同样的
  `model_remains`（general + video、5h/weekly 余量、`end_time` 可算 reset 小时）。
  按此扩展出 general + video 两桶 + reset 时间即可；`backlog-auto.ts` 里的「quota」列
  与 credits 从此同源（`fetchMiniMaxQuota` 迁到 `credits.ts`，backlog-auto 改 import）。
- **浏览器两个**（openai / gemini）：`packages/llm/src/credits-browser.ts` —— 一个最小 CDP 客户端：
  - `spawn(Chrome, ["--remote-debugging-port=0", "--user-data-dir=<profile>", ...urls])`
  - 等 profile 目录的 `DevToolsActivePort` 更新 → 读端口 → `GET /json/list` → 按 URL 找 tab
  - `WebSocket` 连 `webSocketDebuggerUrl`，`Runtime.evaluate` 读 `document.body.innerText`
  - gemini 需 `Runtime.enable`，监听 `Runtime.executionContextCreated` 找 `payments.google.com` iframe 的 context 再 evaluate
  - 结束 `terminate()`（只杀自己起的那个进程）
  - 依赖：`node:child_process` + Node 22 自带的 `WebSocket`（当前机器 26 已验证可用），**不加新依赖**
  - 复用**同一个** Chrome profile `~/.config/ai-balance/chrome-profile`（登录态不用重来）；`CREDITS_CHROME` 可覆盖 Chrome 路径
- 密钥解析：先 `process.env`，回落 `~/.config/secrets/ai.env`（复用现有 `readSecretsEnv`）。
- 每 provider 隔离：一个挂不影响其他；失败写 `error`、`ok=false`，不抛。

### 2.2 命令：`video credits`（新）

`packages/cli/src/credits-command.ts`，注册进 `index.ts`，`ADVANCED_VERBS` 加 `credits`。

```
$ video credits
deepseek       USD 0.00 + CNY 35.98
openai         US$24.95 left | US$55.42 spent this month
minimax        general: 0% 5h-left, reset 1.0h | 100% week-left | video: 100% 5h-left, reset 10.0h | 100% week-left
glm/bigmodel   5h 100% left | week 0% left, reset 5.2h | MCP month 98% left, reset 148.1h
gemini         €19.81 left | €9.98 spent this month
```

- 格式与 `~/bin/credits` 对齐（`provider` 左对齐 14 列 + 文本）
- `--json`：`[{provider, ok, text, error?}]`；`--provider <name>` 过滤
- 退出码：全部失败才非 0（同脚本）
- 默认跑全部五个；浏览器两个较慢（启 Chrome ~5-15 s）

## 3.「需要时显示」的地方（提案，待你勾选）

| # | 位置 | 显示什么 | 成本 | 建议 |
| --- | --- | --- | --- | --- |
| 1 | `video credits` | 五行全表 | 按需 | **必做** |
| 2 | `video draft` 选完 provider 之后（现有 `generator: … judge: …` 那行下面） | 参与的 provider 的余量一行（HTTP 的；`allow_paid` 打开时含浏览器两个） | ~2 HTTP | **建议** |
| 3 | `video backlog auto` 闸门 | 现有 `quota: 5h x%, week y% (bar 80%)` 条件之外，加上 reset 时间；`backlog status` 的 `recent run` 行即可见 | 已读一次 | **建议** |
| 4 | 配额报错时（429 / 402 / insufficient） | 该 provider 的余量行 + `video credits` 提示，接在错误信息后面（每个 run 只打一次） | 1 HTTP | **建议** |
| 5 | `video make` 开头 | minimax 两桶（general / video） | 1 HTTP | 可选 |
| 6 | `video prices list` 的 `[plans]` 下面 | 每个套餐当前余量 | 1-2 HTTP | 可选（顺手修 `config/model-prices.yaml` 里 glm 的 `quota_source`——原文写「无用量 API」，其实有） |
| 7 | `video status` / `video status --all` | 一行汇总 | 1-2 HTTP | 可选（status 会被频繁轮询，不建议默认联网） |

## 4. 失败与成本纪律

- 每个 provider 独立超时（15 s），并发跑；**一个失败不影响其余**。
- 缺 key → `no key (VAR unset)`（同脚本）；HTTP 错 → `error: HTTP 500`；浏览器不可用 → `error: chrome unavailable …`。
- 显示点（#2–#4）里的探查**永不阻塞**主流程：拿到就打印，拿不到静默跳过（或 `!` 一行警告）。
- 不缓存（余量是实时数据）；`video credits` 每次现查。

## 5. 测试

- 纯解析函数 + fixture（deepseek / glm / minimax 的真实 JSON 响应）→ 逐字断言上表 5 行的格式。
- `collectCredits` 注入 fake fetch：一个 500 不影响其余；缺 key 文案；全失败时退出码。
- 浏览器解析：用账单页文本 fixture 测正则；CDP 层留 seam（不真启 Chrome 跑 CI）。
- CLI：`--json` / `--provider` / 排版。

## 6. 不做（本次范围外）

- `--refresh-minimax` / `--refresh-openai` 的**交互登录**流程（脚本还有；本设计先报「登录态失效，请
  在 profile 里重登」）。
- 月度预算闸门（`config/model-prices.yaml` 的 `budget`，另一份设计的事）；credits 的数据以后可喂它。

## 7. 待批准的问题

1. 显示点勾哪些？（§3 表格里的 1–7，我建议 1+2+3+4）
2. 浏览器两个（openai / gemini）按时上，还是先只做 HTTP 三个（deepseek / glm / minimax）？
3. 命令名 `video credits` 可以吗？
4. 是否顺手改 `config/model-prices.yaml` 里 glm 的 `quota_source`（「无用量 API」→ 实名 API）？
