---
name: sound-design
description: >-
  电影级声音设计（Foley & Soundscape）：把脚本或分镜做成可直接落地的 Sound Design Cue Sheet——去旋律化、拟音驱动、先压后放。压迫段只用干冷拟音与环境底噪；转折处硬切出静默断崖（约 0.5 秒绝对安静，不交叉淡化），释放段第一个单乐器音才落下；输出 6 列 Markdown 表、英文检索/生成关键词和 audio-config.yaml 落地片段。用户提到声音设计、拟音、Foley、音效方案、cue sheet、配乐或 BGM 怎么铺、声学反差、去旋律化、静默断崖、硬切、不要交叉淡化、《天通苑》式手法，或给出分镜/脚本问“这段该有什么声音”时使用，即使没说“声音设计”三个字。用代码合成音乐找 soundtrack；只跑 TTS/混音管线找 video。
metadata:
  author: local
  source: internal://~/workspace/ai-video-factory
  last_reviewed: 2026-12-26
  local_only: true
---

# 声音设计：去旋律化 · 拟音驱动 · 先压后放

不用“全程铺满情绪 BGM”。按《天通苑》式短片的做法——**去旋律化的拟音驱动 + 声学反差**：
人物被环境推着走时，只给他物理的、干冷的、带节拍的声音；到他终于独自停下，才同帧切断噪音、
留半秒绝对安静、放下第一个乐器音。交付一份能直接落进本项目 `audio-config.yaml` 的 Sound Design Cue Sheet。

## 适用范围

- **按项目选用，不是频道默认。** 频道默认仍是「声音底色」——低存在感、无明显节拍的配乐，
  让位于讲述者。用户点名这套手法时才用；用这套手法做过的项目，后续改稿沿用。
