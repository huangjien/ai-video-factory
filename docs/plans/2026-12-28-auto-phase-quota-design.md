# 配额友好的 auto 产线:分相 + en 复用 zh 图像(2026-12-28)

状态:已实现(本文记录决策与不变量)。背景见同日会话:MiniMax Token Plan 的
5h 窗「总是飞快用完」,根因有二。

## 1. 根因

| 症状 | 根因 |
| --- | --- |
| 一次 auto run 把 5h 桶从 100% 打到 0%(12-24/26/28 三次) | 单次 run 硬塞 zh+en 双语全流程;12-18 的 Plan B 路由把 chat/TTS/图像全压在 Token Plan 上,一部双语片 > 一个 5h 窗 |
| en 版死在半路,补做时**整版重画** | l10n 版有自己的 `assets/images`,缓存 key 含 scene brief 文本(翻译后不同)→ 全部 miss;make-command 注释宣称的「共享 canonical image set」从未成立 |
| 死后无人接手 | quota bar 只在 run 开头查一次,中途烧穿即 fail,`make-en.partial` 无消费方 |

## 2. 决策

**① en 复用 zh 场景图(make 层)。** 场景静帧不含语言(文字由
`make-text-overlay` 按版渲染),角色定妆参考两语言通用。`video make
--reuse-images`(auto 的 en make 恒带)把 base 版 `assets/images/scene_N.jpg`
(连同 `scene_N.source.json` 借图署名)拷进 edition,并以 **edition 自己的
cache key** 落 sidecar——本版后续 make 读 cached,复用本身也不重花;`servedBy`
随像素走,one-model 门保持真实。无 base 帧的场景照常生成。

**② auto 分相(one language-render per window)。**

| 相 | 进入条件 | 动作 |
| --- | --- | --- |
| `en`(欠账优先) | entry 有 `translate-en` 无 `make-en`,edition 目录仍在,novel 人工闸已过(最老优先) | approve en storyboard → **quota 闸** → make-en(reuse)→ yt-en/douyin-en → vertical/shorts en |
| `zh-resume` | `drafted` 且无 `make-zh`,storyboard 在盘(最老优先) | 跳过 draft → make-zh → zh lanes → translate → en 尾(受 quota 闸) |
| `zh`(新选片) | 原有 pick 流程 | draft → novel 闸 → make-zh → zh lanes → translate → en 尾(受 quota 闸) |

- **逐段 quota 闸**:make-zh / make-en 前各查一次 `token_plan/remains`
  (fail-closed:读不到配额也顺延)。低于 bar(默认 80%)→ **deferRun**:
  干净停机、run 记录 `skipped` + 原因,不是 failure——已完成的都在盘上,
  store 戳说明缺什么,下一窗口的相选择自动接手。defer 后 draft 已把条目置
  `drafted`,`zh-resume` 相负责复活它,不会变成孤儿。
- 一窗多语言变成自适应:窗口够就 zh+en 连跑(旧行为),不够就 zh 完成后把
  en 记为欠账,下一窗的 `en` 相用 reuse 廉价补完。
- 发布 lane 顺序不变(zh lanes → yt-en → douyin-en);en 欠账相只发 en lanes。

## 3. 不变量

1. 相选择在 lock 之前只做**读**;debt/resume 的盘上检查发生在任何写入前。
2. novel 条目:`script-review`/`characters` 未盖章不进 resume/en 相
   (`novelGatesPending` 过滤),人工闸语义不被绕过。
3. `assertUniformImageServing` 不受 reuse 影响:sidecar 的 `servedBy` 随
   像素拷贝;base sidecar 不可读(legacy)时省略 servedBy,uniform 门对
   unknown 是跳过不是失败。
4. 同步(remote YAML + D1 镜像)仍只挂在 `saveBacklogStore` 单一写入口
   (2026-12-28 追记,见 factory-db-cloudflare-mirror-sync-design §3)。

## 4. 明确不做(2026-12-28 晚修订)

- 不改 chat 的 minimax-first 路由:LLM 占 5h 窗的比例小(实测 ~11%/小时),
  图像才是大头,已由 ① 消掉一半。
- ~~不自动切 Cloudflare/openai 图像~~ → **已实现 muse 配额尾**(同日晚,
  操作者拍板):`routing.scene_image` / `thumbnail` / `character_sheet`
  的每条 fallback 链尾追加 `cloudflare-muse`(Meta Muse Image 2,CF
  托管,$0.01/张一口价,1–10 参考)。机制是现成的链式降级:配额错误是
  transient → 落链尾;冷却注册表让同 run 后续场景直落 muse;`servedBy`
  照记,风格漂移门按「链里声明过的家族」放行 muse、仍拦第三方模型。
  MiniMax 家族永远先花;openai 仍只作 hybrid 的 key 半。launchd 安装器
  的 `ENV_KEYS` 补 `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_API_TOKEN`
  (ai.env 已有),否则 auto 沙箱会静默丢掉链尾。

## 5. 验证

- muse 尾:`cloudflare-muse-image.test.ts`(请求形状 / URL 与 data-URI
  两路响应 / 凭证错误 / 像素窗 clamp)、`image-chain-fallback.test.ts`
  (两级配额耗尽 → muse 接管、双冷却、cf 可用时 muse 零调用、
  `declaredImageFamilies` 放行 muse 混入仍拦第三方)、
  `model-config.test.ts`(三条图像路由的链尾)。
- make:`reuse-visuals.test.ts`(采纳零调用 / key 归属 / 署名随像素 /
  第二次 run 全 cached / 无 flag 时照常重画 / `baseImagesDirOf` 路径规则)。
- auto:`backlog-auto.test.ts` 相描述(en 欠账相跳过 draft、只发 en lanes;
  逐段闸 defer→下一窗口 en 相接手的闭环;zh-resume 不重 draft;原 lane
  顺序保持)。
- 运维(同日):launchd 的 `com.aivideofactory.backlog-auto` 因 brew 于
  10:09 升级 node 触发 `OS_REASON_CODESIGNING`,重装 agent 修复。
