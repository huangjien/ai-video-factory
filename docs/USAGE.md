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
with API keys. For fresh drafts, it uses OpenAI for the first round when
OpenAI is available in the pool. The pool pick handles later rounds and can
take over if the first OpenAI call fails with a retryable provider error.
`--model openai` pins that provider for one run. An `LL_CONFIG` override
can replace the entire list.

`video draft` runs the audio-planning step on the fresh article
automatically. Two guardrails matter:

- `--no-audio-plan` skips that step, giving you only the article.
- An existing `audio-config.yaml` is **never** overwritten — hand edits win.
  The command prints a note pointing at `video audio-plan` when it kept one.

If the audio-planning LLM call fails, the draft still succeeds, because
`article.md` is the primary artifact. The failure surfaces as a hint to run
`video audio-plan` separately.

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

### 2.4 Make

`video make <project>` runs the whole render in one command: text-to-speech,
audio assets, scene images, the per-scene renders, and the final mix. It is
**idempotent** — a step whose output is newer than its inputs is skipped, so
re-running after an edit only re-executes what the edit affected.

Useful flags:

| Flag                                                               | Effect                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run`                                                        | Print what would run and what would be skipped, without executing                                                                                                                                                                                 |
| `--fake`                                                           | Fully offline: silent placeholder audio and no AI images                                                                                                                                                                                          |
| `--image-provider mock\|minimax\|minimax-h3\|openai\|gemini\|none` | Choose the image backend; `minimax` is the default. `minimax-h3` is MiniMax-H3-Image (native 1080p, reference-image edit), ~\$0.02–0.05 per image. Default and per-provider fallback order are set by `routing.scene_image` in `config/llm.yaml`. |
| `--bgm-dir <dir>`                                                  | Use your own BGM library instead of the mock placeholder                                                                                                                                                                                          |
| `--sfx-dir <dir>`                                                  | Use your own SFX library                                                                                                                                                                                                                          |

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
  skipped. The default scene-image chain is `minimax → minimax-h3`.
- `clips`, `clip_beats`, and `shorts` check credentials before submitting
  a paid video request. Their default fallback lists are empty. A submitted
  request is not retried on a different provider after an API error.
- `draft_narration` controls the provider stamped into new drafts.
  `narration` sets the default for projects without a provider and selects
  an available provider before synthesis. The standalone `video audio`
  command uses `routing.audio`. Synthesis retries use the same provider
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

#### AI-generated clips: the per-scene clip prompts

Every scene that gets a generated keyframe also gets an image-to-video brief
at `assets/images/scene_N.clip.prompt.txt` (written by `video visuals`
alongside the `scene_N.prompt.txt` still sidecar). The brief is an LLM
expansion (`prompts/draft-clip-prompt.md`) anchored to the finished frame's
own prompt and the scene's planned length, cached under
`assets/images/.clip-prompt-cache/` — a regenerated keyframe invalidates the
clip prompt written against it. Each brief is six labelled lines: subject
(worded as the frame names it), a timed action timeline that fills the clip
length, scene & light continuity, one camera move, the film's style, and a
negative line. The action timeline targets ONE ~5s clip (the usual
image-to-video tier — a 16-44s scene is covered by several clips of the
same brief, not one long timeline). Feed the brief plus
`assets/images/scene_N.jpg` (the first
frame) to your image-to-video tool, name the result
`assets/ai-video/scene_N.mp4`, and `video make-footage` picks it up. When the
expansion provider fails, the sidecar falls back to a deterministic
assembly (raw visual + hold-the-pose timeline + negative line) and the run
log says so; scenes with a public-domain clip on disk or a borrowed archive
frame get no clip prompt.

#### Edit existing footage

For shot-based productions, use `video clips <project> --scenes 8,9` to
scaffold `production/shots.json` from the storyboard and article, then
refine the shot coverage and references. Use stable shot IDs. A shot's
`duration` is its planned edit length, while `generation.seconds` is the
requested provider clip length.

For a new image-to-video shot, set its `generation` object as follows:

```json
{
  "seconds": 5,
  "first_frame": "assets/frames/cup-start.png",
  "action": "Lower the cup until its base rests on the table, then release the handle and move the hand slightly away.",
  "end_state": "The cup is steady and the hand is clear of the handle, holding until the cut.",
  "last_frame": "assets/frames/cup-end.png"
}
```

Omit `last_frame` unless the ending needs exact framing or continuity.
Frame paths are project-relative. The command combines the action and end
state with any optional `generation.prompt` for camera, lighting, and style.
It sends the last frame to supported MiniMax H3 models and records its
path and use in the take's request receipt. For other model IDs the image
stays available for review and is left out of the model request.
Review the action in playback as well as the final frame. In this example,
the cup base must contact the table before the fingers release.
Existing `prompt` with `firstFrame` or `reference` recipes remain readable.

```bash
video clips <project> --import production/take-import.json
video clips <project> --shots butter --generate
video clips <project> --approve butter/<take-id> --range 0.5:5.5 --keep 1.0:3.4
video clips <project> --compile
video edit <project>
```

The import manifest is a version 1 object with a `takes` array. Each entry
specifies `shot`, `id`, a project-relative `file`, `kind`
(`generated`, `provided`, or `still`), and `status` (`candidate`,
`approved`, `animatic`, or `rejected`). Optional `range` and `keep`
are source seconds expressed as `{start, end}`. The command retains
individual media files and indexes them under `assets/footage/`.

`--generate` explicitly requests configured MiniMax H3 shots and records
their task IDs. Rerunning the same recipe resumes a submitted task or reuses
a downloaded candidate. Use `--variant <id>` to request a distinct take.
Review a candidate before approving it. `--compile --animatic` can include
registered placeholders and marks the result as preview-only.

The shot plan can supply `soundtrack: {file, subtitles}`, with subtitles
timed to that soundtrack and the start of the output. The compiler locks the
picture cut durations against that timeline. Music remains a separate mix
input. See the [shot-based workflow design](footage-editing-design.md) for
the handoff and review criteria.

`video edit <project>` produces a cut from existing clips and records each
revision under `edit/runs/`. It reads `edit/plan.json` when present. Without
that file, it uses the storyboard order and durations with the standard
scene-clip paths above. Use `--plan <project-relative-file>` for alternate
takes, a different cut order, or an excerpt from the project.

```json
{
  "version": 1,
  "width": 1920,
  "height": 1080,
  "fps": 30,
  "cuts": [
    {
      "id": "pickup",
      "brief": "Lift the bag in place with the right hand and hold it steady.",
      "takes": [
        {
          "file": "assets/ai-video/scene_1.mp4",
          "keep": { "start": 0.5, "end": 4.5 }
        },
        "assets/ai-video/pickup-alt.mp4"
      ],
      "take": 0,
      "start": 0,
      "end": 5
    }
  ]
}
```

In and out points are source seconds. A take's `keep` range protects a
required action or hold during revisions. Set `locked: true` to hold the
entire cut. A cut can include `broll: {file, at, start, duration}` (in
seconds, with `at` relative to the cut) and
`color: {brightness, saturation}`. B-roll replaces the picture over the
given interval while the primary audio continues. Top-level
`music: {file, gain}` mixes a looping track. A take given as an object can
also name a source SRT in `subtitles`. The output contains remapped captions
as both an SRT and a selectable MP4 track.

- `--index-only` records clip geometry, shot-change candidates and stills.
  `--find <text>` searches the listed shot briefs and timed captions.
  `--whisper-model <file>` uses an installed `whisper-cli` to transcribe
  audio takes that lack subtitles.
- Local review writes preview MP4s, stills, and technical QA. Supply a
  `--feedback <file>` JSON object keyed by cut ID to apply reviewed revisions.
  Each entry has `status`, `at` (seconds into the rendered cut),
  `observation`, and for `revise` a `change: {take, start, end}`.
- `--review gemini` sends the rendered motion excerpts, alternate takes,
  and excerpts of the project context to Gemini. It supports cuts and
  takes up to 24 seconds. The loop can trim or choose another take, with
  up to two revisions by default. Local review remains available for
  footage that needs a longer review window.
- Use `video edit <project> --final edit/runs/run-…/rN` after reviewing the
  chosen preview. The command checks the recorded EDL and source hashes
  before exporting a separate final MP4.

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

The scene is the minimal editable unit, and every scene carries version
history.

| Command                                              | Effect                                           |
| ---------------------------------------------------- | ------------------------------------------------ |
| `video scene list <project>`                         | Versions per scene, with the approved one marked |
| `video scene approve <project> <scene-id>`           | Persist which version you approved               |
| `video scene restore <project> <scene-id> <version>` | Roll one scene back to an earlier version        |

This is the point of the whole system: a 24-scene video where you dislike
scene 9 costs one scene's re-render, not the whole video.

### 4.1 Remotion Studio live preview

`video studio <project>` opens the project in Remotion Studio — a live,
browser-based preview with a timeline and input-props editing. The Studio
workspace is regenerated from the storyboard on each launch, so re-run it
after editing the storyboard to refresh the composition.

The Studio server prints its URL (`Server ready - Local: http://localhost:3000`)
and does **not** open a browser on its own — the Remotion CLI would otherwise
open a tab in your default browser. Pass `--open` to auto-open it.

