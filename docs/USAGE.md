# AI Video Factory — Usage

How to turn a topic into a finished 1080p video.

- **Not installed yet?** → [`docs/INSTALLATION.md`](./INSTALLATION.md)
- **You want the system design?** → [`docs/architecture.md`](./architecture.md)
- **You want the storyboard format reference?** → [`docs/schema.md`](./schema.md)

This document covers: the workflow, the human gates, editing and recovery,
audio, images, publishing, and the file layout.

> **About command blocks.** This document describes what each step does and
> why, without pasting shell transcripts. Every step names the exact command
> to run, so you can type it yourself. For copy-paste-runnable blocks and
> the offline demo, see the Quickstart in [`README.md`](../README.md).

---

## 1. The core idea

The system's whole interface is **two AI commands and one human approval**.

One LLM call writes both human-edit files at once. A human reads and
approves. One command renders the video. Everything else in this document
is detail on those three moves.

```mermaid
flowchart LR
    topic["topic"] --> draft["video draft<br/>(one LLM call)"]
    draft --> article["article.md ⭐<br/>narrative + Scenes block"]
    draft --> audio["audio-config.yaml ⭐<br/>voice / bgm / sfx / fades"]
    article --> gate{"🚪 approve<br/>storyboard"}
    audio --> gate
    gate -->|approved| make["video make"]
    gate -->|not approved| stop["refuses to render"]
    make --> preview["preview.mp4"]
    make --> final["final-mixed.mp4<br/>⭐ publishable"]
```

The two starred files are the **only** things a human edits. Every other
file in a project is derived from them.

The approval gate is not advisory. Until the storyboard is approved,
`video make` fails at the render step and prints the exact approve command.
Calling `video preview --force` bypasses it, and the bypass is recorded in
the audit trail.

---

## 2. The recommended workflow

Four commands, two human edits, one output.

```mermaid
flowchart TD
    step1["1 · video new<br/>scaffold the project"]
    step2["2 · video draft<br/>LLM writes both human-edit files"]
    edit["⭐ Human edits<br/>article.md · audio-config.yaml"]
    step3["3 · video approve storyboard<br/>🚪 the gate"]
    step4["4 · video make<br/>TTS → images → render → mix"]
    out["output/final-mixed.mp4"]

    step1 --> step2 --> edit --> step3 --> step4 --> out
```

### 2.1 Scaffold

`video new <id>` creates the project directory with its skeleton: the
storyboard template, empty asset folders, the run and checkpoint
directories, the output directory, and the workflow state file.

The project starts in the `DRAFT` state. Workflow state lives in
`state.yaml`; every tool call leaves a record under `runs/`.

`state.yaml` is also the **single consolidated progress + time file**. The
CLI updates its `progress:` block after every invocation (and `video status`
refreshes it before printing), joining what used to be spread across
`state.yaml`, `checkpoints/*.yaml`, `runs/*.yaml` and `backlog*.yaml`:

- `stages` — fine-grained state machine (`scaffold`, `draft`,
  `script-review`, `characters`, `storyboard-frames`, `approve-*`, `audio`,
  `make-zh`, `review`, `final`, `translate-en`, `vertical`, `shorts`,
  `publish-*`, …), each with `status` (`pending|in_progress|done|failed`),
  `runs`, `duration_sec`, timestamps, and `substeps` (the `make-*` journal
  steps such as `tts`, `generate-visuals`, `render-preview`, `mix`).
- `active_sec` / `by_stage` — measured machine work time (sum of top-level
  command/run durations; sub-steps are breakdown only, never double counted).
  `span_sec` is first-evidence → last-evidence and includes human idle time.
  Historical runs are backfilled once; later commands append to `invocations`.
- `approvals` (human gates), `links` (publish URLs from the backlog),
  `current` (last work command) and `invocations` (the time ledger).

`video status` prints `Time: <active> active · span <span> · current <stage>`.

### 2.2 Draft

`video draft <topic>` is the single LLM call. It writes:

- **`article.md`** — the narrative, plus a `Scenes` block that defines every
  scene's narration and visuals.
- **`audio-config.yaml`** — the voice, the BGM tag, the SFX cues, and the
  fades.

It also derives `storyboard/storyboard.yaml` (the VDSL form of the article),
so the video's length follows the audio rather than a separate guess.

Set `draft.generator_pool` in `config/llm.yaml` to choose which providers
participate in automatic drafting. The CLI picks randomly from pool members
with API keys. `--model openai` pins that provider for one run. An `LL_CONFIG`
override can replace the entire list.

**Cost ordering (2026-12-18).** `draft.author_chain` and `draft.judge_chain`
name the providers each role walks when its own fails, cheapest tier first:
a flat plan (MiniMax) → a weekly-limited plan (GLM) → pay-as-you-go
(OpenAI, Gemini). The judge never shares a provider with the author, and the
author's fallback never lands on the judge — a fallback that did would score
the author's own words. `draft.allow_paid` (off by default) gates the
pay-as-you-go tier: with it off, a run that cannot get a free tier stops
with a message instead of spending. `judge_panel.seats` names the editors of
the backlog ranking panel the same way.

`video draft` runs the audio-planning step on the fresh article
automatically. Two guardrails matter:

- `--no-audio-plan` skips that step, giving you only the article.
- An existing `audio-config.yaml` is **never** overwritten — hand edits win.
  Edit that file directly to change the plan.

If the audio-planning LLM call fails, the draft still succeeds, because
`article.md` is the primary artifact. Set the audio options in `audio-config.yaml` before making the video.

To start from your own idea rather than a blank topic, pass `--file <path>`
with a text or markdown file. The LLM treats it as a **major idea and
opinions seed**: it polishes wording, structure, and flow, but must not
change any opinion you expressed. (`--from` instead revises an existing
draft; the two are mutually exclusive.)

#### Frontmatter that changes rendering

Beyond the basics (`project`, `language`, `duration_target_sec`, `voice`),
these keys in `article.md` change what the render produces:

| Key                       | Effect                                                                  |
| ------------------------- | ----------------------------------------------------------------------- |
| `image_style`             | The preset used for scene-image briefs (`editorial`, `flat-vector`, …)  |
| `image_provider`          | Which image API `video make` uses                                       |
| `theme`                   | The storyboard theme, written by `--style`                              |
| `require_visual_approval` | When true, `video make` refuses to render until the image set is frozen |
| `captions_source`         | What the caption overlay burns in: `narration` (default) or `caption`   |
| `no_captions`             | When true, no caption overlay at all                                    |

> **The caption overlay is checked per CUE, not per scene.** A long
> narration is split into several two-line cues, so an English scene of
> 150–220 characters renders fine: the overlay shows the narration in
> sequence, and nothing is dropped. (Until 2026-11-15 the split silently
> dropped the tail of any cue that wrapped past two lines, which is what
> made the en-US films look cut short.) `captions_source: caption` burns
> the scene's short `caption:` label instead of the narration — but that
> label is ALREADY on screen as the Pillow key-info banner at the top of
> the frame, so the bottom band would repeat the top. Leave it at
> `narration`.

### 2.3 Approve

Read `article.md` — it is mirrored into `storyboard.yaml`, so what you
approve is what renders. Then `video approve storyboard --cwd <project>`.

**Completion-rate forecast.** Every quality gate (`video draft`'s article judge
per attempt, `video review`, `video qa`) and the final outputs (`video make`,
`video final`) print one shared line:
`forecast: 完播预估 ≈ X% (带宽 X±3pp) · 均看 ≈ Ns · 视频号·文学横屏基线 27−秒/20`.
The curve is the 2026-12-24 five-point fit from `docs/analytics/2026-12-24-report.md`:
completion% ≈ 27 − durationSec/20, ±3pp reading band, ≥20% target ⇒ ≤130 s budget.
Duration-driven only — it does not score topic or hook quality.

### 2.4 Make

`video make <project>` runs the whole render in one command: text-to-speech,
audio assets, scene images, the per-scene renders, and the final mix. It is
**idempotent** — a step whose output is newer than its inputs is skipped, so
re-running after an edit only re-executes what the edit affected.

Useful flags:

| Flag                                   | Effect                                                                |
| -------------------------------------- | --------------------------------------------------------------------- |
| `--dry-run`                            | Print what would run and what would be skipped, without executing     |
| `--fake`                               | Fully offline: silent placeholder audio and no AI images              |
| `--image-provider minimax\|mock\|none` | MiniMax `image-01` is the only live image backend. No model fallback. |
| `--bgm-dir <dir>`                      | Use your own BGM library instead of the mock placeholder              |
| `--sfx-dir <dir>`                      | Use your own SFX library                                              |

`--fake` is the canonical offline mode. It skips both text-to-speech
(writing silent placeholder WAVs) and real image generation. Existing
images remain visible; a scene without an image shows the theme background
and narration captions. No geometric placeholder illustration is rendered.
Pass `--image-provider mock` only when you want placeholder images.

The `routing` section of `config/llm.yaml` selects media providers, while
`models` supplies the model ID for each provider. A route's `default`
applies when no CLI option or project override selects a provider.
`fallback.<provider>` lists alternatives in order for that selection.
An `LL_CONFIG` override can replace an individual route.

- `scene_image`, `thumbnail`, and `character_sheet` handle image generation
  failures. Providers that cannot accept the supplied reference images are
  skipped. The default scene-image chain is `minimax (image-01)`.
- `shorts` checks credentials before submitting
  a paid video request. The default fallback list is empty. A submitted
  request is not retried on a different provider after an API error.
- `draft_narration` controls the provider stamped into new drafts.
  `narration` sets the default for projects without a provider and selects
  an available provider before synthesis. Synthesis retries use the same provider
  and voice.

#### Render footage in every scene

`video make-footage` is an operator-only command (cost mandate, 2026-12-11):
nothing runs it for you. `video backlog auto` always renders through the
plain `video make` — the scene stills — even when a clip is already on
disk; the auto lane never spends on footage. Call `video make-footage`
yourself when you want the clip-based render.

Run `video make-footage <project> --dry-run` to see which clip will play in
each scene. Supply `assets/video/scene_1.mp4`, `scene_2.mp4`, and so on, or
put generated clips under `assets/ai-video/` with the same names. When both
folders have a clip for a scene, `assets/video/` takes precedence.

Run `video make-footage <project>` to render with the approved storyboard's
narration and captions. This command uses footage for the opener as well
as all other scenes. It fails on missing or unreadable clips and checks clip
length again against the final narration timing before rendering. The source
clips play muted. Project approval gates apply as usual. Local renders accept
supplied clips without sidecars. Standalone validation still checks footage
provenance.

#### Resolving the project argument

Every verb that takes a project argument resolves it the same forgiving way,
in order:

1. A direct path to a project root.
2. The exact folder name under `projects/`.
3. The human topic, slugified and case- and separator-insensitive — so
   `"Harness Engineering"`, `harness_engineering`, and
   `harness-engineering` all find the same project.
4. A unique folder-name prefix.

An ambiguous prefix errors listing the candidates. A zero-match error lists
every available project.

#### What lands on disk

| Output                                | What it is                                           |
| ------------------------------------- | ---------------------------------------------------- |
| `output/preview.mp4`                  | The visual preview                                   |
| `output/preview-faststart.mp4`        | The same, with faststart metadata for streaming      |
| `output/final-mixed.mp4`              | Narration + BGM + SFX — **the publishable artifact** |
| `assets/audio/scene_*.wav`            | Per-scene text-to-speech                             |
| `assets/audio-assets/{bgm,sfx}/*.wav` | BGM and SFX assets                                   |
| `captions/<lang>.srt`                 | Subtitles                                            |
| `qa/render-report.json`               | The QA report, written on every render               |
| `qa/contact-sheet.png`                | A per-scene contact sheet for quick human review     |
| `scenes/`                             | The per-scene MP4 cache                              |

Rendering is **scene-isolated**: each scene renders to its own MP4 fragment
first, then the fragments are concatenated. Editing scene 7 re-renders only
scene 7. `video preview --draft` renders the low-quality tier (960×540 at
15fps) into a separate cache; the final output stays 1080p30.

Every render ends with a QA report summary covering duration, fps,
resolution, audio, black frames, assets, scene audio-sync, captions, and
scene boundaries. Error-level findings fail the step.

---

## Illustrated fiction

中文小说可走《酒友》的制作流程。用标准 `article.md` 的 `## Scenes` 保存分镜，配乐和发音修正仍在 `audio-config.yaml`。没有 `story` 的旧项目继续使用原有流程。完整的 24 镜样例见 [《酒友》稿件](../examples/jiuyou/article.md) 和 [配乐配置](../examples/jiuyou/audio-config.yaml)。

### 从已审稿件到成片

起稿时可在原来的 `video draft` 命令追加 `--model minimax --tts minimax-system --image-provider minimax --image-style gongbi`。起稿、审稿和其他独立步骤仍按各自的模型配置运行。先核对底本、对白、角色定妆和每个揭晓节点。小说项目沿用原有人工审核记录。

```sh
# 把名称换成实际项目目录名
film=我的故事
bin/video story "$film" --plan
```

这一步把现有分镜及场景设定交给 MiniMax 统一规划，保存 `review/story-plan.yaml`。同一份稿件再次运行会读取本地方案。可直接修订其中的 `plan`，再运行同一命令刷新 `review/story.html`。核对角色、换装点、每句引语的归属和配乐。服务端请求重试、出图及语音合成独立计量。

```sh
# 审完候选方案后应用。该步不联网，会备份 article.md
bin/video story "$film" --apply
bin/video make "$film" --dry-run
bin/video visuals "$film" --image-provider minimax
```

应用时保留稿件正文、场次、旁白及对白，改用全画幅插图，关闭历史图片和素材检索，启用画面审核。原稿变动后拒绝套用旧方案。检查 `review/story.html` 中的画面及音色分配。使用项目本地音频或曲库标签可直接试听背景音乐。审核页依赖本地素材，移动时保留目录结构。

```sh
# 画面与分镜获批后执行
bin/video approve visuals "$film"
bin/video approve storyboard --cwd "projects/$film"
bin/video make "$film"
```

制作过程中使用已保存的分镜提示和音色，跳过逐镜大模型扩写和说话人推断。双人对白直接分段合成，再用 FFmpeg 拼接。改动后可运行 `bin/video story "$film"` 本地复核，再用 `bin/video make "$film" --dry-run` 检查待生成图片、待配音段数和缓存命中。画面发生变化时重新运行 visuals 并审核。若已有稿件手写了 story，可以直接从本地复核开始，省去规划请求。

### 混合方案：按镜头选模型

`image_provider: hybrid` 让每镜自选模型：常规镜头（风景、特写、单人）走便宜的 base，同框多角色、作者标记的关键镜头、以及审核时被否决需要重画的镜头走 key。默认 base 是 `minimax`（image-01），key 是 `openai`；两者写在 `config/llm.yaml` 的 `routing.scene_image.hybrid`。

| 镜头                     | 模型            | 原因                                                       |
| ------------------------ | --------------- | ---------------------------------------------------------- |
| 常规单人镜头             | base（minimax） | 便宜，画面稳定                                             |
| 同框两个及以上角色       | key（openai）   | image-01 容易漏人                                          |
| `key_shot: true`         | key（openai）   | 作者指定的关键镜头                                         |
| 审核否决的镜头           | key（openai）   | 便宜模型已经试过，记录在 `assets/images/scene-routes.yaml` |
| `image_provider: openai` | 指定模型        | 作者逐镜指定，优先级最高                                   |

规则只有一份（`packages/make/src/scene-image-routing.ts`），出图、干跑预估表和审稿页读的是同一份，所以表里说的就是会花的钱。

- 审稿页每镜标出模型和原因（`openai · 多人同框`）。
- `video make --dry-run` 多一行 `by provider: minimax → scene_1, scene_3; openai → scene_5`。
- 换模型会改图片缓存键：改到 key 模型的镜头会重画，其余命中缓存。
- 画风漂移检查仍然有效，但只放行 base 与 key 两个模型家族；出现第三个模型照样报错。
- key 模型需要 `OPENAI_API_KEY`，缺密钥时在出图前就报错，不会先花钱再失败。
- `video visuals --reject <n>` 在混合方案下会把该镜固定到 key 模型，写入 `assets/images/scene-routes.yaml`。这个文件独立于审核回执，批准画面后不会丢失；删掉那一行即可改回 base。稿件里的 `image_provider:` 逐镜指定优先于这个文件。

