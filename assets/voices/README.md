# 音色库 (Voice Catalog)

MiniMax TTS 系统音色的本账号实测清单，供各片配音选角复用。与 [角色圣经](../characters/README.md) 分层同一思路：音色按"声音特点"选，角色名与台词留在各片 `article.md` / `audio-config.yaml`。

## 文件

- `minimax-system-voices.json` — 全量系统音色（332 条，含 voice_id / name / language / description）。schema: `minimax-system-voices/1`。

## 刷新

账号音色以 MiniMax API 实时返回为准（系统音色全账号一致；快速克隆音色需用过一次才可查，故不在此列）：

```sh
curl -s -X POST -H "Authorization: Bearer $MINIMAX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"voice_type":"system"}' \
  "https://api.minimax.io/v1/get_voice" > /tmp/minimax-voices.json
```

然后按 `minimax-system-voices/1` 的形状重写 JSON（voice_id / name / language / description，按 voice_id 排序）。
TTS 调用见 `packages/tts/src/minimax-tts.ts`：`voice` 即 `voice_setting.voice_id`，大小写与内部空格须原样保留。

## 选声速查（中文普通话，32 条）

| voice_id | 名称 | 特点（原文摘要） |
| --- | --- | --- |
| Chinese (Mandarin)_Radio_Host | Radio Host | 诗意男声电台主持，顺滑有叙事感——**说书/志怪旁白首选** |
| Chinese (Mandarin)_Lyrical_Voice | Lyrical Voice | 圆润抒情男声，表达细腻 |
| Chinese (Mandarin)_Male_Announcer | Male Announcer | 磁性中年男声，清晰权威——新闻/说明腔 |
| Chinese (Mandarin)_Gentleman | Gentleman | 磁性有魅力成年男声 |
| Chinese (Mandarin)_Reliable_Executive | Reliable Executive | 沉稳可靠的中年男声 |
| Chinese (Mandarin)_Sincere_Adult | Sincere Adult | 诚恳男声——**老实人陈说/自白** |
| Chinese (Mandarin)_Straightforward_Boy | Straightforward Boy | 思路清晰的青年男声 |
| Chinese (Mandarin)_Gentle_Youth | Gentle Youth | 温和青年男声 |
| Chinese (Mandarin)_Pure-hearted_Boy | Pure-hearted Boy | 赤诚青年男声 |
| Chinese (Mandarin)_Unrestrained_Young_Man | Unrestrained Young Man | 洒脱不羁成年男声 |
| Chinese (Mandarin)_Stubborn_Friend | Stubborn Friend | 桀骜固执男声 |
| Chinese (Mandarin)_Southern_Young_Man | Southern Young Man | 南方口音青年男声 |
| Chinese (Mandarin)_Humorous_Elder | Humorous Elder | 北方口音幽默老年男声 |
| Chinese (Mandarin)_News_Anchor | News Anchor | 播音腔中年女声 |
| Chinese (Mandarin)_Wise_Women | Wise Women | 抒情睿智中年女声 |
| Chinese (Mandarin)_Mature_Woman | Mature Woman | 成熟妩媚女声 |
| Chinese (Mandarin)_Kind-hearted_Antie | Kind-hearted Antie | 温柔亲切中年女声 |
| Chinese (Mandarin)_Warm-HeartedAunt | Warm-hearted Aunt | 热心中年女声 |
| Chinese (Mandarin)_Gentle_Senior | Gentle Senior | 温和慈祥老年女声 |
| Chinese (Mandarin)_Kind-hearted_Elder | Kind-hearted Elder | 亲切老年女声 |
| Chinese (Mandarin)_IntellectualGirl | Intellectual Girl | 知性女声 |
| Chinese (Mandarin)_Warm_Bestie | Warm Bestie | 暖脆闺蜜女声 |
| Chinese (Mandarin)_Warm_Girl | Warm Girl | 柔暖青年女声 |
| Chinese (Mandarin)_Warm_HeartedGirl | Warm-hearted Girl | 暖心关怀女声 |
| Chinese (Mandarin)_Sweet_Lady | Sweet Lady | 温甜女声 |
| Chinese (Mandarin)_Crisp_Girl | Crisp Girl | 清脆青年女声 |
| Chinese (Mandarin)_Soft_Girl | Soft Girl | 南方口音软糯女声 |
| Chinese (Mandarin)_Laid_BackGirl | Laid-back Girl | 松弛慵懒女声 |
| Chinese (Mandarin)_ExplorativeGirl | Explorative Girl | 好奇探询女声 |
| Chinese (Mandarin)_BashfulGirl | Bashful Girl | 羞涩少女声 |
| Chinese (Mandarin)_Cute_Spirit | Cute Spirit | 灵气可爱女声（精灵感） |
| Chinese (Mandarin)_HK_Flight_Attendant | HK Flight Attendant | 粤语口音空姐女声 |

英文及其他语言的 300 条见 JSON（按 `language` 字段过滤）。

## 配音选角记录

从 2026-12-06 起，选角（音色）的权威记录在[角色圣经](../characters/README.md)的 `character.yaml` `voice` 段——形象与音色同档同定。本表保留为按片检索的索引。

| 片 | 角色 | voice_id | 理由 |
| --- | --- | --- | --- |
| 《毛大福》(2026-12) | 旁白（11 场） | `Chinese (Mandarin)_Radio_Host` | 志怪说书感，替换默认的新闻腔 Male_Announcer |
| 《毛大福》(2026-12) | 毛大福（scene_9 公堂自白） | `Chinese (Mandarin)_Sincere_Adult` | 老实人陈说；与说书旁白声部区分明显 |
| 《我们选择的道路》(2026-12) | 多德森 roads_dodson | zh `Chinese (Mandarin)_Stubborn_Friend` / en `en-US-EricNeural` | 桀骜固执＝「cold ferocity」；en Rational＝冷算的经纪人 |
| 《我们选择的道路》(2026-12) | 鲍勃·蒂德尔 roads_tidball | zh `Chinese (Mandarin)_Unrestrained_Young_Man` / en `en-US-RogerNeural` | 洒脱话多的西部搭档；en Lively＝「sanguine Bob」 |
| 《我们选择的道路》(2026-12) | 职员 roads_peabody | zh `Chinese (Mandarin)_Straightforward_Boy` / en `en-US-AndrewNeural` | 年轻拘谨、报行情条理清楚；en Warm/Honest＝诚实带迟疑 |
| 《我们选择的道路》(2026-12) | 旁白（中/英） | zh 沿用 `Chinese (Mandarin)_Male_Announcer` / en 沿用 `en-US-ChristopherNeural` | 不变；旁白不属于角色档案 |

## 分角色配音的做法

旁白与角色同场时，逐声部分别合成再拼接（`packages/tts` 的 `MinimaxTTSProvider` 接受任意 voice_id）：

1. `article.md` 里把转述改为直接引语（「」），article 是唯一源；
2. 每个声部按各自 voice_id 单独 `synthesize`，`mp3ToWav` 归一后用 ffmpeg concat（声部间留 0.3–0.4s）；
3. 成段 wav 补齐到场景槽位时长，再按场景起点用 ffmpeg `adelay + amix(normalize=0)` 定点合成单轨旁白；
4. edit 路径在 `production/shots.json` 写 `soundtrack: {file, subtitles}` 与 `music: {file, gain}`，`video clips --compile` 重锁时长后 `video edit` 混音。