The generated workspace is a real Remotion project, so anything Studio can
do (props editing, frame scrubbing) works against the pipeline's exact
render implementation. It is the fastest way to iterate on visuals before
rendering any MP4.

### 4.2 Recovery

| Command                          | Effect                                                                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video resume`                   | Make-flow projects re-run the idempotent pipeline; CLI-flow projects print the state and the exact next command                                                                  |
| `video rollback <checkpoint-id>` | Validates the id, marks downstream checkpoints invalidated, lands at `DRAFT` or the target stage. Never overwrites artifacts — content restores go through `video scene restore` |
| `video reset [stage] [--force]`  | Rewind. Marks the target checkpoint invalidated instead of faking an approval                                                                                                    |

### 4.3 About hand-editing `storyboard.yaml`

`storyboard.yaml` is derived from `article.md` and is refreshed on every
`video draft` run. `video make` also rewrites each scene's `duration:` field
after text-to-speech, to match the actual measured audio length — without
that, the renderer would use the article's planned duration and freeze on a
still frame when audio played past it.

So if you hand-edit `storyboard.yaml` (swapping to the `Image` component,
tweaking props):

- Per-scene `duration:` and other `video draft`-derived fields are
  overwritten on the next `video draft`.
- The per-scene `duration:` is also overwritten on the next `video make`,
  since it re-measures audio.
- Everything else survives — component choice, props, subtext — because the
  duration sync only touches the `duration:` line.

Two supported flows:

- **Editorial tweaks** → edit `article.md`, then `video draft` regenerates
  `storyboard.yaml` cleanly.
- **Pixel-level art direction** → hand-edit `storyboard.yaml`, then run
  `video make` directly. Do **not** re-run `video draft` until you are ready
  to lose those tweaks.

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
the `style:` block. `video theme` prints the palette index with swatches,
`video theme <name>` prints one palette, and `video theme --cwd <root>`
resolves a project's current theme.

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

### 10.3 The full agent pipeline

The fine-grained verbs still exist for projects that want each step
separately. They are wired for back-compat and are not the recommended
path.

| Verb                | Effect                                                       |
| ------------------- | ------------------------------------------------------------ |
| `video research`    | Web research → `research/` artifacts with sources and claims |
| `video script`      | The script → `script/script.<lang>.md`                       |
| `video storyboard`  | The storyboard from research or script                       |
| `video motion`      | Per-scene timeline animations and transitions                |
| `video audio`       | Text-to-speech plus subtitles                                |
| `video audio-asset` | BGM and SFX assets                                           |
| `video mix`         | The mix step on its own                                      |
| `video review`      | Content, visual, and technical review YAMLs                  |
| `video revise`      | Apply the review's findings as a targeted article edit       |
| `video qa`          | Rebuild the QA report for the current preview                |
| `video validate`    | Validate a storyboard against the full rule set              |

---

## 11. Publishing

Publishing metadata is not part of `video make`; invoke it separately.

| Command                     | Output                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video youtube <project>`   | The YouTube package: title, description, chapters VTT, thumbnail prompt, Shorts hook                                                                                                                                                                                                                                                                                                                  |
| `video thumbnail <project>` | A 1280×720 thumbnail. Defaults to MiniMax `image-01`, with `minimax-h3` as fallback. Use `--provider mock` for an offline placeholder or `--provider minimax-h3 --reference <img>` for H3 edit mode.                                                                                                                                                                                                  |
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