定妆图（角色三视图）用 `video character sheet <id> --provider openai` 生成；角色库里的定妆图是各镜统一人脸的依据，值得用 key 模型。

### 编辑要点

- `story.art` 只写全片共有的风格和光线。镜头特有的动作和位置写入 `visual`。避免把剧情后段的身份写入全局风格。
- `story.roles.<角色>.look` 给出初始造型。`changes.scene_22` 从该场次开始替换完整造型，直到下一次变化。场次 ID 对应稿件的 `id`。沿用项目角色库时，保留原有 `cast` 和每镜 `characters` 参考图绑定。外貌文字不保证不同模型画出同一张脸。
- 每镜 `on_screen` 只写实际出画的角色，空镜填 `[]`。只露出衣袖时，可以在 `visual` 中单独写袖子的材质和颜色，避免生成人脸。
- `speakers` 按引号顺序填角色 ID。旁白引用填 `narrator`，无引语填 `[]`。角色的 `voice` 与旁白使用同一 TTS 服务。调整某镜的说话人会重做该镜的全部配音段。
- `pauses` 中的 `after` 必须唯一匹配一段朗读文字，`seconds` 是停顿秒数。镜尾停顿用 `hold_after_sec`。显式传入 `--voice-cast off` 时按整镜旁白合成，跳过分段和段间停顿。
- `review/story.json` 是本地制作清单，含每段文本、声线和基础画面提示。字符数按替换前文本统计，平台账单另计。关注同音字、量词和姓氏，特别是《酒友》的“四十多石”。示例的朗读替换仍需复听。

### 离线检查

```sh
bin/video story examples/jiuyou
bin/video make examples/jiuyou --dry-run
```

示例会列出 24 镜、34 个语音段、3 个声部。完整演练请在独立的 `video new` 项目中复制示例两份文件，使用 `--image-provider mock` 生成测试图并审核，在 make 上同时使用 `--fake --image-provider mock`。模拟音频是短静音，只检验管线，不代表实际成片时长。样例保留故事和换装规则，重新出图会产生新画面，不会复刻现有成片。

## 3. The human gates

Gates are workflow state, not a chat-style "please confirm".

| Gate       | Command                    | What it blocks                                                                                                    |
| ---------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Storyboard | `video approve storyboard` | `video preview` and `video make`'s render step refuse without it (`--force` bypasses, and the bypass is recorded) |
| Review     | `video approve review`     | `video final` refuses without it                                                                                  |
| Final      | `video final` (QA gate)    | Error-level QA findings block the export (`--force` bypasses, and the bypass is recorded)                         |

There is also a **stage guard**: generator verbs (`research`, `script`,
`storyboard`, `audio`, `motion`) refuse to overwrite a human-approved stage
or a `FINAL_APPROVED` project without `--force`, which prints as a warning.

The typical iteration loop:

```mermaid
flowchart LR
    editA["edit article.md"] --> approve["approve storyboard"]
    approve --> make["video make"]
    editB["edit audio-config.yaml"] --> make
    editC["edit storyboard.yaml"] --> make
    make --> result["only the affected steps re-execute"]
```

Editing the narrative re-runs text-to-speech and the render. Editing only
the audio configuration re-runs the audio assets and the mix. Editing one
scene's component re-runs only that scene's render, because the scene cache
reuses every other fragment.

`video make`'s publishable artifact is `final-mixed.mp4`. Projects on the
full agent pipeline end with `video final`, behind the QA and review gates.

---

## 4. The scene-level loop

Edit one scene in the storyboard and run `video preview`. Per-scene caching reuses unchanged scene renders. Scene version records remain with the project.

### 4.2 Recovery

| Command                          | Effect                                                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video resume`                   | Make-flow projects re-run the idempotent pipeline; CLI-flow projects print the state and the exact next command                                                       |
| `video rollback <checkpoint-id>` | Validates the id, marks downstream checkpoints invalidated, lands at `DRAFT` or the target stage. Never overwrites artifacts — edit the storyboard to restore content |
| `video reset [stage] [--force]`  | Rewind. Marks the target checkpoint invalidated instead of faking an approval                                                                                         |

### 4.3 About hand-editing `storyboard.yaml`

`storyboard.yaml` is the timeline derived from `article.md`. Make writes
the resolved durations after measuring narration audio. To hold a shot
longer, set its `duration` in `storyboard/overrides.yaml` under its scene ID.
A hand-edited duration in `storyboard.yaml` is also imported on the next
make. The requested duration is a minimum. A scene can extend to fit its
narration or authored motion, and the next scene's audio and captions start
at the resolved boundary.

Use `article.md` for script edits and `storyboard/overrides.yaml` for
authored timeline settings. For example:

```yaml
schema: storyboard-overrides/1
scenes:
  scene-01:
    duration: 12
```

---

## 5. The storyboard and VDSL format

The schema accepts versions `0.1` and `0.2`; all 0.2 fields are optional and
both validate. The authoritative reference is
[`docs/schema.md`](./schema.md) — the implementation is zod in strict mode,
so unknown keys are rejected everywhere and validation errors carry YAML
line numbers.

Durations are in **seconds**; the compiler converts them to frames by
rounding the product of duration and frame rate.

### 5.1 The shape of a storyboard

A storyboard is a project block, an optional style block, an optional asset
manifest, and a list of scenes. Each scene carries an id, a duration, its
narration, its visual, its animations, its caption settings, and its
transitions.

The full annotated example lives in [`docs/schema.md`](./schema.md). The
rules that bite most often:

- `schema_version` must be `0.1` or `0.2` (defaults to `0.2` when omitted).
- Scene ids must be unique. Each scene needs a positive `duration` and a
  registered visual component.
- Components must be in the registry, and their props must pass that
  component's own schema.
- The narration audio file must exist and must not exceed the scene
  duration (with 0.05 s tolerance). `video preview` and `video make` sync
  durations to the measured audio before validating, so run one of them
  first.
- Captions must wrap to at most three lines of 24 CJK units — the bottom
  safe area.
- Timeline animations must fit inside the scene: start plus duration must
  not exceed the scene's own duration.
- LLM synonyms are coerced before validation (`wipe` becomes `draw`,
  `hand-drawn` becomes `canvas`, `dissolve` becomes `fade`). Truly unknown
  values fail loudly.

### 5.2 Renderer families

| `visual.renderer` | Components                     | Notes                                    |
| ----------------- | ------------------------------ | ---------------------------------------- |
| `remotion`        | Any classic registry component | The default                              |
| `canvas`          | `DoodleScene`                  | Hand-drawn ink, seeded wobble, beat-sync |

Unwired renderer and component combinations fail loudly at render time.

### 5.3 Themes

`style.theme` selects one of nine built-in colour palettes. The default is
**`paper-light`**. Unknown or missing values also fall back to
`paper-light`, so a render never crashes on a typo — and `video validate`
surfaces a hint when an unknown name appears.

Set it with `--style <name>` on `video draft`, or write it directly into
the `style:` block. The available themes are listed below.

<!-- BEGIN: theme-table (generated by `pnpm run docs:commands` — do not edit) -->

| `style.theme`      | Background   | Accent         | Mood / best for                                                              |
| ------------------ | ------------ | -------------- | ---------------------------------------------------------------------------- |
| `paper-light`      | warm paper   | orange         | **default (v0.4.3)** — hand-drawn / bright office / pairs with `DoodleScene` |
| `dark-tech`        | deep navy    | blue           | tech explainers (default prior to v0.4.3)                                    |
| `ocean-deep`       | calm teal    | teal           | calm/technical, monitoring topics                                            |
| `dusk-warm`        | plum         | coral          | story-led, soft brand                                                        |
| `forest-moss`      | emerald      | lime           | sustainability / outdoor / botanical                                         |
| `sunset-pop`       | near-black   | yellow         | energetic consumer / entertainment                                           |
| `terminal-vintage` | CRT phosphor | phosphor green | dev tutorials, retro/hacker nostalgia (JetBrains Mono throughout)            |
| `paper-cream`      | beige        | burnt orange   | product / food / family-friendly                                             |
| `ai-red`           | player dark  | red `#FF0000`  | creator/playback feel — pairs with the `channel-banner` intro gradient       |

