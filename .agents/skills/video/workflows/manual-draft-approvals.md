# 手动起草的两次 HTML 审批

当用户说「手动起草」「手动 draft」或明确安排助手逐步起草故事片时，执行本流程。自动 backlog 批处理沿用其自动生产流程。

小说改编（`kind: novel`，2026-12-07）在此基础上还有两道强制人工审批门：**脚本对照原文**（`script-review`）在**人物定妆**（`characters`）之前。每道经用户明确通过后立即盖回执 `video backlog record <项目> script-review` / `characters`——回执未盖齐时 `video make` 拒绝执行，`video backlog status` 显示待审闸门。对照表的产出与裁决标准见[项目生命周期](project-lifecycle.md)的小说改编章节。

先写分镜脚本，给各镜稳定编号，定下场景、动作、对白和旁白。文学改编照常核对底本、揭晓顺序和关键台词。此时可以规划每镜的开始和结束，但人物审批通过后才生成实际画面。

## 第一次审批 · 人物定妆

1. 为登场角色定妆并保存参考图。角色档案沿用 `character.yaml`，写明镜头间必须保持的特征，如脸型、胡须、帽子、衣色和标志道具。有台词的角色同轮登记中英文候选音色。
   **参考图必须是三视图**（正面／侧面／背面，同一个人、同一身量、同一套衣服，行列排开，纯色空背景）：一张单人像只锁得住脸，而真正让人物在片子里不漂移的是轮廓、衣着与道具——背面锁发型与肩背，侧面锁下颌与鼻梁。底稿见 `buildSheetPrompt`（`packages/draft/src/character-bible.ts`），生成命令 `video character sheet <id> <style>` 已按此出图。
2. 在项目目录生成 `review/characters-v1.html`。每个角色一张卡，嵌入定妆参考图，展示角色名、造型要点及有台词角色的候选音色。页首标明项目名、版本和「待审批」。有多套造型时，明确哪套用于哪些镜头。
3. 把 HTML 文件链接发给用户，并在本轮结束等待。用户明确通过该版后，将获批角色图的版本和文件路径登记到项目制作日志，后续首尾帧统一采用这套参考；小说改编同时盖闸门回执 `video backlog record <项目> characters`（此时对照门 `script-review` 应已先行通过并盖回执）。用户要求修改时，发布新版人物页，再等审批。

## 第二次审批 · 分镜首帧

1. 按已获批的角色定妆和分镜脚本生成首帧。**每镜一帧就够**（2026-12-11 用户要求：普通 make 用静帧，尾帧是费用项）。逐镜检查人物身份和衣饰、动作起止、人物及道具位置，以及剧情揭晓前画面里能看到什么。对于同一角色在不同镜头中可能漂移的特征，放大对照定妆图确认。只有用户明确要求生成 footage（AI take）时，才补一帧尾帧。
2. 在项目目录生成 `review/storyboard-v1.html`。每镜占一行或一个连续区块，以该镜的剧情内容为标题，并依次展示下列内容。

   - 镜号、预计时长和内容标题。
   - 旁白和对白，注明说话人及有意延后的入点。无旁白或对白时保留简明说明。
   - 分镜描述，包括景别或机位、主要动作，以及首尾可见状态。
   - 内嵌的首帧（做了尾帧时并排加尾帧），分别标注。手机窄屏可顺序堆叠。

3. 核对审批页镜数、文字和画面与当前分镜脚本、`production/shots.json` 一致。把 HTML 链接发给用户，并在本轮结束等待。用户明确通过该版后，登记获批的分镜页和帧路径，并盖回执 `video backlog record <项目> storyboard-frames`，之后才可做粗剪。用户要求修改时，更新受影响的镜头，另存新版分镜页，再等审批。

## 文件与审批记录

- 用下方生成命令套用现成人物页和分镜页模板。分镜页直接读 `production/shots.json`，人物页读取送审角色清单。
- 两份 HTML 都是可单独打开的文件。使用内联样式和 `data:image/…;base64,…` 图像数据，离线打开时图片仍须可见。HTML 内嵌图可以压缩，原图继续留在项目资产目录。交付前打开文件检查全图能显示，并核对角色卡数或镜数。
- 每次重新提交时递增文件名和页首版本号，保留用户已看过的版本。制作日志记录审批日期、获批 HTML、角色参考版本或分镜版本。生成 footage 时从获批镜头清单读取该版帧，避免误用旧帧。
- 若第二阶段的反馈改变了已获批的角色造型，先重审受影响的角色，再更新涉及该角色的分镜送审。只改分镜、旁白或画面时，复审受影响的镜头即可。

## 生成命令

从仓库根目录运行，替换项目路径、片名和版本号。生成器使用 Python 3 标准库，遇到缺图或同名输出会报错。

```bash
python3 .agents/skills/video/scripts/approval_html.py characters projects/<项目> --title '片名' --version 1
python3 .agents/skills/video/scripts/approval_html.py storyboard projects/<项目> --title '片名' --version 1
```

人物页默认读取项目的 `production/character-review.json`。从角色档案摘录该轮要审批的造型和音色，图片路径相对于项目目录。一个角色有多套造型时，按造型分别列项并注明使用范围。 `usage`、`voice_zh`、`voice_en` 可以省略。

```json
{
  "characters": [
    {
      "name": "胡养真",
      "image": "assets/characters/yuqian_hu/refs/period-cinema/v2.jpg",
      "appearance": "白须、深褐旧布袍、无檐深炭灰软布便帽",
      "usage": "书斋、密室及离场",
      "voice_zh": "MiniMax · Chinese (Mandarin)_Male_Announcer",
      "voice_en": "Edge · en-US-GuyNeural"
    }
  ]
}
```

分镜页使用镜头清单的 `brief` 作为剧情标题，`beat` 作为旁白及对白，`framing`、`entry`、`exit` 和 `generation.action` 作为描述。同镜的多句台词可在 `beat` 中用「／」分开。每镜必填 `generation.first_frame`；`generation.last_frame` 可选——只有明确要生成 footage（AI take）时才补。

两个页面的布局分别在 [人物模板](../assets/approval/characters.html)和[分镜模板](../assets/approval/storyboard.html)。`--input` 和 `--output` 可传入自定义路径。