Two commands can put a window in front of you: `video studio` (only with
`--open`) and `video youtube --auth`, which opens the Google consent page
so you can approve the upload scope. `VIDEO_HEADLESS=1` turns both into
no-ops — the Studio prints its URL, and the consent flow prints the
consent URL instead of opening it. The flow still works; you just visit
the URL yourself.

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
├── state.yaml                       workflow state machine (10 states)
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
in one go. If only `audio-config.yaml` is missing, run `video audio-plan
<project>`.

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
happens, re-run `video mix` after the re-draft.

### Remotion cannot find a port

Another process holds the port. `video studio` accepts a different one with
`--port`.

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

Topics worth filming go into `backlog.yaml` at the repo root — the single
human-editable idea store. Everything else (scores, hit rates) is derived at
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
video backlog sync                  # push backlog.yaml to the Cloudflare data API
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
stage receipt into `backlog.yaml` and pushes the file to the Cloudflare data
API (`DATA_API_TOKEN`, same endpoint as `pnpm data:sync`). A deleted
`projects/<id>/` directory is not re-derived from disk — the record stands,
and `backlog status` names the recovery instead of advising a make that
cannot run. `video backlog sync` pushes the store by hand; without
`DATA_API_TOKEN` the push is skipped, never a failure.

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

`video make` runs a voice-cast stage after TTS. A model reads the narration
and reports which quoted lines belong to a character (not to the narrator
quoting an inscription), and a deterministic rule decides: two speaking roles
with at least two quoted lines between them go multi-voice, anything else
stays single-voiced. Characters are then voiced from the Edge TTS list
(zh-CN: 云健 / 云扬 / 云希 / 晓晓, en-US: Andrew / Guy / Brian / Ava — the
narrator keeps its own voice), and the scenes that carry a character line
are rebuilt from per-speaker segments with a short pause at each speaker
change. The decision is recorded in `voice-cast.json`.

A script that only REPORTS its dialogue gets those lines turned into quotes
first (the original is kept as `article.md.bak`), so a film whose dialogue
is all indirect speech can still be voiced per character. `--voice-cast off`
skips the stage; `--voice-cast auto` is the default. The stage never fails a
render: no model, no usable answer, or a rewrite that does not validate all
leave the film with a single narrator.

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

Each judge verdict is stamped into `backlog.yaml` — one `judge:` block per
entry (`score` 1–100, `rank`, `eligible`, `judged_at`) — and the store is
pushed to Cloudflare. An entry with a score is never re-computed: the next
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
translate en-US → make — then PUBLISHES: bilibili zh+en (public), YouTube
zh+en (private — flip to public in Studio), plus a vertical 1080×1920
Shorts cut uploaded to YouTube Shorts (private) with TikTok metadata staged
in `projects/<id>/tiktok/` (TikTok upload stays manual until the API lane
ships). A failed upload is non-fatal; retry it by hand. zhihu has no API —
its post stays manual. A stage failure
leaves the entry approved-but-unstamped and writes `runs/backlog-auto-*.yaml`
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
