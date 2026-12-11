# AI Video Factory (v0.9)

A small video factory that turns a topic into a finished 1080p Chinese MP4
in two commands: `video draft` (LLM writes article.md + audio-config.yaml),
`video make` (renders the video). Two human-edit files, one output. 39-second
AI chain-of-thought explainer ships as proof.

The landscape draft targets six minutes by default. After rendering the master,
run `video vertical <project>` to derive a native portrait edition of up to
three minutes. [Landscape and vertical workflow](docs/USAGE.md#landscape-master-and-vertical-edition)

## Published videos

Watch _Why AI Maps Get Place Names Wrong_ as a full-length explainer or a vertical Short.

| Language | Full video                                                                                                       | Short                                                        |
| -------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 中文     | [YouTube](https://www.youtube.com/watch?v=dMElCa6FDU0) · [哔哩哔哩](https://www.bilibili.com/video/BV15VyQzhE3w) | [YouTube Shorts](https://www.youtube.com/shorts/mXvoS7YUvzs) |
| English  | [YouTube](https://www.youtube.com/watch?v=9MIqtJ7yjtk) · [Bilibili](https://www.bilibili.com/video/BV1VVyQzhEyG) | [YouTube Shorts](https://www.youtube.com/shorts/mdrRQ7GjlrQ) |

## Principles

> AI generates · Human decides · Code renders · Git remembers — `docs/AI_Video_Factory_Design_and_Plan_v1.1.md` §65.

Two human-edit checkpoints (`article.md`, `audio-config.yaml`) are the
only place humans engage with the pipeline. Everything else is derived
from those two files.

## Stack

- pnpm-workspace TypeScript monorepo (strict mode), 25 packages under `packages/`
- Remotion 4 (bundler-flavored composition) + FFmpeg encode
- VDSL (Video Description Language) as the schema layer between storyboard and render
- `@video/theme` owns the 9 `style.theme` palettes; every consumer reads them from there
- `@video/llm` owns one shared structured-agent call loop, so the reasoning-strip fix cannot drift between agents
- Vitest for tests; Playwright-style render tests via ffprobe

## Install

**From npm** (once published) — one bundled package, no build step:

```bash
npm install -g @video/cli
video --help
```

Requires Node 22+ and FFmpeg (with `ffprobe`). The curated BGM library
(`assets/bgm/`) is not part of the npm package — point `--bgm-dir` at a
local library, or clone the repo for the full catalogue.

**From a clone** — the development path (also the only one with the
Remotion Studio workflow and the prompt golden-set tooling):

```bash
brew install ffmpeg          # required by §4
corepack enable              # the pinned pnpm (12.x)
pnpm install                  # workspace deps
pnpm build                    # compile the workspace (tsc -b)

# The recommended path — four commands, two human-edit files:
node packages/cli/dist/index.js new "demo"
node packages/cli/dist/index.js draft "demo"        # LLM writes article.md + audio-config.yaml
#   → edit projects/demo/article.md and projects/demo/audio-config.yaml
node packages/cli/dist/index.js approve storyboard --cwd projects/demo
node packages/cli/dist/index.js make "demo"          # TTS → assets → render → mix
#   → projects/demo/output/preview.mp4
#   → projects/demo/output/final-mixed.mp4
```

That is the entire workflow. Two commands after scaffolding, two human-edit
checkpoints, one output. `video make` is gated on an approved storyboard, so
it fails with an explicit instruction until you approve. Re-run `video make`
after editing either file — it skips work whose outputs are newer than its
inputs (`--dry-run` shows what it would do).

The per-stage verbs (`video research`, `video script`, `video storyboard`,
`video audio`, `video preview`, `video final`, …) still work and are
documented below, but they are not the recommended path.

### No API key? Render the committed demo

The MCP Explainer demo is deterministic and needs no LLM key — just
FFmpeg. It renders the SVG diagram draw-on plus hand-drawn canvas, with a
real QA report:

```bash
node packages/cli/dist/index.js new mcp-explainer
cp examples/mcp-explainer/storyboard.yaml projects/mcp-explainer/storyboard/
cp examples/mcp-explainer/captions/zh-CN.srt projects/mcp-explainer/captions/
# 9 s silent narration placeholder per scene
for i in 01 02 03 04 05; do
  ffmpeg -y -f lavfi -i anullsrc=r=44100:cl=mono -t 9 projects/mcp-explainer/assets/audio/scene-$i.wav
done
node packages/cli/dist/index.js approve storyboard --cwd projects/mcp-explainer   # 🚪 the one human gate
node packages/cli/dist/index.js preview --cwd projects/mcp-explainer              # add --draft for a faster 960×540 pass
# → projects/mcp-explainer/output/preview.mp4
```

With an LLM key, `video draft` + `video make` renders your own topic — see
the Quickstart above.

### Remotion Studio — `video studio <project>`

Opens the project's current composition in [Remotion Studio](https://www.remotion.dev/docs/studio) — a live, browser-based preview with a timeline and input-props editing:

```bash
node packages/cli/dist/index.js studio demo
# → regenerates packages/video-renderer/.studio/<slug>/ from the storyboard
#   and starts the Studio web server; Ctrl-C stops it
```

The Studio server prints its URL (`Server ready - Local: http://localhost:3000`).
It does **not** open a browser by default — the Remotion CLI would otherwise
open a tab in your default browser. Pass `--open` to auto-open it.

Re-run `video studio` after editing the storyboard to refresh the composition.
The generated workspace is a real Remotion project — anything Studio can do
(props editing, frame scrubbing) works against the pipeline's exact render
implementation.

### Global CLI installation

Once the `@video/*` workspace packages are published:

```bash
npm install --global @video/cli
video new demo
```

The global install keeps source and build files out of the user's project
folders. `video new <id>` creates `projects/<id>` below the current directory;
use `--cwd <dir>` to choose another project root.

## Quickstart (minimal API — recommended)

The same four commands as above, with the global `video` binary:

```bash
video new "transformer architectures"   # scaffold projects/<slug>/

# Two human-edit checkpoints, one command:
video draft "transformer architectures"  # writes article.md + audio-config.yaml (LLM)
#   also derives storyboard.yaml (VDSL) so video length matches audio
#   → edit projects/.../article.md and projects/.../audio-config.yaml
#   (--no-audio-plan skips the audio step; an existing audio-config.yaml
#    is never overwritten — regenerate explicitly with `video audio-plan`)

# One command does everything — rendering is human-gated (doc §58):
video approve storyboard --cwd projects/transformer-architectures
#   ↑ after reading article.md (mirrored into storyboard.yaml); `video make`
#     fails at the render step with this exact instruction until you approve
video make "transformer architectures"    # TTS → assets → render → mix
#   → projects/.../output/preview.mp4
#   → projects/.../output/final-mixed.mp4
```

Re-run `video make` after editing either file — it skips work whose outputs
are newer than its inputs (`--dry-run` shows what it would do).

## Commands

### Minimal API (recommended)

<!-- BEGIN: minimal-api-table (generated by `pnpm run docs:commands` — do not edit) -->

| Command                                     | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video new <id>`                            | scaffold a project under `projects/<id>/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `video draft <topic>`                       | write `article.md` + `audio-config.yaml` from a topic via MiniMax/GLM (research + script + storyboard + audio plan in one; `--no-audio-plan` to split; `--file <path>` to seed with your raw idea, opinions preserved; **v0.4** `--style <theme>` writes storyboard theme; **v0.4** `--no-captions` skips the caption overlay; `--from-review <project>` revises an existing project from its `video review` report — surgical, no regeneration, project frontmatter preserved)                                                     |
| `video audio-plan <project>`                | (optional) regenerate `audio-config.yaml` after hand-editing article.md                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `video make <project>`                      | TTS → audio assets → render → mix (`--dry-run` for a read-only impact table of what would re-run, `--fake` for offline TTS, `--image-provider mock\|minimax\|openai\|gemini\|none`, `--bgm-dir`/`--sfx-dir <dir>` to use your own music library; **v0.8** scene images are content-keyed so visual edits regenerate; **2026-12-08** every step is journaled under `projects/<slug>/runs/`, `--resume` skips the steps the journal proves are done, and the render tail is content-cached so an unchanged re-run does not re-render) |
| `video visuals <project>`                   | **v0.8** (optional) generate scene images + a Pillow contact sheet for review; `video approve visuals <project>` freezes the set and `video make` enforces it when `require_visual_approval: true` is set in article.md frontmatter                                                                                                                                                                                                                                                                                                 |
| `video retrospect <project>`                | **v0.4** ask the LLM for 3 concrete edits to `article.md` based on the latest runs + QA report (writes `projects/<slug>/retrospect.md`); `--dry-run` shows the input without calling the LLM                                                                                                                                                                                                                                                                                                                                        |
| `video status <project> / --all`            | shows current workflow checkpoint + **v0.4** the latest QA finding count next to the gate + the one next command to run; `--all` lists every project in the repo with its stage marks, last run and next command                                                                                                                                                                                                                                                                                                                    |
| `video theme [name] / --cwd <root>`         | **v0.4** palette inspector — list every theme, print one theme's full token set, or resolve `style.theme` from a project's storyboard                                                                                                                                                                                                                                                                                                                                                                                               |
| `video character list / sheet / approve`    | manage the 角色圣经 (character bible) shared across films at `<workspace>/assets/characters/` — `list` every character, `sheet <id> <style>` generate a candidate reference sheet (`--provider mock` for offline), `approve <id> <style> <version> --by <name>` promote a candidate to the 正式角色参考 for its art style                                                                                                                                                                                                           |
| `video prompts / show <name> / path / eval` | **v0.8** inspect the central prompt registry — every LLM prompt body lives as an editable file under `packages/prompts/prompts/`; list them, print one, or get the directory. **v0.10** `eval` runs the golden set in `packages/prompts/evals/` (structural by default, CI-safe; `--judge <provider>` adds the LLM rubric layer)                                                                                                                                                                                                    |

<!-- END: minimal-api-table -->

The two human-edit artifacts are `article.md` (narrative + scene data) and
`audio-config.yaml` (BGM/SFX cues + fades + voice, plus optional
`pause_between_sentences_sec` for SSML breaks between sentences).
Everything else is derived.

Each AI command auto-falls-back to the configured secondary provider
on quota / rate-limit errors (HTTP 429 / 402 / 403, or bodies
containing `insufficient_balance` / `quota_exceeded`). The provider
that actually served is recorded in `runs/<id>.yaml` under
`provider:` so you can audit whether fallback fired. Override the
routing per-command with `--model <provider>`. The routing and every model
id live in [`config/llm.yaml`](config/llm.yaml); `LL_CONFIG` points at a
YAML file that overrides it.

The fine-grained per-stage verbs (`video research`, `video script`, `video storyboard`, `video audio`, `video audio-asset`, `video mix`, `video motion`, `video qa`, `video scene`, `video final`, `video preview`, `video approve`/`reject`/`rollback`, `video review`, `video revise`, `video youtube`, `video thumbnail`, `video shorts`, `video bilibili`, `video douyin`, `video status`/`video resume`, `video validate`, `video studio`, `video theme`, `video learn`, `video prompts`, `video character`) remain wired for back-compat with projects created before the minimal API but are not part of the recommended path.

### Theme presets

`style.theme` (set on `video draft --style <name>` or written directly into
`article.md` / `storyboard.yaml`) selects one of nine built-in palettes. Use
`video theme` to print the index, `video theme <name>` for one palette, or
`video theme --cwd <root>` to resolve a project's current theme. Unknown
values fall back to `paper-light` (the v0.4.3 default) at render time and
`video validate` surfaces a hint when an unknown name is detected.

<!-- BEGIN: theme-table (generated by `pnpm run docs:commands` — do not edit) -->

| Name                    | Mood                     | Accent    |
| ----------------------- | ------------------------ | --------- |
| `paper-light` (default) | warm paper / hand-drawn  | `#C2410C` |
| `dark-tech`             | deep navy / tutorial     | `#4C8DFF` |
| `ocean-deep`            | calm teal / monitoring   | `#2DD4BF` |
| `dusk-warm`             | plum / story-led         | `#F97362` |
| `forest-moss`           | emerald / nature         | `#84CC16` |
| `sunset-pop`            | near-black / lifestyle   | `#FACC15` |
| `terminal-vintage`      | CRT phosphor / dev       | `#22FF22` |
| `paper-cream`           | beige / friendly product | `#D97706` |
| `ai-red`                | player dark / creator    | `#FF0000` |

<!-- END: theme-table -->

## Scripts

| Command                    | Purpose                                                           |
| -------------------------- | ----------------------------------------------------------------- |
| `pnpm test`                | unit + integration tests + coverage (vitest)                      |
| `pnpm run build`           | `tsc -b` across all packages                                      |
| `pnpm run lint`            | ESLint flat config                                                |
| `npm run format`           | Prettier                                                          |
| `npm run benchmark:verify` | render the benchmark twice and assert structural identity (§62.4) |
| `pnpm run acceptance`      | full §62.4 audit (functional + video + engineering)               |

### Sync to the website Data API

The [assets wiki](assets/wiki/index.md) tracks each file by path and SHA-256.
After editing assets, run `pnpm assets:wiki` and commit the updated index with
the files. CI checks the index against the checkout. Update the linked catalog
notes when a change affects usage, licensing, or casting guidance.

Load a Data API token with write access into `DATA_API_TOKEN` to sync:

```sh
pnpm data:sync asset
pnpm data:sync asset brand/icon.png
pnpm data:sync project the-last-leaf
```

Full asset sync refreshes the local wiki, fetches the remote checksum list
once (with pagination), and uploads only changed files. It publishes the
wiki index after every listed asset matches. A targeted sync refreshes the
local index and uploads only the selected file or directory. Local deletions
disappear from the wiki on the next full sync, while the API retains the old
remote objects. For low-frequency sync, schedule the full command once a day.

The uploader defaults to `https://data.huangjien.com/api/v1/`. For a local
Worker, set `DATA_API_URL=http://localhost:8789/api/v1/` and use a local write
token. The API limits uploads to 25 MiB per file. Project sync requires the
`website` checkout next to this repository and excludes images, videos, and
WAV, MP3, and FLAC files. The website checkout's
`services/data-api/README.md` covers token creation and local Worker setup.

### Restore on another computer

Pull everything back down from the Data API. A `read` token suffices; load it
into `DATA_API_TOKEN` and run from the AI Video Factory root:

```sh
pnpm data:restore asset                     # the entire assets directory
pnpm data:restore asset brand/icon.png      # one file
pnpm data:restore project the-last-leaf     # one project
pnpm data:restore all                       # assets + every project
```

Downloads land under `assets/` and `projects/<id>/` (project audio and video
were never uploaded, so `all` restores text sources plus the shared assets).
Each file is verified against the index's SHA-256, files that already match
are skipped, and reruns are idempotent. Point `DATA_API_URL` at a local
Worker to restore from a local index.

## Documentation

| Document                                       | What it covers                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| [`docs/INSTALLATION.md`](docs/INSTALLATION.md) | Requirements, installation, verification, agent-harness adapters               |
| [`docs/USAGE.md`](docs/USAGE.md)               | The workflow, human gates, editing, audio, images, publishing, troubleshooting |
| [`docs/architecture.md`](docs/architecture.md) | The system as built — packages, boundaries, design decisions                   |
| [`docs/schema.md`](docs/schema.md)             | The storyboard / VDSL format reference                                         |
| [`docs/workflow.md`](docs/workflow.md)         | The workflow state machine, gates, and invariants                              |
| [`docs/RELEASES.md`](docs/RELEASES.md)         | What changed in each release                                                   |
| [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) | Development workflow, prompts, tests                                           |
| [`CONTEXT.md`](CONTEXT.md)                     | The channel's narrative language and visual rules                              |

Chinese versions: `docs/INSTALLATION.zh-CN.md`, `docs/USAGE.zh-CN.md`.

## Architecture map

See `docs/architecture.md` — maps each design-doc section to the package and
file that implements it, plus the v0.2+ roadmap.

## Prompt registry

Every LLM prompt body (drafter, storyboard agent, judge, image-prompt
expansion, review, YouTube, motion, music tags, …) lives as an editable file
under `packages/prompts/prompts/` — edit the file and the next run picks it
up. `video prompts` lists the registry, `video prompts show <name>` prints
one body. See `docs/CONTRIBUTING.md` → "Prompts".

## Image Providers (`video make` defaults to MiniMax)

Scene images come from **MiniMax `image-01`** by default (v0.8.1) — an
HTTP call that returns in seconds and needs only `MINIMAX_API_KEY`.
Three hosted providers are available; all of them are HTTP APIs billed
against their own API key.

| `--image-provider` | Needs             | Latency           | Notes                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ----------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimax`          | `MINIMAX_API_KEY` | seconds per scene | default for `video make` / `video visuals`                                                                                                                                                                                                                                                                                                                                                     |
| `minimax-h3`       | `MINIMAX_API_KEY` | seconds per scene | MiniMax-H3-Image: native 1080p, generation + reference-image edit (`video thumbnail --reference <img>`); ~$0.02/image at 1K. Plain chains try minimax → cloudflare-minimax-h3; reference chains run minimax ↔ minimax-h3 ↔ cloudflare-minimax-h3. Automatic image chains carry no OpenAI (2026-12-07) — see `config/llm.yaml` routing and docs/v0.11-decision-provider-plan.md §16 for pricing |
| `openai`           | `OPENAI_API_KEY`  | seconds per scene |                                                                                                                                                                                                                                                                                                                                                                                                |
| `gemini`           | `GEMINI_API_KEY`  | seconds per scene |                                                                                                                                                                                                                                                                                                                                                                                                |
| `mock`             | nothing           | instant           | deterministic placeholders                                                                                                                                                                                                                                                                                                                                                                     |
| `none`             | nothing           | —                 | skip image generation entirely                                                                                                                                                                                                                                                                                                                                                                 |

Hosted providers return their own output sizes; scenes are fitted to the
requested 1920×1080 frame at render time. `video thumbnail` takes the
same providers through `--provider` (`mock | minimax | openai | gemini`,
`mock` still the default there). Since 2026-12-07 the thumbnail
auto-picks `assets/images/scene_1.jpg` as a style reference and rides the
minimax-h3 edit chain, so the cover inherits the film's own
medium/palette instead of a text-only guess (`--no-auto-reference` opts
out; `--reference <img>` picks a different frame).

```bash
video make my-project                           # scene visuals via MiniMax (default)
video make my-project --image-provider openai   # scene visuals via OpenAI
video make my-project --image-provider gemini   # scene visuals via Gemini
video make my-project --image-provider mock     # deterministic placeholders
video make my-project --image-provider none     # skip image generation
video thumbnail my-project --provider minimax   # 1280×720 thumbnail via MiniMax
```

Scene image prompts still go through the v0.4 LLM expansion; provider
failures are non-fatal (scene falls back to `AnimatedIllustration`).

## Visual guardrails (v0.8 — freshness + review)

Scene images are **content-keyed** since v0.8: each
`assets/images/scene_N.jpg` carries a `scene_N.cache.json` sidecar hashing
its inputs (the scene's `visual:` line, `image_style`, provider,
geometry). Editing a visual direction now regenerates
that image on the next `video make` — before v0.8 the cache keyed on file
existence, so edits silently never reached the picture. Legacy images are
adopted on first run, so upgrading never re-spends.

```bash
video make <project> --dry-run   # read-only impact table: what re-runs, what's cached, gate state, drift
video visuals <project>          # images + Pillow contact sheet for review
video approve visuals <project>  # freeze the image set into checkpoints/visuals.yaml
```

Keyframe review is opt-in: set `require_visual_approval: true` in
`article.md` frontmatter and `video make` refuses to render until the
on-disk set matches the approved checkpoint, naming stale scenes.
Design + rationale: `docs/v0.8-visual-guardrails-plan.md`.

## Advanced Media (v0.2.8 — final phase)

`video thumbnail` and `video shorts` complete the YouTube publishing package by
generating the thumbnail image and a Shorts MP4 clip. Per doc §60 this is
the last phase of v0.2.

### Thumbnail — `video thumbnail <project>`

```bash
node packages/cli/dist/index.js youtube "AI 思维链"   # produces thumbnail-prompt.txt
node packages/cli/dist/index.js thumbnail "AI 思维链"  # mock (default, offline)
node packages/cli/dist/index.js thumbnail "AI 思维链" --provider minimax  # REAL AI image
```

**v0.3 phase 1** adds the **MiniMaxImageProvider** (`image-01` model):
real AI-generated thumbnails via `POST /v1/image_generation`, base64
response, aspect-ratio mapping (1280x720 → `16:9`). Needs
`MINIMAX_API_KEY` and image quota on your MiniMax plan — quota/auth
failures are surfaced readably (envelope status 2056 etc.). Output is
`thumbnail.jpg` (JPEG) for the real provider, `thumbnail.png` for the mock.
The **MockImageProvider** stays the default — deterministic, offline,
hash-derived solid color.

**Style match (2026-12-07)**: with `assets/images/scene_1.jpg` on disk,
the thumbnail auto-picks it as the reference and switches to the
minimax-h3 edit chain (`cloudflare-minimax-h3` fallback) — the cover is
re-composed from the film's own pixels, keeping medium, palette and
lighting instead of drifting like text-only generation. An explicit
`--provider` stands the auto-pick down; `--reference <img>` chooses a
different frame; `--no-auto-reference` forces text-only. When the
reference chain fails, generation fails loudly (retry with
`--no-auto-reference` for a text-only cover) — no silent style-drift
fallback art.

### Shorts clip — `video shorts <project>`

```bash
node packages/cli/dist/index.js final    # produces output/final-faststart.mp4
node packages/cli/dist/index.js shorts "AI 思维链"      # mock (default, mechanical ffmpeg)
node packages/cli/dist/index.js shorts "AI 思维链" --provider minimax         # REAL AI video (plan key)
node packages/cli/dist/index.js shorts "AI 思维链" --provider minimax-h3-lite # REAL AI video (H3-Lite, balance)
```

**v0.3 phase 2** adds the **MiniMaxVideoProvider** (`MiniMax-Hailuo-2.3`,
image-to-video). The minimax path:

- Reads `youtube/thumbnail.{png,jpg}` as the first-frame image (base64)
- Reads `youtube/shorts-hook.txt` as the prompt
- Calls `POST /v1/video_generation`, polls `GET /v1/query/video_generation`
  until `status=Success`, downloads from `/v1/files/{file_id}`
- Surfaces MiniMax envelope errors readably (e.g. `2013: model doesn't
support duration 5s, supported: 6s, 10s`)

Needs `MINIMAX_API_KEY` and video quota on your MiniMax plan. The
default `mock` path remains the offline ffmpeg-based clip (back-compat with
v0.2) — use `--provider minimax` only when you have a thumbnail image
and video quota available.

**`--provider minimax-h3-lite`** adds the **MiniMaxH3LiteVideoProvider**
(`MiniMax-H3-Lite`, `/v2/video_generation`): 480P/768P, 4–15 s, image-to-video
from the thumbnail with a concrete ratio for text-only requests. It is the
**only** provider that may spend the account balance — it reads
`MINIMAX_VIDEO_API_KEY` (a pay-as-you-go key) and never `MINIMAX_API_KEY`
(the M Plan subscription key every other MiniMax call uses). Keeping the
balance-charging credential in its own variable is what confines recharged
money to H3-Lite.

### Full v0.2 pipeline (now complete)

```
new → research → script → storyboard → audio → review → preview → final → youtube → thumbnail → shorts
```

Each step writes files that the next step consumes, with human gates at
every generator boundary. AI never auto-publishes; humans decide.

### What's NOT here yet (deferred — no verified spec)

- **GLM image provider** — GLM Coding Plan docs don't document an image
  endpoint cleanly. Waiting on a verified spec before shipping.
- **Cloud rendering** — infra-heavy, no spec. Local ffmpeg continues
  to be the rendering path.
- **Per-segment BGM transitions** — fade in/out at scene boundaries
  (current `--bgm-fade-in/--bgm-fade-out` is project-level only).

## SFX Cues + BGM Fades (v0.3.5)

> **Legacy format.** `audio-assets/mix.yaml` was the mix configuration
> in v0.3.5. It is now **superseded by `audio-config.yaml`**, which is
> one of the two human-edit files (`article.md` + `audio-config.yaml`)
> and is what `video make` reads. The pipeline never writes
> `mix.yaml`; the mixer still reads it as a **fallback** that only
> fills the gaps `audio-config.yaml` leaves, and it prints a warning
> when it does. Move the keys below into `audio-config.yaml` and
> delete the file.

### `audio-config.yaml` (current)

```yaml
voice: Chinese (Mandarin)_Male_Announcer # optional: the narration voice
bgm: calm # optional: tag override for which BGM to pick
bgm_tracks: # optional: multi-BGM timeline — overrides `bgm`
  - { track: calm, until_sec: 18 }
bgm_fade_in_sec: 1.5 # optional: fade BGM in over N seconds
bgm_fade_out_sec: 2 # optional: fade BGM out over last N seconds
bgm_attenuation_db: -18 # optional: BGM bed level while narration is silent
sfx: # optional: scene-keyed SFX cues
  scene_2: whoosh
  scene_4: ding
```

- SFX cue keys MUST match `scene_N` where N is 1-based.
- CLI flags (`--bgm`, `--bgm-fade-in`, `--bgm-fade-out`, `--sfx`) override the file.
- Files referenced in `sfx` MUST exist in `assets/audio-assets/sfx/<tag>.wav`
  (from `video audio-asset --sfx <tag>`); the CLI gives a readable error
  with the next-step hint if a cue is missing.

### `audio-assets/mix.yaml` (legacy)

```yaml
bgm: calm # optional: tag override for which BGM to pick
sfx: # optional: scene-keyed SFX cues
  scene_2: whoosh
  scene_4: ding
bgm_fade_in_sec: 1.5 # optional: fade BGM in over N seconds
bgm_fade_out_sec: 2 # optional: fade BGM out over last N seconds
```

**Migration:** copy `bgm:`, `sfx:`, `bgm_fade_in_sec:` and
`bgm_fade_out_sec:` into `audio-config.yaml` (same key names), then
delete `audio-assets/mix.yaml`. Nothing else changes — the cue-key
schema, the fade semantics and the file layout are the same. A project
that keeps the legacy file keeps mixing the way it did; the mixer says
so on every run.

### `video final --mix`

After the normal final render, `video final --mix` calls `video mix` so the
published artifact is `output/final-mixed.mp4` (narration + ducked BGM +
SFX cues) instead of the bare narration-only mp4.

```bash
video audio "demo"               # assets/audio/scene-N.wav
video audio-asset "demo" --bgm calm --sfx whoosh
# declare the cues + fades in audio-config.yaml
video final --mix --cwd projects/demo    # produces output/final-mixed.mp4
```

## Audio Mixing (v0.3.4)

`video mix` combines per-scene narration TTS (`assets/audio/scene-N.wav` from
`video audio`) with a background music track (`assets/audio-assets/bgm/*.wav`
from `video audio-asset`) into one final-mixed mp4.

```bash
video audio "demo"           # produces assets/audio/scene-N.wav (narration)
video audio-asset "demo" --bgm calm   # produces assets/audio-assets/bgm/calm.wav
video mix "demo"
# → projects/demo/output/final-mixed.mp4  (narration + ducked BGM, AAC 192k)
```

### How mixing works

The mixer uses ffmpeg's `concat` demuxer to join all narration files in
order, then layers them over the BGM via `amix` with a `sidechaincompress`
keyed off the narration — so the BGM ducks to ~-18 dB when narration is
speaking and floats back up between lines. Volume automation is the simple
"good enough" version — broadcast-grade ducking remains a v0.4+ concern.

### Tuning

- `--bgm <path>` — explicit BGM file (defaults to first `.wav` in
  `assets/audio-assets/bgm/`)
- `--bgm-attenuation <db>` — how much to pre-attenuate the BGM (default `-18`)

### What's NOT here yet (deferred)

- **Per-segment BGM transitions** — fade in/out at scene boundaries
  (current `--bgm-fade-in/--bgm-fade-out` is project-level only).
- **SFX ducking** — current SFX cues play at unity volume. No automatic
  ducking under narration (would require a per-cue sidechaincompress
  keyed off the narration stream — v0.4+).

## Audio Assets (v0.3.3)

`video audio-asset` adds **background music** and **sound effects** to a
project. Per doc §60 (Advanced Audio), this is the BGM/SFX asset layer —
actual mixing into the final mp4 is a separate concern (v0.3.4+).

```bash
node packages/cli/dist/index.js new "demo"
node packages/cli/dist/index.js audio-asset "demo" --bgm calm --sfx whoosh
# → projects/demo/assets/audio-assets/bgm/calm.wav (mock placeholder by default)
# → projects/demo/assets/audio-assets/sfx/whoosh.wav
```

### Providers

- **`mock`** (default) — deterministic 1-second silent WAV placeholder. No
  network. Useful for testing the pipeline without real audio assets.
- **`file-based`** — looks up `{tag}.wav` (or any filename containing the
  tag) in `--bgm-dir` / `--sfx-dir`. Pass the directories to activate.
  Real providers (Suno, ElevenLabs, etc.) plug into the same
  `AudioAssetProvider` interface — v0.3.3 ships the contract + two
  implementations.

### Licensing

The `file-based` provider reads a sibling `{tag}.license.txt` if present
and records the license on the run record. Otherwise the run record
labels the asset "user-provided (no license file found)" — humans are
responsible for verifying licensing.

## YouTube Automation

`video youtube` produces the text-only publishing package for the video:
title, description, chapter timestamps, a thumbnail prompt, and a Shorts
script beat.

```bash
node packages/cli/dist/index.js youtube "<topic>"
# Prefers article.md (the new minimal artifact). Falls back to the
# research.md + script.md + storyboard.yaml triple if article.md is absent.
# → projects/<slug>/youtube/title.txt
# → projects/<slug>/youtube/description.md
# → projects/<slug>/youtube/chapters.vtt   (WebVTT format — paste into YouTube Studio)
# → projects/<slug>/youtube/package.yaml  (full structured metadata)
# → projects/<slug>/youtube/thumbnail-prompt.txt  (describe what to design)
# → projects/<slug>/youtube/shorts-hook.txt  (60-second Shorts beat)
```

### Workflow

1. Run `video youtube` after `video make` has produced `output/final-mixed.mp4`.
2. Copy `title.txt` and `description.md` into YouTube Studio's upload form.
3. Paste `chapters.vtt` into the description box (YouTube parses it for
   the chapter markers on the timeline).
4. Use `thumbnail-prompt.txt` to design the thumbnail manually
   (or run `video thumbnail` to generate one).
5. Record a separate Short from `shorts-hook.txt`.

### What's NOT here yet

Thumbnail generation (`video thumbnail` is mock-only by default) and Shorts
clipping (`video shorts`) are part of v0.2 phase 8 (Advanced Media §60) and
ship separately.

## Bilibili packaging

`video bilibili` produces the submission metadata for the Bilibili web form:
title, 简介, up to 10 tags, a suggested 分区, and a cover-image brief.

```bash
node packages/cli/dist/index.js bilibili "<topic>"
# → projects/<slug>/bilibili/package.yaml    (structured metadata)
# → projects/<slug>/bilibili/cover-prompt.txt
# → projects/<slug>/bilibili/CHECKLIST.md    (the manual upload steps)
```

**The upload itself is automated too** (2026-11-04, verified: 军种与兵种的组织文化 → BV1EExQ6GEUj in 36 s):

```bash
python3 scripts/bilibili-upload.py "<slug>"           # read package.yaml, upload final-mixed.mp4
python3 scripts/bilibili-upload.py "<slug>" --dry-run # print the submission fields only
python3 scripts/bilibili-upload.py --login            # QR re-scan when the cookie expires (~30 days)
```

It drives the undocumented endpoints through `stream_gears` with session
cookies (`~/.config/secrets/biliup-cookies.json`), which is exactly why the
platform can't offer a stable contract: treat the script as a working
convention, not a supported API. The 分区 name from `package.yaml` maps to a
tid via the table in the script (`--tid` overrides); the cover defaults to
`youtube/thumbnail.jpg`. EN/localized videos have no `bilibili/package.yaml`
— use `--standalone --video … --title … --desc … --tag … --tid …`.

Field limits are enforced by schema before you reach the form (title ≤ 80
characters, 简介 ≤ 2000, ≤ 10 tags of ≤ 20 characters each) — the form
silently truncates past them.

Three deliberate choices worth knowing:

- **`suggested_category` is a name, not a numeric `tid`.** A wrong `tid` does
  not error — it files the video into an unrelated section and nobody notices
  until after publishing. A name a human can check against the dropdown fails
  loudly instead. `null` means "no confident pick"; the checklist then asks
  you to choose.
- **A failed model call degrades, it does not fail.** A provider outage, a
  content filter, malformed YAML, or a schema violation all fall back to a
  deterministic package derived from `article.md` — plain, but valid, with a
  warning printed and written into the checklist. `video youtube` hard-fails
  on the same conditions.
- **The cover prompt is reused from `video youtube`** when that package
  already exists, so the Bilibili cover and the YouTube thumbnail show the
  same video.

### 微信视频号发布包

```bash
bin/video wechat "<project>"
bin/video wechat "<project>" --vertical
bin/video wechat "<project>" --upload
```

默认使用 `output/final-mixed.mp4` 的原画幅。加上 `--vertical` 后使用
`vertical/output/final-mixed.mp4`。也可用 `--video <path>` 和
`--cover <path>` 指定素材。命令需要 FFmpeg 和 ffprobe。

发布包写入项目下的 `wechat/` 或 `wechat-vertical/`，包含
`package.yaml`、可直接复制的 `post.txt` 和 `CHECKLIST.md`。
清单列出了成片和封面路径。已有合适的项目缩略图时会复用，否则从成片截帧。
只运行打包命令时，可以按清单在视频号助手预览。加上 `--upload` 会先检查
成片 QA，再通过内部接口发表，并把发布回执写到 `wechat/upload.json`。

频道发布阶段按[微信视频号发布规则](.agents/skills/video/workflows/project-lifecycle.md#微信视频号发布规则)
通过内部接口发布中文成片，默认所有人可见且不显示位置。欧·亨利中文作品发布后加入「欧亨利短篇」。

`video backlog auto` 会在中文混音成片完成后执行这一步。QA 未通过、登录失效或接口失败时，
该平台步骤记录失败，其他平台仍按原流程处理。恢复后可运行 `bin/video wechat "<project>" --upload`
核对既有投稿并重试；已确认发布但尚未归入合集的作品会继续补加合集。

本机需安装 [ChannelsPublisher](https://github.com/liuxuehao/weixinshipinhao_publisher)
的 `channels_publisher.py` 和 `china_city_centers.py` 到 `~/.config/ai-video-factory/wechat/`，
并为该目录的 `.venv/bin/python` 安装 `requests` 和 `Pillow`，以便定时任务使用同一环境。
视频号助手扫码登录后，将目标账号会话的
Cookie 请求头内容保存到权限为 `600` 的 `~/.config/secrets/wechat-cookie.txt`。
可通过 `WECHAT_PUBLISHER_DIR`、`WECHAT_PYTHON`、`WECHAT_COOKIE_FILE` 覆盖这些路径。

## Harness adapters (v0.4.1)

The `video` CLI is the **stable harness-agnostic surface**. The repo ships
adapter files for the harnesses we officially support; every adapter
forwards to `video` (or to `bin/video`, a thin shell wrapper).

### Shell wrapper — `bin/video`

```bash
bin/video new "demo"
bin/video research "AI 思维链"
bin/video storyboard "AI 思维链" --from-research projects/.../research
bin/video preview --cwd projects/demo
```

Forwards every verb to `video` so any shell, Makefile, or CI script can
drive the pipeline with one binary.

### OpenCode — `.opencode/command/video.md`

OpenCode / Cursor / Claude Code / similar agentic harnesses that look up
`.opencode/command/*.md` will pick up `/video` as a slash command with
OpenCode frontmatter (`description`, `tools`) plus a markdown body
listing every verb, the canonical pipeline order, and the critical
invariants.

### pi / oh-my-pi — `.omp/commands/video.md` (v0.4.1)

The `oh-my-pi` coding agent (`@oh-my-pi/pi-coding-agent`, `omp.sh`)
discovers native slash commands under `<root>/.omp/commands/*.md`.
The repo ships:

```text
.omp/
  commands/
    video.md          ← /video slash command (native frontmatter: name + description)
  skills/             ← skill discovery
    <name>/
      SKILL.md
  settings.json       ← optional: enable /skill:<name>, skills.customDirectories
```

The `/video` command body is identical in spirit to the OpenCode one —
it documents the canonical pipeline, every verb, and the critical
invariants. The forwarder pattern is the same:

```bash
bin/video new "demo"            # /video new "demo" expands to this
node packages/cli/dist/index.js new "demo"   # equivalent
```

**Skills.** `.agents/skills/<name>/SKILL.md` is the canonical source
(per `skills-lock.json`); `.omp/skills/<name>/SKILL.md` is symlinked
from `.agents/skills/` so OMP's `native` skill provider picks them up.
The skill bodies are unchanged — only the directory layout differs.

### Why no auto-approval

Per doc §58 and §65, the workflow enforces a human gate between every
generator step and the next. The agent (whether OpenCode, OMP, or a
human at a terminal) calls the drafting verbs and surfaces the
artifacts; the human reads and `video approve`s before `video preview` ever
touches the render path.

### Adding a new harness

1. Create the harness-specific command file under the directory it
   expects (`.opencode/commands/`, `.omp/commands/`, `.claude/commands/`,
   `.gemini/commands/`, `.codex/commands/`).
2. Use that harness's native frontmatter shape.
3. Document the expansion pattern (`$ARGUMENTS` for OMP, positional for
   OpenCode/Claude) in the body.
4. The CLI stays the source of truth — never duplicate verb logic in
   the adapter file.

## Review Agent (v0.2.5)

`video review` produces three review YAMLs — Content / Visual / Technical —
before you publish. Per doc §31 each section has a per-field verdict
(`ok` / `warn` / `fail`) plus an `overall` verdict (`pass` / `warn` /
`fail`); the agent lists concrete observations in array fields (e.g.
`unsupported_claims`, `missing_assets`).

```bash
node packages/cli/dist/index.js review "AI 思维链"
# → projects/ai-思维链/review/{content-review,visual-review,technical-review}.yaml
# → runs/<id>.yaml with provider/model/prompt_hash/tokens
```

The Review Agent is read-only — it never overwrites a human edit. Read the
three YAMLs, decide whether to fix the script/storyboard, or run
`video preview` and proceed. **No automated gate is applied** (doc §32: agents
never have the final decision; only the human does).

### When to run

Run `video review` after `video script` + `video audio` and before `video preview`. If
any section's overall is `warn` or `fail`, fix the underlying issue (the
observations tell you what), then re-run.

### Closing the loop — `video revise` and `video draft --from-review`

The review agent is read-only: its findings never reach the article. Two commands
connect them.

```bash
node packages/cli/dist/index.js revise "AI 思维链"            # one targeted pass + a re-score
node packages/cli/dist/index.js draft --from-review "AI 思维链" # the same fix as a draft stage
```

Both resolve every content/visual finding to the passage it quotes (or the
scene/section + field it names), then the surgical reviser edits **only those
passages** — the rest of `article.md` survives byte-for-byte, including the
`characters:` block, the `hold_after_sec` timing and every frontmatter key.
`revise` is the short path (one revision + one judge call). `--from-review` runs
the full draft stage: the article on disk is the loop's seed, the review's
findings are applied in the first revision, the quality loop continues from
there (default budget: 2 attempts — the seed's judge call plus one revision;
`--max-attempts` raises it), `article-review.yaml` is written, the audio plan
and narration config are kept, and the storyboard is re-derived. A seeded
article is NEVER regenerated — the loop keeps the best revision and stops.

An article states each claim twice — in the prose section (what the human reads) and
in the scene narration (what the video says). A finding therefore gets **two**
targets, so both copies are repaired; fixing only the copy the judge quoted leaves
the article contradicting itself. The judge also reads a **freshly derived**
storyboard (in memory — the review agent never writes), so it never quotes wording
that a hand edit already replaced.

Findings are only repairable when they are anchored to text: every structured
finding carries `field` (`narration` / `caption` / `visual` / `section`) and
`quote` (the passage, verbatim). A finding that names a scene but not the text
inside it ("scene-07 is too dense") is reported and then set aside — the repair
path edits one quoted passage at a time.

The same two guarantees apply to `video draft`'s own quality loop: its judge's
findings go through the same surgical channel (both copies of a claim), and a
fact-check finding the research could not verify carries the no-source rule
("soften the claim — do not add a citation"), so the reviser cannot invent a
book title nobody supplied.

## Voice + Subtitle (v0.2.4)

`video audio` synthesizes real voiceover for the video using the Edge TTS
service (no API key needed) and writes per-scene WAVs + a captions file.

```bash
node packages/cli/dist/index.js script "AI 思维链"   # produces script/script.zh-CN.md
node packages/cli/dist/index.js audio "AI 思维链"   # synth + srt
# → projects/ai-思维链/assets/audio/scene-N.wav (one per scene, exact duration)
# → projects/ai-思维链/captions/zh-CN.srt
```

### Provider abstraction

- **`EdgeTTSProvider`** (default) — Microsoft Edge online TTS via a Python
  `edge-tts` sidecar (`packages/tts/python/tts_worker.py`; the JS
  `edge-tts-universal` transport hangs and was replaced). No API key. May
  fail offline; gracefully errors out with the provider name + status.
- **`FakeTTSProvider`** — silent WAV for tests + CI. Pass `--fake` to `video
audio` to use it (no network).

### Wiring audio into the preview

Once `video audio` has produced per-scene WAVs, add `audio: assets/audio/scene-NN.wav`
to the corresponding scene's `narration:` block in `storyboard.yaml`. The
existing `video preview` picks up real audio automatically (Remotion mounts
the `<Audio>` component for any scene with `audio` set).

### Cost

Edge TTS is free. There is no per-character or per-request cost.

## Script Agent (v0.2.3)

`video script` drafts a Chinese-language script for the video. Per doc §28,
the script follows the 7-section narrative spine:

> Hook → Problem → Explanation → Example → Comparison → Implication → Conclusion

The structure is a recommended default; the agent adapts it when you pass a
`--direction`.

```bash
export MINIMAX_API_KEY=...
node packages/cli/dist/index.js script "AI 思维链" --duration 40 \
  --from-research projects/ai-思维链/research
# → projects/ai-思维链/script/script.zh-CN.md (all 7 sections)
# → runs/<id>.yaml with provider/model/prompt_hash/tokens/cost
```

The script file is plain Markdown with one `## Section` per heading — easy
to edit in any editor. Pass `--lang en-US` to produce `script.en-US.md`
instead.

### Wiring it into the storyboard

```bash
node packages/cli/dist/index.js storyboard "AI 思维链" \
  --from-script projects/ai-思维链/script/script.zh-CN.md
```

The script's 7 sections appear in the storyboard prompt as supporting
context — the Storyboard Agent still produces its own draft (mapped to
the script's flow, but structurally free).

### Full v0.2 chain

```bash
video research "<topic>"        → research/{research.md, sources.yaml, claims.yaml}
video script "<topic>" \         → script/script.zh-CN.md (or en-US)
  --from-research ...
video storyboard "<topic>" \     → storyboard/storyboard.yaml
  --from-research ... \
  --from-script ...
video preview / video final        → MP4
```

Each step is independently editable; the agents never overwrite a human
edit without explicit re-invocation.

## Research Agent (v0.2.2)

`video research` gathers facts and source links about any topic before you draft
the storyboard. It produces three human-reviewable files in
`projects/<slug>/research/`:

- `research.md` — narrative with `> **Fact (source: ...):** ...` and `> **Opinion:** ...` callouts
- `sources.yaml` — provenance (url / title / accessed / snippet)
- `claims.yaml` — each claim tagged `fact` / `opinion` / `uncertain` / `needs_human`

Any `uncertain` / `needs_human` claim is surfaced at the top of
`research.md` under `## Needs human review` so you see them first.

```bash
export MINIMAX_API_KEY=...   # required for the default GLM provider + MiniMax web search

node packages/cli/dist/index.js research "AI 思维链" --duration 40
# → projects/ai-思维链/research/{research.md, sources.yaml, claims.yaml}
# → runs/<id>.yaml with provider/model/prompt_hash/tokens/cost
# → next: edit, then `video storyboard --from-research projects/ai-思维链/research`
```

### Web search

Enabled by default via MiniMax Coding Plan `/v1/coding_plan/search`.
Disable with `--no-web` if you prefer the LLM's training-data-only view
(useful for evergreen topics or when API budget is tight). If web search
fails, the output is still produced but `meta.web_search_failed: true`
in `runs/<id>.yaml` so the failure is visible — never silently fabricated.

### Consuming research in the storyboard

```bash
node packages/cli/dist/index.js storyboard "AI 思维链" \
  --from-research projects/ai-思维链/research
```

The research context is injected as supporting evidence; the Storyboard
Agent still produces its own draft (it doesn't replace the researcher's
work — it cites and weighs it).

## Storyboard Agent (v0.2)

`video storyboard` drafts a VDSL storyboard from a topic by calling an LLM
(MiniMax by default, GLM as fallback). The draft lands at
`projects/<slug>/storyboard/storyboard.yaml` for human review before
`video preview` ever touches it.

```bash
export MINIMAX_API_KEY=...   # required for the default MiniMax provider
export GLM_API_KEY=...        # enables fallback to GLM if MiniMax fails

node packages/cli/dist/index.js storyboard "AI 思维链" --duration 40
# → scaffolds projects/ai-思维链/, drafts storyboard.yaml, writes runs/<id>.yaml
# → next: edit, then `video approve storyboard`, then `video preview`
```

The CLI never logs the key, never writes it to disk, and never includes
it in `runs/<id>.yaml` (verified by an integration test that greps the
whole project tree).

### Which provider?

Default from `llm.config.yaml` if present, otherwise `minimax` for
`storyboard` role with `glm` as fallback (matches doc §6 example). Pass
`--model minimax` or `--model glm` to override for one command.

### What's intentionally NOT here yet

Per doc §66 dev order, v0.2 phase 1 ships ONLY the Storyboard Agent.
Research Agent (§55), Script Agent (§55), Voice/Subtitle (§56),
Review Agent (§57), and Pi Extension (§58) are subsequent phases —
each gets its own plan.

## Benchmark

`projects/benchmark-v01/` is the canonical v0.1 video: 6 scenes, 39 seconds,
zh-CN explainer about AI chain-of-thought. Run `pnpm run acceptance` to
verify it meets all §62.4 acceptance criteria.

## Visual & Publishing Quality (v0.4)

Seven quality wins shipped under the same human-gate principle:

- **Auto-captions from article** (`video draft`): every auto-generated
  storyboard now has `captions: { source: narration }`; opt out with
  `--no-captions`. Captions follow narration timing via the existing
  `writeCaptionsSrt` step.
- **Choosing what the caption overlay burns in** (`captions_source` in
  `article.md` frontmatter, default `narration`). The overlay is checked
  per CUE, and a long narration is split into several two-line cues, so an
  English scene of 150-220 characters renders in full. `captions_source:
caption` burns the scene's short `caption:` label instead — but that
  label already appears as the Pillow key-info banner at the top of the
  frame, so the bottom band would repeat the top and the viewer would
  get no subtitle. Leave it at `narration`. `no_captions: true` still
  turns the overlay off entirely.
- **Visual routing** (`packages/draft/src/visual-classifier.ts`): v0.12
  removed the 14 structured components — the first scene becomes the
  Title card and every other scene is `AnimatedIllustration` (the
  keyword-routing era ended: it appeared in only 13% of shipped scenes
  and mis-routed more than it helped).
- **Image prompt expansion** (any non-mock provider — `minimax` is the default):
  the article's 80-char `visual:` is rewritten into a 2-3 sentence
  prompt (subject · environment · lighting · composition · style)
  before `image-01`. Cached on content hash so re-runs are free;
  auditable via `assets/images/scene_N.prompt.txt`.
- **`--style <theme>` flag** (`video draft`): `style.theme: sunset-pop`
  instead of the hardcoded `dark-tech`.
- **Hook ↔ YouTube coherence** (`video youtube`): the article's hook is
  now part of the agent's input. The thumbnail prompt is checked
  against a banned-token list (`text` / `字幕` / `字体` / `logo文字` /
  `海报` / `界面` / `仪表盘` / …) and re-prompted once on a hit.
- **QA gate in `video final`** + **QA surfacing in `video status`**: error-
  level findings exit 1 (existing behaviour, preserved); the latest
  count is printed under `video status` so users see the gate without
  running `video qa`.
- **`video retrospect <project>`**: cheap LLM call that reads the last
  few `runs/*.yaml` + `qa/render-report.json` and writes
  `projects/<slug>/retrospect.md` with 3 specific edits to
  `article.md` for the next render.
- **CLI banner** (`video` / `video --help`): minimal-API quickstart appears
  above the verb list.

## License

Apache-2.0 — see [LICENSE](./LICENSE). The published npm package carries the
same licence.