<!-- END: theme-table -->

The full palette table is in [`docs/schema.md`](./schema.md).

---

## 6. Voice, subtitles, and audio

### 6.1 Everything is subsumed into `video make`

The recommended path has no separate audio step. `video make` synthesizes
narration, resolves the BGM and SFX cues, writes the subtitles, and mixes
everything into `final-mixed.mp4`.

### 6.2 Inter-sentence pauses

Set `pause_between_sentences_sec` in `audio-config.yaml` to insert a pause
between sentences. The value is part of the text-to-speech cache key, so
changing it re-synthesizes the affected scenes rather than serving stale
audio.

### 6.3 Voice selection

The `voice:` key in `audio-config.yaml` names the voice, and
`tts_provider:` names the backend:

| Provider           | What `voice:` means                                 | Requirements                                                                                      | Speed                                                       |
| ------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `voicebox`         | A Voicebox profile name or id                       | A local voicebox-server (`VOICEBOX_URL`, default `127.0.0.1:17493`)                               | Qwen3-TTS, roughly 7× slower than realtime on Apple Silicon |
| `minimax`          | A MiniMax `voice_setting.voice_id`                  | `MINIMAX_API_KEY`. Voice cloning needs a pay-as-you-go key — Token Plan keys fail with error 2061 | Roughly 2.5× faster than realtime                           |
| `gemini`           | A Gemini TTS voice name, such as `Charon` or `Kore` | `GEMINI_API_KEY`                                                                                  | Hosted; one request per scene                               |
| omitted, or `edge` | An Edge TTS voice id, such as `zh-CN-YunjianNeural` | None — the free Edge endpoint                                                                     | Roughly realtime                                            |

Edge TTS is the default because it needs no key and no local service.

### 6.4 Narrating with a cloned voice (Voicebox)

Set `tts_provider: voicebox` in the article's frontmatter and point
`voice:` at a Voicebox voice profile. The provider talks to a local
voicebox-server, polls the async job, and writes the returned WAV; the
duration sync then rewrites scene lengths to the measured audio.

Qwen3-TTS 1.7B on Apple Silicon synthesizes roughly 7× slower than realtime.
Budget about 20 minutes of machine time per 180 seconds of narration — paid
once per narration edit, because the cache is namespaced by provider.

### 6.5 BGM and SFX

The tag in `audio-config.yaml` (`bgm: calm`, `sfx: {scene_1: whoosh}`)
resolves to a file of that name in the `--bgm-dir` or `--sfx-dir` you passed
— exact name first, then any `.wav` whose name contains the tag.

Without those flags, the audio-assets step writes a one-second **silent
mock placeholder**. The mix machinery still runs — you are just ducking
silence. With the flags, real audio lands in `assets/audio-assets/` and the
mix layers it under the narration, ducked by roughly 18 dB. A sibling
`.license.txt` file is recorded on the make report so provenance stays
visible. A missing tag fails the audio-assets step readably: add the file
or drop the cue.

BGM has no provider service. Tags resolve against the curated library in
`assets/bgm/`, which `music.json` indexes with measured duration, loudness,
dynamic range, and scenario notes. A project-local `assets/audio-assets/bgm/`
shadows the workspace library.