- 适合叙事片、纪实感段落、“个体被环境推着走”的题材。宣发片、儿歌、轻量科普要靠情绪带节奏，不适用。
- 默认只交方案。用户要素材时再执行[出素材](#落地到本项目)；按秒计费的生成路径先确认。

## 四条铁律

### 1. 先压后放（情绪分期）

- 压迫/焦虑/高密度段：**不用**任何有旋律线、温暖或抒情的 BGM。只用干冷的物理拟音（Foley）和
  环境底噪。目的是拿走观众的情绪缓冲垫，让他和角色一起绷着。
- 释放/独处/转折段：在一个收束动作的尾部（关门、闸机合上、叹气）**同帧硬切**全部噪音，
  留约 **0.5 秒绝对安静**，再让第一个单乐器音**落下来**（低音大提琴、单音钢琴）。
- 顺序固定：切 → 空 → 落。最常见也最致命的翻车，是让系统把两段做成平滑的交叉淡化：冲击力
  全在断崖上，一淡就没了。第一个音是落下来的，不是淡入的。

### 2. 动作打击乐化（机器节拍）

- 把日常动作声（敲击、关门、脚步、刷卡、按键、机械运转）对齐节奏网格，像节拍器或流水线。
- 情绪递进时加密击打、压缩留白（呼吸感），制造“被推着走”的宿命感。

### 3. 声场与频段（制造感官过载）

- 压迫段：强化中高频琐碎底噪（电流声、键盘连击、人群窃语、金属摩擦）；削弱空间混响，贴耳干声
  （dry & close-mic），复刻逼仄。
- 释放段：打开空间混响，切掉高频刺耳底噪，保留温暖的低频与呼吸声。

### 4. 不写空泛描述

“加入紧张的音效”“配一段悲伤的音乐”不合格。每条 cue 都要写清五件事：**具体声源、材质质感、
音量层级（dB 相对关系）、频段/混响处理、卡点时机**。读者拿着这一格就能去找素材或写出提示词。

## 工作流

### 0. 取材

先读三样，缺哪样问一次，不要编：

- 镜号、画面动作、时长（`article.md` 的 Scenes / `storyboard.yaml`）。
- 时间锚点：配音合成后用实测（各镜 `duration` 累加）；还没配音就写镜内偏移，如 `S04 +0.6s`。
- 空间与材质：故事发生在哪、年代、画面里最多的三种材质（金属/塑料/布/木/纸/玻璃）。声源只能
  来自画面里有的东西。

再看一眼旁白落在哪些镜：旁白约占成片 55–70%，拟音要落在句间空隙，网格不压字。

### 1. 分期 → 一行分期图

- 按人物处境分，不按画面明暗分：被推着走 = 压迫；独自停下 = 释放。
- 压迫段标强度 P1–P3（P3 = 感官过载）。全片只设一个主转折；小转折用 0.2–0.3 秒半拍留白，不进旋律。
- 写出断崖的精确位置（镜号 + 镜内偏移），锚在全片最后一个收束动作的尾部。它是全片声音的支点。

### 2. 网格

- 每个压迫段选一个节拍源：画面里重复出现的动作或机械（键盘、刷卡“滴”、报站、打印机、脚步、
  缝纫机）。节拍源来自画面，不外加。
- 定间隔：从动作的自然频率出发（打字 5–9 击/秒成簇、每 1.2 秒一簇；刷卡“滴”每 0.8 秒一次）。
  写 BPM 或间隔秒数。
- 画加密曲线：段内击打间隔 2.0 s → 1.0 s → 0.5 s，留白 1.5 s → 0.6 s → 0。转折点前最密，然后全停。
- 每一击写卡点，对齐动作发生的那一帧（门撞上、手指落下、灯变红）。
- 空格也是节拍：不要每镜都填满。

### 3. 声场

- 压迫段 = 干、近、窄：close-mic、dry；RT60 ≤ 0.2 s 或写“无混响”；声场窄，居中单声；
  HPF 100–120 Hz 去掉温暖低频；2–5 kHz 提 2–4 dB 留住刺感。底噪不断——压迫段没有安静的地方。
- 断崖 = 硬切 → 绝对安静 → 首音落下：
  - 锚在一个收束动作上（关门、闸机合上、叹气）。这个声音一落，所有底噪在同一帧切断。
    淡出 ≤ 50 ms，只为防爆音，不是为了柔和。
  - 然后约 0.5 秒**绝对安静**：数字静音，没有底噪，也没有旁白。
  - 之后第一个出现的是乐器的第一个音，满电平落下，不淡入。
  - 画面同帧硬切：释放镜的第一个画面也是落下来的。渲染器默认让每个镜头在结尾 0.6 秒淡到纸色、
    下一镜再用 0.6 秒淡入，画面会比声音的硬切早 0.57 秒开始变白。在 storyboard 里给前一镜写
    `transition: { in: fade, out: cut }`、释放镜写 `transition: { in: cut, out: fade }`。
- “耳鸣感”是可选变体，不是默认：只垫一条 −36 dB 以下、自然衰减的细音（3–4 kHz 正弦），
  不能听成“还有底噪在响”。
- 释放段 = 湿、远、宽：RT60 1.5–3 s 的房间/厅堂，或开阔室外（风、鸟、雨后滴水）；LPF 6–8 kHz；
  保留 80–200 Hz。环境声从首音之后或它下面很低处进来，不做交叉淡化。呼吸声贴耳、干声——
  它是释放段唯一的近场元素，对比来自“湿的空间 + 干的呼吸”。
- 释放段不足 8 秒时乐器只留一个手势（一两个音）；要更多空间，给转折镜或末镜加 `hold_after_sec`。

### 4. 定音量层级

全片统一一张梯子。击打的 dB 相对**旁白峰值**，底噪的 dB 相对**旁白响度**：短促的 click 按响度
量会被归一得过响。每条 cue 标层级和 dB。

| 层级 | 相对旁白 | 用途 |
| --- | --- | --- |
| L1 主打击 | 峰值低 12 ~ 15 dB | 转折、落点：关门、撞击。一镜最多一次 |
| L2 动作拟音 | 峰值低 19 ~ 28 dB | 网格上的常规击打；越短促、越密集越低 |
| L3 环境底噪床 | 响度低 21 ~ 40 dB | 持续底噪（电流、人群、空调） |
| L4 断崖 | −∞（耳鸣变体 −36 dB → −∞） | 转折处约 0.5 秒的绝对安静 |
| M 释放期乐器 | 旁白下约 −18 ~ −22 dB | 单乐器旋律，走 `bgm_attenuation_db` |

数值是起点，以成片试听为准。M 档是目标听感：`bgm_attenuation_db` 衰减的是曲目自身电平，
曲目响度不一，按试听调。

### 5. 成表

按[输出格式](#输出格式)写。写关键词时读 [references/keyword-bank.md](references/keyword-bank.md)：
三类各取所需，检索词和生成提示词分开写。项目在 `projects/<id>/` 下时，再加[落地](#落地到本项目)片段。

## 输出格式

```markdown
### 声音分期
`S01–S06 压迫 P1→P3 │ S07 +0.0s 断崖（硬切 → 0.5 s 绝对安静 → 首音落）│ S07–S10 释放`
一句话：断崖锚在哪个收束动作上，为什么。

### Sound Design Cue Sheet
| 镜头/时间 | 画面动作 | 核心拟音 (Foley) 与质感 | 环境底噪与声场处理 | 节奏/BGM 状态 | 设计意图 |
| --- | --- | --- | --- | --- | --- |
| S03 · 00:12.4–15.0 | … | … | … | … | … |

### 英文检索/生成关键词
- 核心拟音：…
- 底噪：…
- 释放期乐器：…

### 落地
（仅 `projects/<id>/` 下的项目；见下）
```

每格写什么：

- **镜头/时间**：`S03 · mm:ss.s–mm:ss.s`。镜内卡点写成 `S03 +1.2s`。
- **画面动作**：照分镜抄，一行。
- **核心拟音与质感**：`[L2 峰 −23 dB] 声源 + 材质 + 动作方式 + 长度`。
- **环境底噪与声场处理**：底噪声源 + dB；干/湿、RT60、EQ、声道。
- **节奏/BGM 状态**：网格 BPM 或间隔与加密；`无 BGM`；`硬切，绝对安静 0.5 s`；
  `大提琴 C2 满电平落下，RT60 2.4 s`。
- **设计意图**：一句，写观众该感到或明白什么。

### 精度标尺

| 不合格 | 合格 |
| --- | --- |
| 加入紧张的音效 | `[L2 峰 −23 dB] ABS 塑料键盘连击，指甲击键帽，每击 40 ms，干声无拖尾；卡点 S03 +0.00 / +0.50 / +1.00s` |
| 配一段悲伤的音乐 | `关门声落下的同一帧硬切全部底噪 → 绝对安静 0.5 s → 大提琴 C2 满电平落下（不淡入），长弓，RT60 2.4 s，旁白下 −20 dB` |
| 环境音营造氛围 | `日光灯镇流器 100 Hz 嗡鸣 −27 dB + 远处人群窃语 −30 dB；dry / close-mic，HPF 120 Hz，2–4 kHz +3 dB，单声道` |

## 落地到本项目

以下事实来自 `packages/make/src/index.ts`、`packages/make/src/mix.ts`、`packages/audio-mix/src/mix.ts`，
2026-12-26 读码并用真实混音器实测。

**管线怎么对待声音**

- `sfx` 每镜最多一条 cue，键是 `scene_N`（N 从 1 起）。cue 落在该镜的起点；镜头有 `lead_in_sec`
  时 cue 正好落在切镜处。`sfx_lead_sec` 只能让**所有** cue 统一提前。
- **成片时间轴不是各镜 WAV 之和。** cue 时刻和镜头时长取自按配音同步后的 storyboard：每镜 =
  max(配音实长, `overrides.yaml` 里的时长下限)，旁白结束后可以有留白（实测差 8.4 s）。算断崖、
  stem 长度之前先跑管线的 `syncSceneDurations`，再读 storyboard 的 `duration`。
- 混音器对 cue **不衰减、不闪避、不加混响**：cue 的相对电平就是素材文件自身的电平（实测误差
  < 0.1 dB）。镜内多击、逐击 dB、干湿处理都烘进一条 stem。成片是不是立体声看 `article.md`：
  frontmatter 带 `story:` 就是立体声。cue 文件的声道数和成片一致时电平不变；单声道 cue 进
  立体声成片会低 3 dB。
- `projects/<id>/assets/audio-assets/sfx/<tag>.wav` 已存在就不再生成，手工放进去的 stem 直接生效。
  没有的 tag 走默认生成器：本机装了 earshot 就用 earshot（免费、离线、同 seed 可复现），否则
  Cloudflare ElevenLabs（$0.002/秒），两者都没有则给**静音占位**。生成出的单击峰值约 −1 dBFS，
  直接混会和旁白一样响，必须先衰到层级。这条兜底只按 `sfx_prompts` 生成**一个**声音，
  拼不出多击的 stem。
- `bgm: null` **不等于没有音乐**：混音器会回退到 `assets/bgm/` 里字母序第一首
  （`ambient-take-your-pick.mp3`），以 −18 dB 铺满全片。全片都不要音乐时，做一条静音文件放进
  `assets/audio-assets/bgm/silence.wav`（`ffmpeg -f lavfi -i anullsrc=r=44100:cl=stereo -t <秒数>`），
  写 `bgm: silence`。
- **不要用 `bgm_tracks` 接释放段音乐**：窗间固定 1 秒交叉淡化，第一个音会被淡入（实测开头
  100 ms 低 19 dB）。把断崖做进音乐文件本身：到首音时刻为止是数字静音，之后是从库内曲目第一个
  音起的截段，`bgm` 指向它。单文件没有交叉淡化（实测：断崖处 −inf，首音开头 100 ms 与 0.8 秒后
  电平一致）。曲目只能来自本地库 `assets/bgm/`。乐器电平由 `bgm_attenuation_db` 控制
  （默认 −18 dB，旁白出现时自动闪避）；库内曲目响度相差约 15 LU，`music.json` 标
  `quiet_master` 的要抬高。混音日志 `fade=<淡入>s/<淡出>s` 的淡入必须是 0：起草出的配置常带
  `bgm_fade_in_sec: 2`，留着它第一个音就被淡入。
- `lead_in_sec`（0–10 秒）和 `hold_after_sec`（0–30 秒）写在 `article.md` 的 scene 条目里。
  静音算在该镜时长里，会推后后面的镜头——首音时刻、stem 长度、卡点都以配音后的实测时长为准。
  释放镜的 `lead_in_sec` = 0.5（绝对安静）+ 第一个音独处的时间（约 1 秒）。首音落在断崖后 0.5 秒，
  旁白在断崖后 `lead_in_sec` 秒才开口：旁白不要和首音同时开口。
- **旁白比计划时长短不到 2 秒时会被补足。** `mp3ToWav` 用静音把配音补到 `article.md` 的
  `duration`（只补不截），镜尾的静音因此 = 补足 + `hold_after_sec`，不全是语音停顿。收束动作
  按实测的语音结束点放，不要按镜尾倒推。
- **storyboard 里没有声音，只有时序。** 它没有任何 SFX / BGM / 声音字段，断崖的声音只在
  `audio-config.yaml` 和素材里；断崖在 `storyboard.yaml` 上的唯一痕迹是释放镜的 `lead_in_sec`
  （及上一镜或末镜的 `hold_after_sec`）。起草 prompt 不会自动写这两个字段，现有项目默认没有。
  新项目：起草时就写进 `article.md`，首次派生会带进 storyboard。已有 storyboard 的项目：只改
  `article.md` 不生效——重新派生的哈希不含这两个字段，实测被静默忽略；要在 `storyboard.yaml`
  该镜同时手写一份，之后的重新派生由 `article.md` 接住。最后在 `storyboard.yaml` 里核对这两个
  字段确实在。
- 成片用单一线性增益归一到 −14 LUFS，素材之间的相对电平不变。

**出素材**

1. 先合成配音，再量旁白的响度（`I:`）和峰值（`Peak:`），当梯子的 0 dB 参考：
   `ffmpeg -i projects/<id>/assets/audio/scene-1.wav -af ebur128=peak=true -f null -`。
2. 逐个生成 stem 里要用到的击打和底噪。先 `earshot sounds` 查目录 id；干湿、硬度、材质用参数，文字里写
   "dry, close-mic" 不保证生效。击打用默认归一（峰值约 −1 dBFS），电平留到拼 stem 时给；底噪用
   `--lufs` = 旁白响度 + 层级 dB：
   ```bash
   E=~/.venvs/earshot/bin/earshot
   $E make "a single mechanical keyboard key press" --sound keyboard/mechanical --seed 3 -o key.wav
   # 例：旁白 −23 LUFS，L3 −27 dB → −50；--dur 给底噪和连续动作
   $E make "office room tone with electrical hum, loop" --sound room_tone/quiet --dur 24 --lufs -50 -o bed-office.wav
   # --space -1 更干更近，1 更大更湿
   ```
   合成音（电流嗡鸣、提示音）目录型生成器不认，用 ffmpeg `sine` 直接合成。断崖默认是绝对安静；
   选“耳鸣感”变体时才合成下面这条。lavfi 的 `sine` 峰值是 −18.06 dBFS，所以增益取 −17.94 dB
   把细音放在 −36 dBFS：
   ```bash
   ffmpeg -y -f lavfi -i "sine=frequency=3200:duration=1.2" \
     -af "adelay=500|500,volume=-17.94dB,afade=t=in:st=0.5:d=0.05,afade=t=out:st=0.7:d=1.0" \
     -ar 44100 -ac 1 vacuum-tone.wav      # 可选变体：0.5 s 静默 + 1 s 衰减的细耳鸣
   ```
3. 把击打和底噪拼成一条 stem：44.1 kHz，声道数跟成片一致（见上）。`adelay` 是卡点（毫秒），要减去
   击打自己的起音时间；`volume` = 旁白峰值 + 梯度 + 1 dB。例：旁白峰值 −3.5 dBFS，三击 L2 −19 / −21 / −23 dB：
   ```bash
   ffmpeg -y -i key.wav -i key.wav -i key.wav -filter_complex \
     "[0:a]volume=-21.5dB,adelay=0|0[a];[1:a]volume=-23.5dB,adelay=500|500[b];[2:a]volume=-25.5dB,adelay=1000|1000[c];[a][b][c]amix=inputs=3:normalize=0:duration=longest[out]" \
     -map "[out]" -ar 44100 -ac 1 projects/<id>/assets/audio-assets/sfx/grid-s03.wav   # 立体声成片改 -ac 2
   ```
   底噪床同理做一条长 stem，挂在段落第一镜，长度等于它覆盖的各镜实测时长之和——必须在断崖处
   同帧硬切。锚定的收束声（L1）是断崖前最后一个声音。
4. 把断崖做进音乐文件，再写 `audio-config.yaml`：
   ```bash
   # <首音毫秒> 之前是数字静音，之后是从库内曲目第一个音起的截段；<第一个音的秒> 先听出来
   ffmpeg -y -ss <第一个音的秒> -t <截段秒数> -i assets/bgm/<tag>.mp3 \
     -af "adelay=<首音毫秒>:all=1" -ar 44100 -ac 2 projects/<id>/assets/audio-assets/bgm/release.wav
   ```
   ```yaml
   bgm: release                      # 单文件：首音前是数字静音，首音满电平落下
   bgm_attenuation_db: -18
   bgm_fade_out_sec: 3
   sfx:
     scene_3: grid-s03               # 镜内三击
     scene_7: release-air            # 释放：开头 0.5 s 数字静音，之后风与呼吸
   sfx_prompts:                      # 只给没预放文件、要现场生成的 tag
     breath: a person sighing, a long breath out
   ```
   `<首音毫秒>` = 断崖时刻（实测，毫秒）+ 500，即首音落在断崖后 0.5 秒。绝对安静靠两件事：
   上一镜的 stem 在断崖处结束；
   释放镜的 `lead_in_sec` ≥ 0.5 秒，让旁白晚于首音开口。释放段不足 8 秒时给末镜加 `hold_after_sec`。
   库里没有低音大提琴：单乐器现有 `classical-gymnopedie-no-3`、`sad-undertow`（钢琴）、
   `chinese-guixiang`（古琴），以 `packages/prompts/prompts/music.json` 的 `use_when` / `avoid_when`
   为准；缺音色按 `assets/bgm/README.md` 的 *Adding a track* 入库并带 license。
5. `video make <id>`，先核对 `storyboard.yaml` 里释放镜带 `lead_in_sec`，再核对日志里每条 cue 的来源：`(mock://silence/…)` 是静音占位，
   `! bgm tag … not found` 说明 tag 写错。成片按卡点抽听两三处。

`video make` 渲染前要求 storyboard 已审批，没有 `--force`。停在 `render-preview` 并提示
`storyboard is not approved yet` 时，把总览图（`video visuals <id> --fake`）交给用户，由用户审批
（`video approve storyboard <id>`），不要替用户盖章。单一旁白的项目带 `--voice-cast off`，否则
角色分声会按新的缓存 key 重新合成配音。手写在 `storyboard.yaml` 里的 `transition` 会在
`sync-storyboard` 时被提取进 `storyboard/overrides.yaml`，之后重跑不丢。**审批不绑定内容**（2026-12-27 实测）：
`checkpoints/storyboard.yaml` 只记 `status: approved` 和时间戳，没有 storyboard 哈希；改了配文或
storyboard 之后旧审批照常放行，`make` 不会再停在闸门前。配文重写后要让人重新审，必须显式让审批
失效（`video reset` / 删除该检查点），否则成片是「新内容 + 旧审批」。

**真实项目踩过的坑**（2026-12-26，`projects/ai-时代的意义感/sound/build.mjs` 是可重跑的完整范例）

- **历史图片会悄悄替换已审批的图。** `generate-visuals` 对画面含真实作品的镜头做「历史图片检索」，成功时用
  图库照片替代 AI 出图，并因缓存键变化重写该镜（来源 Openverse / Commons，不花出图额度，所以额度日志看不出来）。
  检索时好时坏：同一片早先两次失败、当晚成功，于是已审批的 S11 素描被换成了旅游照。用户要求保留生成图时，
  在 `article.md` frontmatter 写 `historical_images: off`（整片开关，没有逐镜选项），并删掉该镜的
  `scene_N.source.json`；l10n 变体的 frontmatter 要单独写。每次 `make` 之后用哈希核对 14 张图没变。
- **l10n 变体的路径多一级。** 按自身位置算仓库根的脚本（如 `sound/build.mjs`）在 `l10n/<lang>/` 下会落空，
  改为向上找 `pnpm-workspace.yaml`。`video approve --cwd` 要给完整路径 `…/l10n/<lang>`——闸门提示里印的是
  `…/l10n`，少一级，照抄会审批到空目录。`video preview <path> --force` 的 `--cwd` 是 `projects/` 的基目录，不是项目根。
- **配音降级不换缓存 key。** 首选 TTS 失败（MiniMax 2056 额度、Cloudflare 402 余额）时管线落到下一个
  后端（Edge），WAV 仍记在首选后端的 key 下，之后被当成已缓存。日志里的
  `synthesis failed, trying the next available TTS backend` 就是信号；音色不对就删
  `assets/audio/scene_*.wav*` 重合成，再重建声音。别在 vitest 里跑 TTS：全局 setup 会清掉 API key。
- **击打按峰值定电平，底噪按响度。** 短促的 click 用 `--lufs`（瞬时响度）会过响 10 dB 以上
  （实测 L2 的键击离旁白均方根只差 0.4 dB）。击打用 earshot 的默认归一（峰值约 −1 dBFS），拼 stem
  时给 `旁白峰值 + 梯度` 的增益；连续底噪才用 `--lufs`。带孤立爆响的循环（`fire/small`、`fire/large`）
  按响度归一后噼啪听不见，换均匀的（`fire/camp`）。
- **拼 stem 的三个 ffmpeg 坑。** ① earshot 的起音不在 0 s（键盘单击的峰在 0.08 s），卡点按起音对齐；
  ② `amix` 后面不要接 `atrim`，也不要直接接 `apad`——会吃掉 `adelay` 的前置静音，把卡点提前到文件
  开头。补镜长用第二遍：`ffmpeg -i mixed.wav -af apad=whole_dur=<秒> -t <秒>`；
  ③ `-stream_loop -1` 的输入后面接无上限的 `apad` 不会结束。
- **交付前用真实混音器量，并且带上配置。** 在临时副本上跑 `mixProject`，选项要用
  `mixOptionsFromAudioConfig(project, await loadAudioConfig(project))`——裸调 `mixProject(root, {})`
  一条 cue 都不混（日志 `sfx=0 cues`），读数全是旁白。看四样：断崖窗口 −inf（AAC 成片里是
  −80 dBFS 以下）、切镜前有底噪、首音前 100 ms 就是峰值随后衰减（淡入的话会一路上升）、
  各 stem 峰值落在梯子附近。混音里挨着旁白的击打量不准（窗口里混进字音），击打电平在原始
  stem 上量。
- **逐击在位用局部能量核对。** 每个前后有 0.15 秒净空的击打，落点后 85 ms 内的峰值要比落点前
  高 6 dB 以上。靠 `silencedetect` 数起音只适合均匀的网格，密集的键击簇会连成一片。
- **曲目衰减随旁白响度平移。** 混音器对曲目是固定 dB 衰减，换音色或换语言后旁白响度一变，
  乐器在旁白下的位置就变了（中英两版实测差 1.9 dB）。写 `bgm_attenuation_db` 时加上
  「实测旁白响度 − 定衰减那版的旁白响度」。
- 成片是单声道时（`article.md` 无 `story:`），释放段的「宽」只能靠混响和滤波。
- **旁白一变就重建。** 重写配文、换音色之后必须重跑构建脚本：`assets/audio-assets/sfx/` 里预放的 stem
  会被混音器原样混入，旧卡点不会自己更新。每镜 `visual` 逐字保留时图片不用重出，声音结构
  （断崖所在的镜、`lead_in_sec`、两条转场覆盖）也原样有效。改配文的注意事项在 `video` skill。

## 交付前自检

逐条过，有一条不过就改完再交：

1. 压迫段里有没有任何带旋律、温暖或抒情的音乐？有 → 删。
2. 有没有“紧张”“悲伤”“有氛围”这类情绪词，却没有具体声源？有 → 换成声源。
3. 每个拟音格是否都有：声源、材质、dB、声场处理、卡点？缺一 → 补。
4. 网格是否随段落加密、留白是否变短？没有 → 重排。
5. 转折处是不是断崖：收束声落下的同一帧硬切，约 0.5 秒绝对安静，第一个音满电平落下？
   出现淡出、淡入或交叉淡化 → 改。
6. 关键词三类是否齐全，是否是可直接检索的英文短语？

## On-demand material

- [英文关键词库](references/keyword-bank.md)：核心拟音 / 底噪 / 释放期乐器，检索词与生成提示词，修饰词与拼装模板。
