# 英文关键词库（声音设计）

给 Sound Design Cue Sheet 最后一节的「英文检索/生成关键词」取词。每条给中文含义和一个英文短语；
英文短语既是素材库（Freesound、Artlist、Epidemic Sound）的检索词，也是文生音效的提示词主干。
按画面里真实存在的东西取，不要为了好听加声源。

## 取词规则

- **检索词**给素材库：名词具体到动作和材质，`mechanical keyboard single key press` 比 `typing` 命中准。
- **生成提示词**给文生音效（本项目写进 `audio-config.yaml` 的 `sfx_prompts`）：一条只写一个声音，
  按[拼装模板](#5-提示词拼装模板)组合。生成器不执行“紧张”“悲伤”这类情绪词，也不懂 dB。
- **本机 earshot** 按目录匹配词，不按描述：用“东西 + 动作”的朴素词，先 `earshot sounds` 查 id，
  用 `--sound <id>` 指定最稳。干湿、硬度、材质、响度用 `--space / --hard / --material / --lufs` 给，
  不靠文字。见 [earshot 目录对照](#6-earshot-目录对照)。

## 1. 核心拟音 (Core Foley)

### 键盘、按键、刷卡、提示音

| 中文 | 英文 |
| --- | --- |
| 机械键盘单击 | mechanical keyboard single key press, short, dry |
| 笔记本键盘连击 | laptop keyboard fast typing burst |
| 空格键 | keyboard space bar press |
| 鼠标连点 | plastic mouse click, repeated, tight |
| 刷卡“滴” | transit card reader beep, single short tone |
| 闸机门开合 | subway ticket gate opening, metal clunk |
| 电梯到站 | elevator arrival ding, doors sliding open |
| 打印机出纸 | laser printer feeding paper, roller whir |
| 手机震动 | phone vibrating on a wooden desk |
| 挂钟秒针 | wall clock second hand ticking, dry |
| 打卡机 | punch clock stamp, mechanical clunk |

### 门、锁、金属、玻璃

| 中文 | 英文 |
| --- | --- |
| 金属门摔上 | heavy metal door slamming shut, hard, short ring |
| 防盗门关上 | apartment door closing with a heavy latch thunk |
| 钥匙开锁 | key turning in a door lock, metal scratch |
| 钥匙串 | bunch of keys jingling in the hand |
| 卷帘门拉下 | metal roller shutter pulled down, rattling |
| 椅子拖地 | chair legs scraping on tile floor |
| 金属椅展开 | folding metal chair unfolding, creak |
| 玻璃门合上 | glass door swinging shut |
| 保温杯放下 | steel thermos set down on a desk, hollow clink |
| 玻璃杯轻碰 | two glasses clinking, close |

### 脚步与地面

| 中文 | 英文 |
| --- | --- |
| 瓷砖硬底鞋 | hard leather shoes on tile, steady pace |
| 水泥走廊脚步 | footsteps echoing in a narrow concrete corridor |
| 大理石高跟鞋 | high heels on marble, hurried |
| 木地板拖鞋 | slippers shuffling on a wooden floor |
| 湿沥青 | footsteps on wet asphalt |
| 停下最后一步 | a single footstep stopping, shoe sole scuff |

### 纸、布、随身物

| 中文 | 英文 |
| --- | --- |
| 一叠纸拍在桌上 | stack of papers slapped on a desk |
| 纸揉成团 | sheet of paper crumpled into a ball |
| 翻页 | a page of a paperback turned |
| 尼龙包拉链 | nylon bag zipper pulled |
| 外套摩擦 | nylon jacket rustling |
| 工牌拍下 | plastic ID badge dropped on a desk |
| 皮带扣 | leather belt buckle handled |

### 机械与运转

| 中文 | 英文 |
| --- | --- |
| 碎纸机 | paper shredder running, grinding |
| 饮水机 | water cooler compressor hum, occasional bubble |
| 桌面风扇 | desk fan spinning, slight rattle |
| 空调外机 | air conditioner outdoor unit, low drone |
| 日光灯 | fluorescent light buzz, 100 Hz hum |
| 电流 | electrical transformer hum / static buzz |
| 缝纫机 | sewing machine running steadily |
| 传送带 | conveyor belt running with periodic mechanical clicks |
| 投影仪风扇 | projector fan spinning, thin whir |
| 消息提示连发 | message notification chimes in rapid succession |

## 2. 底噪 (Room Tone & Ambience Beds)

检索时加 `seamless loop`、`no distinct voices`，生成时写 `steady, loop`。

### 压迫段：室内逼仄

| 中文 | 英文 |
| --- | --- |
| 出租屋底噪 | small apartment room tone, refrigerator hum, distant traffic |
| 开放办公室 | open-plan office ambience, keyboard clatter and muted chatter |
| 窄走廊 | narrow corridor ambience, low hum, concrete reverb |
| 地铁站 | underground subway station ambience, electrical hum, distant crowd murmur |
| 电梯轿厢 | elevator cabin hum, cable whir |
| 人群窃语 | indistinct crowd murmur, close, no distinct words |
| 空调低频 | HVAC drone, air conditioning rumble, steady |
| 密集街道 | dense city traffic, horns, bus air brakes |
| 工地 | construction site ambience, distant jackhammer |
| 雨打窗 | steady rain on a window pane |

### 释放段：开阔与安静

| 中文 | 英文 |
| --- | --- |
| 高处风声 | wind blowing over a rooftop, open, steady |
| 开阔田野 | open field ambience, soft wind, distant birds |
| 雨后滴水 | water dripping from eaves after rain |
| 夜虫 | crickets chirping at night, steady |
| 空房间 | large empty room, long natural reverb, sparse room tone |
| 呼吸 | a person sighing, a long breath out / calm slow breathing, close-mic |
| 大厅堂 | wide hall ambience, distant footsteps, long tail |

### 合成音（ffmpeg 直接生成，不走生成器）

| 中文 | ffmpeg |
| --- | --- |
| 耳鸣（断崖的可选变体，默认是绝对安静） | `sine=frequency=3200:duration=1.2` + `volume=-17.94dB` + `afade=t=out`（峰值 −36 dBFS） |
| 电流嗡鸣 | `sine=frequency=100:duration=30` + `tremolo=f=8:d=0.3,volume=-28.06dB`（峰值 −46 dBFS） |
| 刷卡“滴” | `sine=frequency=1000:duration=0.08` + `afade=t=in:d=0.005,afade=t=out:st=0.06:d=0.02`（峰值 −18 dBFS） |

lavfi `sine` 的峰值是 −18.06 dBFS，`volume` 按“目标 dBFS + 18.06”取负值。

## 3. 释放期乐器 (Release-Phase Instrument)

本项目音乐只能来自本地库 `assets/bgm/`，这组词主要用于素材库检索和挑曲说明；写进 Cue Sheet 时
同时给出库内 tag。

| 中文 | 英文 | 本项目库内 tag |
| --- | --- | --- |
| 单音钢琴，慢，长衰减 | single felt piano note, slow, long decay, sparse | `classical-gymnopedie-no-3` |
| 稀疏钢琴，无节拍 | sparse solo piano, one note every few seconds, no rhythm | `sad-undertow` |
| 古琴单音 | solo guqin, single plucked note, long decay, meditative | `chinese-guixiang` |
| 低音大提琴单音长弓 | solo cello, single sustained low note, long bow, intimate | 库内没有，需入库 |
| 大提琴两个音 | solo cello, two slow notes, C2 to G2, close | 库内没有，需入库 |

挑曲以 `packages/prompts/prompts/music.json` 的 `use_when` / `avoid_when` 为准。

## 4. 修饰词

按需追加在英文短语后面。压迫段取左列，释放段取右列。

| | 压迫段（干、近、窄） | 释放段（湿、远、宽） |
| --- | --- | --- |
| 空间 | dry, close-mic, anechoic, no reverb, tight, intimate | spacious hall, long reverb tail, distant, wide stereo image, open air |
| 质感 | sharp attack, tight transient, short decay, clicky, brittle, tinny, hollow, dull thud, cold, thin | soft attack, warm, rounded, airy, gentle |
| 演奏 | single, fast, repeated, hurried, machine-like, metronomic, even, staccato, quick burst | slow, sparse, sustained, lingering |
| 频段 | high-passed, mid-focused, presence boost 2–5 kHz, rolled-off lows | low-passed, rolled-off highs, warm lows 80–200 Hz, soft high end |
| 材质 | plastic, ABS, sheet metal, steel, aluminium, cast iron, glass, ceramic, hollow wood, solid wood, paper, cardboard, nylon, leather, rubber, concrete, tile, marble | |

## 5. 提示词拼装模板

```
<声源> + <材质> + <演奏方式> + <长度> + <空间>
```

- 单击：`A single mechanical keyboard key press, ABS plastic, short and dry, close-mic, no reverb`
- 连击：`Fast laptop keyboard typing burst, 11 keys at 5 per second, dry, close-mic`
- 底噪：`Underground subway station ambience: electrical hum, distant crowd murmur, no distinct voices, seamless loop`
- 乐器：`Solo cello, one sustained low note, long bow, intimate, close-mic, long natural reverb`

文生音效不认 dB、BPM、RT60 这类数字，把它们留在 Cue Sheet 的格子里，落地时用 `--lufs`、
`adelay`、`--space` 和 ffmpeg 滤镜实现。

## 6. earshot 目录对照

earshot 1.0.0 共 922 个声音、384 个族。下表是 2026-12-26 核对过的常用 id，作为起点；
完整目录用 `earshot sounds` 查。

| 需求 | earshot id |
| --- | --- |
| 机械键盘单击 / 笔记本 / 空格 | `keyboard/mechanical` · `keyboard/laptop` · `keyboard/space` |
| 摔门 / 关门 / 开门 / 敲门 | `door/slam` · `door/shut` · `door/opening` · `door/knock` |
| 铁门 / 车门 / 大塑料桶盖 | `gate/metal` · `car_door/slam` · `bin/lid` |
| 钥匙 / 拉链 / 工牌类塑料件 | `keys/bunch` · `zipper/jacket` · `belt/buckle` |
| 纸 / 翻页 / 笔 | `paper/ball` · `page/turn` · `pencil/write` · `pen/ballpoint` |
| 脚步（木地板 / 碎石 / 雪地） | `step/floorboard` · `step/pebbles` · `step/powder` |
| 椅子 / 柜门 / 抽屉 | `office_chair/roll` · `cupboard/shut` · `drawer/wood` |
| 墙上开关 / 排插开关 | `switch/wall` · `switch/power_strip` |
| 挂钟 | `clock/mechanical` |
| 电梯到站 / 闸机拒识 | `elevator/ding` · `buzzer/deny` |
| 手机震动 / 电动工具 / 吸尘器 | `phone/vibrate` · `drill/electric` · `vacuum/cleaner` |
| 玻璃杯 / 盘子 | `glass/cheers` · `plate/ceramic` |
| 叹气 / 喘息 | `sigh/person` · `gasp/breath` |
| 出租屋底噪 / 办公室人群 / 餐厅人群 | `room_tone/quiet` · `cafe/busy` |
| 街道 / 远处车流 / 工厂车间 | `city/street` · `city/distant` · `factory/workshop` |
| 地铁进站 / 列车驶过 | `subway/arrive` · `train/pass` |
| 风（旷野 / 窗缝 / 山顶） | `wind/open` · `wind/window` · `wind/mountain` |
| 雨（窗 / 屋顶 / 街面） | `rain/window` · `rain/roof` · `rain/street` |

目录里没有的（刷卡“滴”、打印机、日光灯、耳鸣、电流嗡鸣）：用文生音效，或按上文
「合成音」用 ffmpeg 生成。