**SFX source and timing.** With no `--sfx-dir`, an SFX tag is rendered
locally by [earshot](https://github.com/Leonxlnx/earshot) when its CLI is
installed (`$EARSHOT_BIN`, `~/.venvs/earshot/bin/earshot`, or `earshot` on
PATH; set `EARSHOT_BIN=""` to disable it), else generated through Cloudflare
ElevenLabs when Cloudflare credentials are set, else a silent mock
placeholder. `sfx_prompts` feeds the tag's request words verbatim
(`sfx_prompts: { whoosh: "a whoosh for a transition, fast, wide" }`).
`sfx_lead_sec` starts every cue that many seconds before its scene's narration
so a transition lands on the cut instead of under the first word
(`null`/omitted = 0). `--bgm-dir`/`--sfx-dir` still wins over generation.

**Master loudness.** The mixed programme is normalized to -14 LUFS integrated
(true peak -1 dBTP) by default — YouTube's reference level, shared by Bilibili
and WeChat. Normalization is two-pass linear: the mixer measures the mixed
WAV with ffmpeg's `loudnorm`, then applies one gain for the whole programme so
the dynamics stay as mixed. A silent mix measures -inf and skips normalization.
Override the target in `audio-config.yaml` with `loudness_target_lufs: -16`
(or `null` to disable; the `video mix` output line prints the level applied).

> **Legacy: `audio-assets/mix.yaml`.** In v0.3.5 the mix was configured by
> `audio-assets/mix.yaml` (`bgm:`, `sfx:`, `bgm_fade_in_sec:`,
> `bgm_fade_out_sec:`). The pipeline has never written that file since
> `audio-config.yaml` became the human-edit file, so the mixer now reads it
> as a **fallback only** — it fills the gaps `audio-config.yaml` leaves and
> prints a warning when it does. **Migration:** copy those four keys into
> `audio-config.yaml` (same names) and delete the file. A project that keeps
> it keeps mixing the way it did.

---

## 7. Images and visual guardrails (v0.8)

### 7.1 Content-keyed images and the impact table

Every `assets/images/scene_N.jpg` carries a `scene_N.cache.json` sidecar
hashing its inputs — the scene's visual line, the image style, the provider,
and the geometry. Change any of them and the stale image is deleted and
regenerated on the next `video make`. Before v0.8 an edited visual line never
reached the picture, because the cache keyed on file existence. Images that
predate the sidecar are _adopted_ — kept and keyed — so upgrading never
re-spends.

The render has the same property one level up. Each scene's cached MP4 keys
on the scene's own content digest, so regenerating a scene image invalidates
that scene's cached video automatically. The dry-run impact table and the
render compute that digest through the same helper, so they cannot disagree
about what will re-render.

Preview the blast radius before spending, with `video make <project>
--dry-run`. The table reports how many images regenerate, how many are
cached, how many scenes will render, and which ones — plus any storyboard
drift, where the article's narration changed while the id-keyed sync kept
the old storyboard text.

### 7.2 Keyframe review (opt-in gate)

Add `require_visual_approval: true` to the article's frontmatter to arm the
image review loop:

| Command                                               | Effect                                        |
| ----------------------------------------------------- | --------------------------------------------- |
| `video visuals <project>`                             | Generate the scene images and a contact sheet |
| `video visuals <project> --reject <n> --reason "..."` | Force-regenerate one scene                    |
| `video approve visuals <project>`                     | Freeze the set                                |
| `video make <project>`                                | Renders only if the set still matches         |

`video visuals` writes `assets/images/contact-sheet.png` — one labeled grid
of every scene image, with numbered badges and captions. `video approve
visuals` records per-scene hashes in `checkpoints/visuals.yaml`. Once armed,
`video make` refuses to render while the checkpoint is missing or stale,
naming the offending scenes.

The workflow stage machine is untouched; the gate is a checkpoint record.

---

## 8. The character bible

The **角色圣经** is the cross-film character store: a workspace-level
directory of characters, their identity anchors, and their reviewed
reference sheets. It lives at the workspace root, in `assets/characters/`,
not inside a project — the point of a bible is that it is shared across
films.

Each character holds a `character.yaml` — name, identity, appearance
variants, and reference records — plus a `refs/<style>/<version>.jpg`
directory of reference sheets, one per art style.

| Command                                                      | Effect                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------- |
| `video character list`                                       | Every character and its sheets                                |
| `video character sheet <id> <style>`                         | Generate a **candidate** sheet                                |
| `video character approve <id> <style> <version> --by <name>` | Promote a candidate to the **正式角色参考** for its art style |

`sheet` builds its prompt straight from the profile's 关键视觉锚点 — no LLM
in the loop. A reference sheet has to be a faithful rendering of the
anchors, and an expander that "improved" the description would defeat the
point: the sheet is the thing the anchors are checked against. Use
`--provider mock` to generate offline.

`approve` is a deliberate, recorded act. It stamps who reviewed the sheet
and when, and it supersedes the previous official sheet for that art style
rather than overwriting it — the old sheet stays on disk. An approval is
refused if the sheet's image is missing: an approval of a missing image
makes the official asset unusable, and the gap would only show up much
later, in a generated frame. `--by <name>` is required — an approval without
a reviewer is not a review.

Sheets are never overwritten. A new sheet takes the next free `vN` label
for that style.

### 8.1 How a scene uses the bible

The image model takes no reference image, so the **关键视觉锚点** text _is_
the consistency mechanism. A scene that cites a character carries that
character's anchors into its image prompt, and the same resolved anchors
feed the prompt's cache key — so an edited anchor invalidates the cached
scene rather than silently replaying the old picture.

A character with no profile contributes nothing. That is not an error: a
scene may name someone who has no 角色档案 yet.

**谁出镜就绑谁，画面对没写人也要绑。** A scene binds its characters in
the `characters:` list of its scene block (`[{id: yellow_dog}, {id:
hubby_husband}]`), and the approved sheet rides along as the reference.
A scene whose NARRATION puts someone on stage but whose `visual:` line
only lists objects is the dangerous case: the model has no reference, so
it invents a person — and invents them from its own defaults, not from
the bible. Measured 2026-12-20《黄狗回忆录》: scene 20 ("她把额前一撮
乱发掖好") had no binding, and the frame came back with an invented East
Asian woman in a Chinese interior, in a 1906 New York film. Bind the
character, even when the picture line does not mention them.

---

## 9. Branding and marketing

`brand.yaml` at the workspace root is a checked-in human-decision file: the
channel name and icon. The orchestrator respects it, and generation runs
deterministically off the resolved config. It ships with a default — "AI
视频工厂" and a placeholder icon.

The icon is the corner watermark on EVERY scene, so it must have a
**transparent background** — an opaque square would sit in the corner of
every frame. The shipped icon is an RGBA PNG with the teal background
removed; if you replace it, run `python3 scripts/make-brand-icon-transparent.py`
to cut the background out again (it fits the gradient, then un-mixes the
edge pixels so no fringe survives). `packages/video-renderer/src/brand-icon-alpha.test.ts`
fails the build if the icon loses its alpha channel.

**Brand signature.** `style.brand.signature` (or the workspace `brand.yaml`)
picks the film's opening/closing motion — used ONLY on the head and tail
frames, never between scenes, and replacing the plain black edge fade:

| value            | opening                                                          | closing                                                          |
| ---------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| `ink-seal`       | ink drop blooms the first frame out of ink black                 | cinnabar seal stamps, then paper absorbs the picture edge-inward |
| `page-fold`      | book leaf (with seal) swings open on the left spine              | the leaf swings shut over the last frame                         |
| `cinnabar-sweep` | ragged dry-brush cinnabar stroke wipes the paper away left→right | the stroke wipes back and closes four cinnabar corner brackets   |

Each act runs 1.4 s at any fps (`SIGNATURE_DURATION_SEC`). The cinnabar seal
carries either the brand icon's alpha silhouette (`signature_seal: icon` —
a 白文印, matching the corner watermark) or a glyph (`signature_seal: glyph`,
`signature_glyph: "志"`, defaulting to the first CJK character of
`brand.name`). Omitted `signature` = the old black edge fade. Rendering is
deterministic SVG/CSS — no new assets.

Named BGM tracks come from the curated library in `assets/bgm/`, which
`music.json` indexes with measured duration, loudness, dynamic range, and
scenario notes.

---

## 10. The optional AI workflow

The AI commands use MiniMax and GLM-compatible APIs. They are optional for
the local render path — everything in sections 2 through 4 works without
them.

Set credentials in the shell environment; never commit them to the
repository.

### 10.1 Provider fallback

Each AI command falls back to the configured secondary provider on quota and
rate-limit errors — HTTP 429, 402, or 403, or a body containing
`insufficient_balance` or `quota_exceeded`. The provider that actually
served is recorded in `runs/<run-id>.yaml`, so you can audit whether the
fallback fired.

Override the routing per command with `--model <provider>`, or globally via
the `LL_CONFIG` YAML file. The routing and every model id live in
[`config/llm.yaml`](../config/llm.yaml) — the single place to change a
model; `LL_CONFIG` points at a file that overrides only the keys it names.

### 10.1.1 Cross-model judging

A scorer must not grade its own work. Since 2026-10-26 the judge slots come
from the `review` role and a pairing rule flips the judge off the generator
when the two collide (with two providers they always can): `video draft`
generates on glm and judges on minimax by default; `video review` grades the
storyboard on the `review` role, never on the storyboard generator. Override
the judge with `--judge-model <provider>` on `video draft`. Judge provenance
is recorded everywhere: `judge_model:` in `article-review.yaml`, `provider:`
in every review run record, and `generation_model:` / `judge_model:` in
`evals/report.yaml` (set `--gen` on `video prompts eval` to split generation
from judging there).

### 10.2 The agent question protocol

`video-ask/1` is the protocol for asking a human a question from inside an
agent harness. When a harness can prompt the user — OpenCode, pi, Claude
Code, and similar — the draft command asks its clarifying questions there
instead of guessing.

The rules:

- At most four questions per call, and the recommended option goes first,
  labeled.
- Two batches maximum, so a long answer does not turn into an
  interrogation.
- The agent never auto-approves a human gate. It surfaces the artifact and
  asks.
- `--ask` forces the protocol even when no harness is detected;
  `--no-ask` never asks and accepts the defaults.

Questions cover the article's audience, language, duration, image style,
image provider, theme, BGM, and voice. `video ask` shows the current
question set.

### 10.3 Authoring and review

`video draft` runs authoring and audio planning. `video make` synthesizes narration and renders the film. Use `video review`, `video qa`, or `video validate` for focused checks. Apply an existing review with `video draft --from-review <project>`.

---

## 11. Publishing

Publishing metadata is not part of `video make`; invoke it separately.

| Command                     | Output                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video youtube <project>`   | The YouTube package: title, description, chapters VTT, thumbnail prompt, Shorts hook                                                                                                                                                                                                                                                                                                                  |
| `video thumbnail <project>` | Generates a 1280×720 thumbnail with MiniMax `image-01`. Use `--provider mock` for an offline placeholder.                                                                                                                                                                                                                                                                                             |
| `video shorts <project>`    | A vertical 9:16 clip from `final-mixed.mp4`; portrait masters stay intact, landscape masters use a blurred inset so the full frame remains visible; `--provider minimax\|minimax-h3\|minimax-h3-lite` generates an AI clip from the thumbnail + shorts hook (H3 flagship is the model that held the film style in the 2026-12-03 probes); `--upload` publishes the clip to YouTube as a private Short |
| `video bilibili <project>`  | The Bilibili package: title, 简介, tags, suggested 分区, cover brief, and a manual upload checklist                                                                                                                                                                                                                                                                                                   |
| `video douyin <project>`    | The 抖音 package: title, 文案, 话题, cover brief, a vertical 9:16 cut of the film, and a manual upload checklist; `--upload` publishes through the official API                                                                                                                                                                                                                                       |

`video youtube` prefers `article.md` and derives the title, hook, sections,
and chapter timings from it. It falls back to the older `research.md` +
`script.md` + `storyboard.yaml` triple when `article.md` is absent.

Bilibili has no public video-upload API for third-party tools, so
`video bilibili` is packaging only — it produces the metadata and a
checklist, and a human does the upload. One decision worth knowing:
`suggested_category` is a 分区 _name_, not a numeric id. A wrong numeric id
does not error — it files the video into an unrelated section, and nobody
notices until after publishing. A name you can check against the dropdown
fails loudly instead.

Use `video youtube <project> --upload` to upload the prepared video.
For initial consent and recurring uploads, see [YouTube authorization](#youtube-authorization).

`video douyin` publishes to 抖音 (Douyin), which is vertical: the command
cuts the 16:9 master into 1080×1920 before it uploads. Two cut modes —
`inset` (default) keeps the WHOLE frame, blurred backdrop behind it, so the
title cards and captions stay readable; `crop` fills the screen but throws
away ~43% of the width. Douyin HAS an official publishing API (开放平台 →
内容发布), so `--upload` is a real publish — it needs an approved app:
`client_key`/`client_secret` in `~/.config/secrets/douyin-client-secret.json`
and `DOUYIN_ACCESS_TOKEN` in `~/.config/secrets/ai.env`. Without them the
command stops at the packaging and writes the manual checklist instead.

### YouTube authorization

**For unattended uploads over several months**, check the publishing status of
the uploader’s OAuth project in [Google Auth Platform → Audience](https://console.cloud.google.com/auth/audience).
An External app in Testing receives refresh tokens that expire after seven days
when requesting YouTube upload access. For ongoing use, switch the app to
**In production**, then run `video youtube --auth` and approve the target channel.
Save the new `YOUTUBE_REFRESH_TOKEN` in `~/.config/secrets/ai.env` and reload
the environment used by the uploader or scheduled job.

The uploader uses the saved refresh token to obtain an access token for each
upload. Production tokens can remain valid for months. Google can invalidate
them earlier, including when the user revokes access or a token goes unused for
six months. If Google reports that the token has expired or been revoked
(`invalid_grant`), authorize again and replace the saved token.
[Google’s refresh token expiration rules](https://developers.google.com/identity/protocols/oauth2#expiration)

**To allow more time to click Allow**, set the local callback timeout in whole
minutes. The default is 30 minutes.

```bash
video youtube --auth --auth-wait-minutes 43200    # 30 days
video youtube --auth --auth-wait-minutes 259200   # 180 days
```

Keep the CLI process running until consent completes. Google may ask you to
sign in again during a long wait. This option controls only how long the local
process listens for the callback. Google sets the token lifetime separately.

### Headless mode (`VIDEO_HEADLESS=1`)

`video youtube --auth` opens Google's consent page. With `VIDEO_HEADLESS=1`, it prints the consent URL for you to open.

The test suite sets this globally, so `pnpm test` never opens a browser
on your screen.

---

## 12. Project layout and provenance

```text
projects/<slug>/
├── project.yaml                     project metadata
├── article.md                       ⭐ human edits: narrative + Scenes block
├── audio-config.yaml                ⭐ human edits: voice / bgm / sfx / fades
├── storyboard/storyboard.yaml       derived from article.md; per-scene duration re-measured after TTS
├── vdsl/vdsl.yaml                   normalized compiled VDSL (deterministic)
├── state.yaml                       workflow state machine + consolidated progress/time ledger
├── checkpoints/<stage>.yaml         human-gate audit trail
├── checkpoints/visuals.yaml         approved image set, when the v0.8 gate is armed
├── runs/<run-id>.yaml               per-LLM and per-tool run records
├── scenes/                          per-scene MP4 cache (content-hash keyed)
├── scenes-draft/                    low-quality draft cache (960×540@15)
├── qa/
│   ├── render-report.json           QA report, written on every render
│   └── contact-sheet.png            per-scene contact sheet
├── assets/
│   ├── audio/scene_*.wav            per-scene TTS
│   ├── audio-assets/{bgm,sfx}/      BGM and SFX assets
│   ├── images/scene_N.jpg           scene image + its input-key sidecar
│   └── images/contact-sheet.png     the v0.8 review grid
├── captions/<lang>.srt              subtitles
├── youtube/                         the publishing package
├── bilibili/                        the Bilibili package and upload checklist
├── douyin/                          the 抖音 package, the vertical 9:16 cut, and the upload checklist
└── output/
    ├── preview.mp4
    ├── preview-faststart.mp4
    └── final-mixed.mp4              ⭐ publishable artifact
```

The starred files are the two human-edit files; everything else is derived.

Each `runs/<run-id>.yaml` entry carries the provider, the model, token counts
for input and output, the prompt hash, the estimated cost in USD, references
to the input and output files, and an ISO timestamp.

**Never** commit API keys, `.env` files, private source material, tokens, or
cookies.

---

## 13. Troubleshooting

### A translation hangs, or comes back with reasoning instead of an article

`video translate` turns the model's hidden reasoning OFF and puts a
wall-clock and token ceiling on every call it makes: 4 minutes and
24 000 tokens per call. Translation is a transformation — the structure,
the scene order and the field set all come from the source article, so
there is nothing for the model to plan, and a reasoning model plans
anyway at a price. Measured on a 24.8 KB article (2026-11-27): with
reasoning on, one call cost 14 581 reasoning tokens and 181 s and the
translation ran 15+ minutes; with it off, zero reasoning tokens and 92 s
for the whole thing.

So a translation that now fails inside four minutes is telling you
something real. Read the run record — `l10n/<lang>/runs/translate-*.yaml`
— and check `telemetry.reasoning_tokens`:

- **non-zero** → the provider ignored the switch. The command prints the
  count per call; a provider that honours it prints nothing.
- **zero, and the error says the answer came back empty** → the model
  spent its whole output budget thinking. The error names this case
  explicitly ("the model spent its whole output budget on reasoning"),
  because it is not a malformed article and reading it as one sends you
  hunting for a template bug that isn't there.
- **the call times out** → the article is large enough that even a
  direct answer does not fit in four minutes. Split it, or raise the
  ceiling in `packages/draft/src/translate-article.ts` (TRANSLATE_CALL).

`video translate` prints every model call as it happens — the stage, the
wall clock, the tokens — and writes a run record when it finishes.

### `video make` reports that the storyboard is not approved

The render step is gated. Read `article.md` (mirrored into
`storyboard.yaml`), then approve it with `video approve storyboard --cwd
<project>`. The error message prints the exact command to run.

### `video make` complains about missing files

`video make` needs both `article.md` and `audio-config.yaml` in the project
directory. The error surfaces a hint for each missing file. If
`article.md` is missing, run `video draft <topic>` — it writes both files
in one go. If only `audio-config.yaml` is missing, create it with the voice and audio settings for the project.

### `video final` is blocked by the QA gate

The QA report holds error-level findings. Read `qa/render-report.json` for
the details; the gate names the offending checks. Fix the underlying issue
and re-run, or pass `--force` — the bypass is recorded in the audit trail.

### The article's scene narrations are empty

The `Scenes` block in `article.md` carries each scene's narration. An
empty narration means the block is missing or a scene has a blank `text`
field. Re-run `video draft` to regenerate it, or fill it in by hand.

### The caption overlay fails validation on English content

An en-US scene that the overlay refuses is a cue that wrapped past two
lines. Since 2026-11-15 the cue builder splits the tail into another cue
instead of dropping it, so this should not happen; if it does, the scene's
narration is longer than the scene's spoken window allows — shorten the
narration or lengthen the scene. See [section 2.2](#22-draft).

### Edge TTS fails

Edge TTS needs outbound network access to Microsoft's free endpoint. If the
network is blocked, use the fully offline route: `--fake` for silent
placeholder audio, or switch the provider with `tts_provider:` in the
article's frontmatter.

### The video freezes on a still frame

The scene's `duration:` is shorter than its audio. `video make` re-measures
durations after text-to-speech and rewrites the storyboard, so re-run
`video make` rather than hand-editing the duration.

### The narration runs longer than the video

This is the audio-driven-duration behavior. The container advertises the
longer audio while the video stream ends early, and the last frames play as
a frozen final frame. The audio-mix step reads the scene list from the
storyboard — the authority on which scenes exist and in what order — so a
re-draft that shrinks the video cannot leave stale audio behind. If it
happens, re-run `video make` after the re-draft.

### Validation reports a missing asset

Paths such as `assets/audio/scene_01.wav` are relative to the **project
root**, not the directory holding the YAML file. Check the path, and run
`video validate` with the project root as the `--root` argument.

---

## 14. Verifying the whole thing

`pnpm run acceptance` performs the §62.4 audit on the benchmark project — a
39-second Chinese explainer about AI chain-of-thought. The audit checks file
format, runtime, and provenance without an AI in the loop, and it renders
video, so it needs FFmpeg and ffprobe.

A successful run ends with all eleven checks passing.

Three complete example projects live under `examples/`, exercising the full
capability set with no API keys required. They are deterministic, so they
double as fixtures:

| Example                        | Length | What it exercises                                                                                                                   |
| ------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `examples/mcp-explainer`       | 45 s   | The full pipeline: diagram draw-on, explicit animations, hand-drawn canvas, duration sync, scene versioning, the QA report and gate |
| `examples/ai-concept`          | 60 s   | Hand-drawn canvas and beat-sync on a 100 BPM grid                                                                                   |
| `examples/devops-architecture` | 90 s   | Diagrams, cut and fade transitions, timeline choreography                                                                           |

Each example's `README.md` documents the scenes — which component family
pairs with which pipeline feature. The committed integration tests run this
exact sequence against a temp project, so the examples cannot drift from the
code without the tests failing.

---

## 15. The idea backlog

Topics worth filming go into the backlog store — a SQLite database at
`data/factory.db` — and two generated exports at the repo root: `backlog.yaml`
holds only the open entries (`proposed`, `idea`, `drafting` — the active
queue), while `backlog-archive.yaml` holds the terminal ones (`drafted`,
`dropped`). The database is the source of truth and keeps every entry; both
files are rewritten from it on every save, and a hand edit to either file is
not a change to the store. Everything else (scores, hit rates) is derived at
read time and never written back.

```bash
video backlog add "为什么停火线能冻结几十年" --note "监督机制+利益冻结" --anchor "板门店停战协议
video backlog add "《毛大福》" --kind novel   # fiction adaptation — two human approval gates
video backlog list                  # sorted, dropped hidden
video backlog html                  # backlog.html — the open ideas in the judge's order
video backlog record <id-or-project> script-review characters   # stamp novel-gate receipts after each human approval
video backlog harvest               # LLM extracts candidates from docs/plans + learnings → proposed
video backlog stats                 # which idea sources become published videos
video backlog schedule --install    # weekly launchd auto-harvest (VIDEO_ASK=off)
video backlog sync                  # push backlog.yaml (open) + backlog-archive.yaml (archive)
video draft --from-backlog <id>     # pick: draft the idea, stamp it drafted, link the project
```

The lifecycle is `proposed → idea → drafting → drafted | dropped`, guarded by
the store. `add` and `harvest` run an overlap preflight — keywords from the
topic, anchors and content (stopword-filtered) are scanned against every
`projects/<id>/article.md`; a verdict needs two matching keywords in one
article or a single anchor/distinctive term. On `add` the hit blocks until
`--force`; on `harvest` the hit is advisory — it lands in the proposed
entry's note and the `approve` step decides. A `draft --from-backlog` run
stamps the entry `drafting` before the paid call and `drafted` (with the
project backlink) on success; a failure or the ask gate's exit 2 reverts the
stamp, and `video backlog reset <id>` recovers a crash left mid-draft. An
entry's optional long `content` (a brainstorm or research dump, no size cap)
is handed to the drafter as context alongside the topic. An entry's optional
`duration` (`video backlog add --duration <seconds>`) is the draft target for
a work to be adapted whole — a short story — so `video draft --from-backlog`
and the auto-producer draft it at that length instead of the drafter's
360-second default; an explicit `--duration` on the command line still wins.

The store is the source of truth for `backlog status`: every pipeline
operation (`make`, `translate`, the bilibili publish, the judge) stamps a
stage receipt into the database and pushes its exports to the Cloudflare data
API (`DATA_API_TOKEN`, same endpoint as `pnpm data:sync`). A deleted
`projects/<id>/` directory is not re-derived from disk — the record stands,
and `backlog status` names the recovery instead of advising a make that
cannot run. `video backlog sync` pushes the store by hand; without
`DATA_API_TOKEN` the push is skipped, never a failure. `video db push`
pushes the database's rows to the data API's _factory mirror_ — the D1
copy the website's admin backlog tab reads (the mirror lives in the
website repo, `services/data-api`). The mirror's manifest decides the
shape: the CLI exports exactly the manifest's tables and columns, and the
import replaces each one. It needs `DATA_API_TOKEN` (write scope);
without it the push fails instead of skipping — a silent skip would tell
the website the mirror is fresh when it is not.

If the database is lost, `video db restore <export>` rebuilds it from a
backup (`video db export --jsonl` writes one line per row; `--sqlite` writes
a byte copy). A missing or broken database is an error, not an empty store:
the ideas live in the backup channel, not in an empty table.

### Novel adaptations: two human approval gates (2026-12-07)

A fiction adaptation (`kind: novel`) stops twice for human approval before
any paid production — the beat-by-beat script-vs-original comparison
(`script-review`) first, then the character designs (`characters`). Each
gate is stamped by hand once the user approves: `video backlog record
<id-or-project> script-review` / `… characters`. `backlog status` lists both
gates for a novel entry with the pending one as the continue command;
`video make` refuses to run while a receipt is missing (exit 2, nothing
spent); the auto-producer drafts a novel entry and parks it
(awaiting-approval) instead of rendering and publishing unattended.

A film produced outside the backlog (an ad-hoc session that never went
through `--from-backlog`) is reconciled into the store the same way:
`video backlog record <id> --project <slug> --status drafted` links the entry
to the project on disk and marks it produced — the project directory must
exist, and only an open entry may be reconciled.

Design: [`docs/plans/2026-11-18-backlog-feature-design.md`](./plans/2026-11-18-backlog-feature-design.md).

### Harvest: from documents, and from demand

`video backlog harvest` runs two passes, and both land as `proposed` — a
human still approves every idea.

**The document pass** reads each candidate document and extracts the
topics it can support. When an analytics report exists, the channel's own
numbers ride along in the prompt: the document still decides what is
possible, but the evidence decides the ORDER of the candidates and what
their `why` says. The report's supply table never reaches the prompt.

**The demand pass** asks the other question — which subject areas does
the audience reward and the backlog cannot feed? `video analytics` answers
it: a lane is in demand when, on either platform, its median views/day is
twice the channel's (on two videos or more), its engagement rate is 1.5
times the channel's (on at least 20 views), or its best video younger
than three days has five times the channel's median views. A lane in
demand with fewer than four open ideas is proposed for directly: one call
per lane, up to three topics, marked `demand:<lane>` with the evidence
that asked for them in the note. `--no-demand` turns that pass off; the
pass needs an analytics snapshot (`video analytics` first).

### Default delivery: Chinese and English, landscape and Shorts

Unless the user asks otherwise, deliver four editions: Chinese full-length landscape, Chinese vertical Shorts, English full-length landscape, and English vertical Shorts. Produce the Chinese landscape master first with the usual draft, review and make workflow.
`video draft` targets 360 seconds by default. Plan on at least five minutes for
a typical essay, extending it when the argument needs more evidence or examples.
Use `--duration <seconds>` to set a different writing target.

Translate the approved Chinese article for the English edition, then render its
full-length landscape master with `video make <project> --lang en-US`. Run
`video vertical <project>` for Chinese and
`video vertical <project>/l10n/en-US` for English. Each derives the vertical
script from that language's landscape `article.md`. If either the article's target or the sum of
its scene durations exceeds 180 seconds, the script model adapts it to a
150-second target, keeping the thesis, strongest evidence, caveats and conclusion.
Shorter scripts, including those at exactly 180 seconds by both measures, can
reuse their scenes. The command copies the project's audio configuration and
renders a native 1080×1920 edition in each language's
`vertical/output/final-mixed.mp4`.

The command checks the finished MP4 with ffprobe. An unreadable duration or a
runtime above 180 seconds fails the command. Publish both editions as Shorts
with `video shorts <project>/vertical --upload` and
`video shorts <project>/l10n/en-US/vertical --upload` — a default publish
step in both languages, not one to ask about. Landscape compositions must not
be center-cropped to create portrait editions. The auto-producer runs the
vertical and Shorts stages for both languages unless given `--no-shorts`. A missing Shorts export in either language fails the production run.

### Photos and archival footage

Still-image components default to `fit: contain`, which preserves the full
photo at its original aspect ratio. `ImageBackground` defaults to zero zoom.
A storyboard can request a crop with `fit: cover` or set an explicit
`kenBurnsScale` on `ImageBackground` for a slow push.

`video make` enables archival footage retrieval by default. It can plan up to
ten scenes per film and uses `VideoBackground` where it finds a matching
public-domain clip. Scenes without a match follow the usual visual workflow.
Disable retrieval with `--video-sources off` or `video_sources: "off"` in
the article frontmatter. The command-line flag takes precedence.

### Voice cast — one narrator or one voice per character

`video make` runs a voice-cast stage before the storyboard sync and
before TTS. A model reads the narration
and reports which quoted lines belong to a character (not to the narrator
quoting an inscription), and a deterministic rule decides: two speaking roles
with at least two quoted lines between them go multi-voice, anything else
stays single-voiced. Characters are then voiced from the Edge TTS list
(zh-CN: 云健 / 云扬 / 云希 / 晓晓, en-US: Andrew / Guy / Brian / Ava — the
narrator keeps its own voice), and the scenes that carry a character line
are rebuilt from per-speaker segments with a short pause at each speaker
change. The decision is recorded in `voice-cast.json`.

For reported dialogue, run `video voice-cast <project>` to propose direct
quotes. Review the printed changes or `voice-cast-proposal.json`, then run
`video voice-cast <project> --apply` to approve them. Applying costs no
model calls and keeps the first original in `article.md.bak`. If
`article.md` changed since the proposal, generate a fresh proposal and review
it again. Run this preparation before finalizing the storyboard.

`video make` reads the approved article and leaves it intact. Use
`--voice-cast off` for one narrator. The default `--voice-cast auto` uses one
narrator when the adviser is unavailable or provides no usable cast.

### Backlog judge

`video backlog judge` asks two chat models — Gemini and OpenAI, the ids
under `models.chat` in `config/llm.yaml` — to rank the same open ideas, each
as a commissioning editor reading the same evidence: the channel's latest
analytics digest, every finished film, and each idea's topic and note. Each
editor answers once with the films an idea would re-tell, its best ten with
a one-line reason, and a full order. `backlog.html` lists the open ideas by
mean place with each editor's place beside it; an idea in every answering
editor's top five is a 稳定前五. An idea that every answering editor matched
to a finished film is a 重复, one that some editors matched is a 核对重复,
and both are listed after the open ideas. The snapshot is
`runs/backlog-judge-panel.yaml`; each run's prompt, replies and ranking are
kept under `runs/backlog-judge/`.

Finished films are read from the project folders — a rendered
`output/final-mixed.mp4` or a `PUBLISHED.md` — so a film made outside the
backlog is matched as well; finishing one re-judges the ideas that are not
scored yet. An open idea whose topic is a finished film's title word for
word never reaches the panel. The judge only flags; `video backlog drop <id>` is still yours to run.

`video backlog auto` picks the highest-ranked idea no editor matched to a
finished film, refreshes the ranking when its inputs change, and skips
production when no idea qualifies.

Each judge verdict is stamped into the store — one `judge:` block per entry
(`score` 1–100, `rank`, `eligible`, `judged_at`), exported for open entries
in `backlog.yaml` — and the store is pushed to Cloudflare. An entry with a score is never re-computed: the next
`video backlog judge` ranks only the unjudged ideas, and `video backlog
auto` picks straight from the stored scores without calling the editors at
all. `video backlog judge --refresh` clears the stored scores first, so the
panel sees the whole backlog again.

Publishing is recorded the same way: each lane that uploads stamps its
public link into the entry's `links:` block (`bili-zh: https://www.bilibili.com/video/BV…`,
`yt-en: https://youtu.be/…`, douyin share URL), read from the upload
receipt the lane wrote, and the store is pushed to Cloudflare. `backlog
status` lists the links on the entry line.

The judge ranks the backlog; it never gates it. An editor that cannot answer —
no API key, exhausted credits, an unusable reply — is left out, and the other
editor's order stands alone. The run output, the page and
`video backlog status` each name the missing editor and the reason. When
neither answers, auto takes the oldest open idea, unranked, and records that
in the run record.

`video backlog judge --legacy` runs the previous single-model judge.

### The evidence both judges read

Both judges read the channel's own numbers first. `video analytics` produces
them: it pulls the public YouTube videos and the hundred most recent
Bilibili videos and the public WeChat Channels videos — views, likes, comments,
and where available favorites and shares — and writes `docs/analytics/<date>-report.md`.
The report
opens with a ranked digest that the judges are told to read before the
tables: which topic lanes lead and lag on each platform, which lengths get
watched, Shorts against long-form, Chinese against English, and the videos
few people saw but the ones who did valued.

```bash
video analytics            # pull all three platforms and write the report
video analytics --offline  # re-render today's report from the saved snapshot
```

Views say what was clicked; engagement says what was valued. A lane with
high engagement and few views is an appetite the channel has not reached
yet, and the judge is instructed to bump it rather than discount it. The
digest's first line says where the channel is actually watched, so a topic
is judged on the platform that watches it. Videos younger than three days
are reported as a launch size, never as a rate. A pull that cannot run
exits non-zero and names the fix — it never writes a report that says the
channel has no videos. WeChat Channels is optional for the report. It reads
the internal API with the local publishing session (`~/.config/secrets/wechat-cookie.txt`,
or `WECHAT_COOKIE_FILE`) without launching a browser. Missing or expired
credentials are noted in the report while YouTube and Bilibili still run.
This endpoint supplies cumulative work-level counts. No completion rate is
available from it. The weekly job runs this command directly.

The YouTube token needs a read scope: `video youtube --auth --scope manage`
(plain `--auth` mints an upload-only one). The token in
`~/.config/secrets/ai.env` is read before the shell's
`YOUTUBE_REFRESH_TOKEN`, which is a copy that goes stale. Retention and
subscriber counts need the YouTube Analytics API enabled on the Google
Cloud project; until it is, the report says so and stands without them.

### The auto-producer

`video backlog auto` turns spare MiniMax capacity into finished videos. It
fires only when ALL of these hold: MiniMax idle ≥60 min (minimax-provider
run records + TTS audio + scene-image mtimes — TTS writes no run records),
Token Plan `general` quota ≥80% in BOTH the 5h and weekly windows, no other
auto holding the `runs/backlog-auto.lock`, and no idea stuck mid-pipeline.
When it fires it picks the judge's top-ranked open idea (running the judge
first if no cache exists), auto-approves it, and runs draft → make (zh) →
translate en-US → make — then PUBLISHES: Bilibili zh (public), YouTube
zh+en (private — flip to public in Studio), plus a vertical 1080×1920
Shorts cut uploaded to YouTube Shorts (private) with TikTok metadata staged
in `projects/<id>/tiktok/` (TikTok upload stays manual until the API lane
ships). For an optional English Bilibili submission, run
`video bilibili projects/<id>/l10n/en-US` to prepare the package, then
upload the English master in Bilibili Creator Center. A failed upload is
non-fatal; retry it by hand. Zhihu posting stays manual. A stage failure leaves the entry approved-but-unstamped and writes `runs/backlog-auto-*.yaml`
with the failing stage; the next 10-minute check refuses to pick a new idea
until a human resumes or `video backlog reset`s it.

```bash
video backlog auto --dry-run          # evaluate the trigger, pick nothing, spend nothing
video backlog status                  # anything running/failed? how to continue
video backlog auto --install-scheduler  # daily 01:00/11:00 launchd (VIDEO_ASK=off)
video backlog schedule --status --kind auto
```

---

## Next

- The storyboard format, in full: [`docs/schema.md`](./schema.md)
- The system design: [`docs/architecture.md`](./architecture.md)
- The workflow gates and invariants: [`docs/workflow.md`](./workflow.md)
- What changed in each release: [`docs/RELEASES.md`](./RELEASES.md)
