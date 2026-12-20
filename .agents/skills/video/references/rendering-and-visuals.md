# Rendering And Visuals

### 人物姿势

画人物时默认先看姿势在缩略图里能否一眼读懂。动作、情绪或重量感需要强调时，可以把动势线、手势、表情或重心偏移推过写实幅度。交代哪只手、哪条腿或哪件家具在承重，给主要手势留出空隙，让手和脸完整入镜。安静的场景用较小但清楚的重心变化或视线，幅度由剧情决定。保留角色设定和剧本已经指定的动作。

### Scene art direction and component selection

Write each scene's `visual:` in `article.md` as a description of the
shot. Give it a visible subject, an action or state, and a setting or
composition detail. For example, “Close-up of a hand setting a blue cup
onto a worn wooden counter, with window light catching the handle.”

The old keyword router was retired. Words such as “timeline,” “quote,” and
“流程” are ordinary description text. They no longer select a diagram,
card, or other component. The default article-to-storyboard path picks
`Title` for the opening scene and `ImageBackground` for subsequent scenes.
With `channel_profile` set, the opening defaults to `ImageBackground` too.
Use an explicit scene `component: Title` or `component: ImageBackground`
when the scene needs a specific treatment.

`Title` overlays type on the generated image. Set the title treatment with
`video draft --title-style kai|brush`, saved as `title_style` in
`article.md`. `kai` is horizontal brush 楷 and `brush` is a vertical
running-brush column.

The Remotion registry also supports `Paragraph`, `CodeBlock`, `Image`,
`EndCard`, `Character`, `VideoBackground`, and `DoodleScene` for VDSL.
`video make` regenerates the article-derived storyboard, so edit
`article.md` to change the shot.

### 图片风格选用

新项目未指定 `image_style` 时，先用 `video prompts show image-styles.yaml` 浏览预设。根据题材、时代和情绪，选两到三个画面语言差异明显的候选，其中至少一个近期少用。比如都市悬疑可比较 `film-noir` 与 `german-expressionist-film`，生态未来题材可比较 `solarpunk` 与 `mid-century-modern`。

有试图环节时，用同一代表性镜头比较候选，保持主体、构图、参考图和模型相同。对照人物辨识度、氛围和字幕区，再把选中的风格写进 `article.md` 的 `image_style`。正片沿用选定风格，让不同项目之间有变化，同一部片内保持连贯。剪纸（paper-cut）与木刻（woodcut）静态感强、动态展示效果差，选题时降权，仅当题材确实需要且用户点名时才选（2026-12-20 用户反馈）

新增风格参考[《42 种艺术风格图鉴》](https://vault-studio-psi.vercel.app/md/wiki/sources/42-art-styles)。文人画可从现有 `ink-wash` 入手，工笔用 `gongbi`。苏联蒙太奇主要靠镜头之间的剪辑关系表达。第 33–42 项适用于写作和叙事。

### How a `visual:` line becomes an image prompt

`Title` and `ImageBackground` use scene images. When the pipeline needs
to generate one, it expands the `visual:` description with the selected
image style into one paragraph following a fixed six-part structure — **subject → scene → composition →
lighting → style → constraints** — which is the whole prompt contract:

| Part | What it must carry | Weak | Strong |
|---|---|---|---|
| Subject | one concrete thing a camera could film | "token counter" | "a hand tipping a jar of paper slips past the rim" |
| Scene | real setting, one action in progress | "about context" | "a blank sheet on a dark desk beside an open ring binder" |
| Composition | named shot + where the subject sits + three depth layers | "person in a kitchen" | "close-up three-quarter view from above, sheet in the left third, blurred keyboard in the near foreground" |
| Lighting | **one** concept: source, direction, quality | "dramatic lighting" | "warm desk lamp from the upper right, cool fill from the left" |
| Style | medium + linework/texture + palette | "beautiful illustration" | "flat vector, solid fills, navy / slate blue / amber, no gradients" |
| Constraints | the quiet overlay zone + exclusions | (omitted) | "keep the lower third quiet; no text, no letters, no labels" |

Two things decide image quality, in this order:

1. **Specificity, not adjectives.** Concrete nouns and directions are
   control; "epic, highly detailed, 8K" is noise the model ignores.
2. **A locked palette, reused in every scene.** Cross-scene consistency
   comes from the preset's palette and lighting philosophy, not from any
   single prompt. Each preset in `image-styles.yaml` names its exact colors
   and the expander is told to reuse them.

The expander uses `visual:` as the scene's art direction. When an image is
too generic, revise that field with the specific subject, visible action,
and framing you want. The field also informs archive sourcing and clip
prompts, and changes to it invalidate the scene image cache.

Edit the contract in `packages/prompts/prompts/draft-image-prompt.md` and
`image-styles.yaml`; `video prompts show draft-image-prompt` prints it.

**Gotcha — reasoning models.** The expansion LLM is reasoning-enabled, so
its raw response starts with a `<think>` block. `expandScenePrompt` strips
that before slicing to the character budget. If you ever see `<think>` in a
`scene_N.prompt.txt`, or in `.prompt-cache/*.json`, the strip regressed —
before that fix the thinking consumed the whole budget and the image model
received meta-commentary instead of the scene.

### Captions carry no background, and only one set of them per scene

Two hard rules, both from watching real output rather than from the spec.

**No plate.** Captions sit on a generated image, so whatever is behind them
changes every re-render. A background colour is only ever legible against
one particular picture, so legibility comes from the glyphs instead: a
four-way `text-shadow` outline plus a soft spread, in whichever direction
the theme's text colour needs (Rec. 601 luma; 7 of 9 themes are light-ink,
2 are dark-ink). Outline with `text-shadow`, **not** `-webkit-text-stroke` —
a stroke is painted centred on the glyph edge, so it thins the letterform,
and CJK horizontals are barely 2px wide at 35px. Type is
`CAPTION_FONT_RATIO` (0.032) of frame height ≈ 35px at 1080p, down from 0.042
(45px), which covered the image it was captioning. Shared by
`captionStyle.ts`, so `CaptionsOverlay` and `ImageBackground` cannot drift.

**What the overlay burns in: `captions_source`.** `article.md` frontmatter takes
`narration` (default) or `caption`. The overlay is validated against the
bottom safe area — a scene block of ≤4 lines × 24 CJK units (a visible cue
holds ≤2 of those rows), ASCII counting 0.5 — so an
English scene caps near 192 characters while English narration runs 150-220
per scene. `source: narration` therefore fails validation on nearly every
scene of an en-US article and `video make` refuses to render. Use
`captions_source: caption` for English: it burns the scene's short `caption:`
label, passes at any language, and stops a designed card printing its own
text twice. `no_captions: true` turns the overlay off entirely.

**One caption per scene, and the short label wins.** Two layers can draw a
caption: the `CaptionsOverlay` track, and `ImageBackground`'s own `caption`
prop, which `video make` fills from the scene's `caption:` field. Both draw
at the bottom of the frame, so when both fired the frame showed two
different lines printed on top of each other — unreadable, on every image
scene. `captionWiring()` in `Root.tsx` decides, and returns BOTH halves in
one call (`componentPropOverride` + `renderTrack`) so they cannot disagree.

Precedence: **the component's own caption wins**, because it carries the
`caption:` field — the human's short on-screen label, a few words per the
article spec — while the track falls back to the narration when
`captions.source` is `narration`, which is a sentence or two and far too long
to burn in. The track still owns every non-image scene, and any image scene
whose caption is empty.

Two traps when touching that wiring:

- `scene.props` is spread into `baseProps` **first**, so the decision has to
  actively *unset* `caption`. Inverting the override does not fail any
  assertion on `sceneCaptionOwner` — the component just silently loses its
  caption while the track stays gated off, and the scene renders with no text
  at all. This happened, and was caught by rendering a still, not a test.
- Assert that override with `toStrictEqual`, **not** `toEqual`. Vitest's
  `toEqual` treats `{caption: undefined}` as equal to `{}`, which makes the
  assertion blind to precisely the inversion it exists to catch.

Changing caption type or the halo? `packages/video-components/src/captionStyle.ts`
is the single source; both renderers read it. To eyeball it against a real
image, render one still over a project's `assets/images/scene_N.jpg` rather
than trusting the markup assertions.

### The opening beat: `lead_in_sec` on a scene

A scene may ask for silence **before** its narration — the opening beat that
keeps a video from slamming out on an empty frame with the voice already
talking. Set it per scene in `article.md`:

```yaml
  - id: scene_1
    duration: 10
    lead_in_sec: 1.2      # 0–10 s; the title card settles before the voice
```

What the pipeline does with it, end to end:

| Stage | Effect |
|---|---|
| TTS | 1.2 s of silence is padded into the FRONT of the narration WAV → the scene's measured length is lead-in + speech (+ hold). It is part of the TTS cache key, so changing it re-synthesizes that scene. |
| sync-durations | Writes `captions.speech_sec` = measured − lead-in − hold, i.e. the true SPOKEN length. |
| compiler | The burned caption cues are offset by the lead-in, so the text appears WITH the voice. |
| SRT writer | The external `captions/*.srt` is offset by the same amount — the SRT and the burned track cannot drift (CS-07). |

Gotchas: `lead_in_sec` reaches the storyboard only when it is **derived from
the article** — patching an existing storyboard does nothing, and patching
the article does nothing until `storyboard/storyboard.yaml` is removed and
re-derived (same rule as any frontmatter edit). The caption overlay draws
nothing before the first cue starts, so the lead-in is a genuine silence,
not a caption waiting on the voice.

### The film's head and tail fade through black

Every render fades in from black over 0.8 s and out to black over 0.8 s
(`edgeFadeOpacity` in `packages/video-renderer/src/Root.tsx`). The fade
belongs to the FILM, not to each scene — a per-scene render is a slice of
the plan, so the slice carries the film's frame count (`filmTotalFrames`)
and the renderer decides from absolute positions. Without that, every
scene flashed black at its own edges.

### Every render cache needs the thing that made it as an input

Three caches decide "can I reuse this?" — and each one was blind to a class
of change. The rule: **if an input can change the output, it belongs in the
cache key.** Bump the matching revision when you edit the thing it names.

| Cache | Key | Revision to bump | Set when |
|---|---|---|---|
| Scene mp4 (`scenes/*.mp4.json`) | fragment hash + `projectHash` + audio + `rendererRevision` | `RENDERER_REVISION` in `packages/video-renderer/src/scene-cache.ts` | any change under `video-renderer/src` or `video-components/src` that alters a frame |
| Scene image (`assets/images/scene_N.jpg`) | scene content + style + provider + `learnedDigest` + `promptRevision` | `IMAGE_PROMPT_REVISION` in `packages/draft/src/image-prompt.ts` | the brief expander prompt, its stripping rules, or its instruction text changes |
| Image brief (`assets/images/.prompt-cache/*.json`) | scene content + style + learned + `IMAGE_PROMPT_REVISION` | same | same |

✅ Blind spot FIXED (P1, 2026-10-24): the scene-mp4 key now includes the scene image's content digest (`imageHash`, hashed from the data-URI the compiled plan carries — decode-identical to the file bytes, so `video make --dry-run` parity holds via the shared `sceneImageDigest`). Legacy sidecars without `imageHash` invalidate exactly once on the next make. The `video qa` `stale-render` check remains as a backstop.

Why this bit us twice, on the same day:

- Changing the caption treatment left all **59** cached scene mp4s across the
  four shipped projects matching — no storyboard edit, no theme flip, no audio
  change, so every one would replay the old plate and 45px type. The change
  was invisible in any re-render.
- The `make --dry-run` impact table then reported **all 59 as "cached"**, so
  even the preview lied.

So `rendererRevision` is stored as an explicit sidecar field, not folded into
`projectHash`: the dry-run has no compiled renderPlan and must not rebuild one
to answer "will this re-render?" — it string-compares the same exported
constant the pipeline stamps. `projectHash` (theme/brand/geometry) still gates
freshness at make time and is deliberately not predicted by the table; it can
only force *more* work than the table shows, never less.

Do not bump a revision for a refactor with identical output — an unnecessary
bump re-renders every scene and re-synthesises every image. Hashing the source
tree instead would re-render on every comment edit, which is why these are
deliberately manual.

### MiniMax `image-01` request limits (verified 2026-10-17)

From the official `ImageGenerationReq` OpenAPI for `POST /v1/image_generation`
(`platform.minimax.io/docs/api-reference/image-generation-t2i`). Re-read
that page rather than trusting this table if you change the provider:

| Fact | Consequence here |
|---|---|
| `prompt_optimizer: boolean`, default `false` | Sent **explicitly** as `false`. The brief's palette lock and reserved overlay zone are the whole point; a server-side rewrite discards them. Opt in with `new MiniMaxImageProvider({ promptOptimizer: true })` to A/B the two modes on one scene. |
| `prompt` max **1500 characters** | The assembled prompt is brief (reserve-trimmed) + style suffix + cast block; `expandScenePrompt` reserves room for the cast block via `trailingBlockReserve`, and `MiniMaxImageProvider` throws locally rather than spending a request on a 400. |
| 8 aspect ratios only: `1:1 16:9 4:3 3:2 2:3 3:4 9:16 21:9` | `aspect_ratio` wins over raw `width`/`height`, so the provider maps to the nearest supported ratio. 1920×1080 → `16:9`. Pinned by test, not memory. |
| **One `subject_reference`** (added after the 2026-10-17 read; f7fb8eb) | image-01 takes exactly **one** character reference and rejects the request locally when a scene carries more — see the routing rule below. |
| **No `aigc_watermark` field** | A provider watermark cannot be suppressed via the API. The prompt-level `no watermark` rule is the only lever. |

### Scene-image provider routing by reference count (2026-12-12 rule)

Scene images route by how many cast references they carry:

| Scene | Provider | Why |
|---|---|---|
| no cast, 1 cast reference | `minimax` image-01 | one subject_reference slot is enough |
| **2+ cast references** | `minimax-h3` H3-Image (edit endpoint) | image-01 caps at 1; H3 takes **1–16** reference images, so every character keeps their approved likeness — do not slice references to fit |
| image-01/H3 failure | `cloudflare-minimax-h3` | same model billed via Cloudflare; also the generic availability fallback |

The mechanism is declarative: `routing.scene_image.reference_fallback` (llm.yaml) lists H3-Image behind image-01, and `generateWithChain` filters providers by `referenceCount <= maxReferenceImages` — a 3-reference scene silently drops image-01 and lands on H3-Image. `attachedCastReferences(chain)` returns the cap the caller slices to; with H3-Image in the chain the cap is unbounded, so nothing is sliced. The cast block names every attached reference image; characters beyond the cap keep their anchors in the brief only.

Two failure modes this replaces (both hit one film on 2026-12-12): `expandScenePrompt` dropping `trailingBlockReserve` (brief + cast block crossed the 1500-char cap; every cast scene rejected locally), and the reference cap filtering out the only provider ("no reference-capable image provider available" on every multi-character scene).

**Bind every character who is on stage — even when the picture line does not mention them.** A scene's `characters:` list is what attaches the approved sheet. A scene whose NARRATION puts someone on stage but whose `visual:` line lists only objects is the failure case: with no reference attached, the model invents the person from its own defaults. Measured 2026-12-20《黄狗回忆录》scene 20 ("她把额前一撮乱发掖好", unbound): the frame came back with an invented East Asian woman in a Chinese interior — in a 1906 New York film. Bind the character; the picture line may stay as it is.

**A locked provider that cannot carry every reference now fails loudly.** `image_provider: minimax` (image-01) takes ONE character reference; a scene with two of them used to lose the second silently. The run now stops with the fix in the message (`switch the lock to minimax-h3, cloudflare-minimax-h3 or openai`). `openai` and the h3 providers take many references, so the hybrid route's key model is never the reason a shot fails.

### The hybrid route — one model for ordinary shots, the key model for the hard ones (2026-12-20)

`image_provider: hybrid` splits ONE film across two models. Measured on 《酒友》(2026-12-20): MiniMax drew the snow, candle and fox close-ups well but dropped one of two characters in eleven frames and drifted a face between scenes; OpenAI held both characters but costs 79–95% more per frame. The route spends the expensive model only where the cheap one fails.

| Scene | Model | Rule |
|---|---|---|
| landscape, close-up, one character | `base` (minimax image-01) | the default |
| **two or more characters on screen** | `key` (openai) | image-01 drops one of them |
| `key_shot: true` in the scene block | `key` | the author marked this shot |
| a shot the reviewer rejected | `key` | the cheap model already had its chance — the pin lives in `assets/images/scene-routes.yaml`, so it survives the approval that clears the rejection |
| `image_provider: <model>` in the scene block | that model | the author's per-scene pin wins over every rule |

The pair lives in `routing.scene_image.hybrid` (llm.yaml): `base` and `key`. The RULES live in `packages/make/src/scene-image-routing.ts` — one implementation, read by the generation step, the dry-run impact table and the review sheet, so the table can never promise a spend the run does not make.

What the route changes in the rest of the pipeline:

- **The cache key names the model that will draw the scene.** A scene moved to the key model has a different picture identity, so it regenerates; every other scene stays cached.
- **The style-drift gate accepts the declared pair.** `assertUniformImageServing` still fails on a THIRD model family — the hybrid is a declared mix, not a free-for-all.
- **The impact table prints the split** (`by provider: minimax → scene_1, scene_3; openai → scene_5`) before the spend.
- **The review sheet labels every shot** with its model and the reason.
- **`video visuals --reject <n>` pins the shot to the key model** (hybrid films only) and writes `assets/images/scene-routes.yaml`. The pin is a project file, not a checkpoint field: the approval that clears the rejection must not send the shot back to the cheap model. The article's own per-scene `image_provider:` pin wins over the file.
- **Credentials are checked before the spend**: a key scene without `OPENAI_API_KEY` fails the run instead of half-drawing the film.
- Character sheets (定妆图) are the other half of the scheme — `video character sheet <id> --provider openai` draws the turnaround every scene's likeness leans on.

**Iterating on a bad image.** Change one instruction at a time, then
`video make <project> --dry-run` to see which scene images that change would
regenerate before anything is spent. To re-render one rejected scene:
`video visuals <project> --reject <scene> --reason "<why>"` records the
reason and force-regenerates that scene, and writes a Pillow contact sheet
to `assets/images/contact-sheet.png` for review. `video approve visuals
<project>` freezes the set; add `require_visual_approval: true` to
`article.md` frontmatter to make `video make` enforce it.

### The thumbnail inherits the film's own pixels (2026-12-07)

Text style contracts (the v0.10.3 suffix) could not stop the thumbnail
reading as a different film. `video thumbnail` now auto-picks
`assets/images/scene_1.jpg` and rides the minimax-h3 edit chain — the
prompt (`THUMBNAIL_REFERENCE_BRIEF` + `applyVisualIdentity`) tells the
model to KEEP the frame's medium/palette/linework/lighting and
re-compose as a cover. Precedence: explicit `--reference` > auto-picked
`scene_1.jpg` > text-only; an explicit `--provider` (one a frame cannot
help, i.e. anything but minimax-h3) stands the auto-pick down and drops
an explicit reference loudly. The frame never goes to `minimax`
(image-01): its single reference slot is a character likeness, and a
style frame would be misread as a person. Reference-chain failure fails
loudly — retry with `--no-auto-reference` for a text-only cover.

### Generated images carry NO readable text

**Hard rule. Image models cannot render writing — they emit
confident-looking gibberish, and CJK comes out worse than Latin.**

Observed failure (`projects/skill-vs-agent`, `image_style: editorial`): three
consecutive scenes returned full two-page spreads of fake paragraphs, and a
fourth came back as a doodle sheet captioned *"LAGH'S KEY OF OURAMMING
BEAGY…"*. A `no text` suffix on the prompt did not prevent it.

**The line is drawn at READABILITY, not at the presence of marks.** What
fails is a viewer-readable sign, title, UI or watermark. What passes is
marks the viewer cannot make out — the texture of a printed page at a
distance, blurred impressions, a page of dense illegible strokes, a small
seal whose characters cannot be read. Those read as a page or a signature,
which is what the scene wanted. Acceptance: **if the audience cannot tell
the marks are wrong or odd characters, it passes.** `projects/写好小说`
scene_14 (a manuscript covered in dense illegible strokes, three marker
notes, a reader's finger) is the reference case.

| Never put in a `visual:` line | Write this instead |
|---|---|
| "a poster reading '思考链'" | "a printed poster with indistinct marks" |
| "a screen showing the title 思维链" | "a screen with blurred unreadable content" |
| "a shopfront sign saying 杂货" | "a shopfront with an unreadable sign" |
| "a page of handwritten notes" | "a page covered in vague scribbled lines" |
| a readable title, sign, UI or watermark | omit entirely, or make it illegible |

The rule is enforced in `styleSystemBlock()`
(`packages/draft/src/image-style.ts`), which injects these constraints into
**every** prompt expansion on top of each preset's suffix.

Treat every exclusion as an instruction, not a guarantee — the model still
occasionally produces words. Anything that must be legible is drawn by the
renderer instead.

**Division of labor** — never let a model draw what a renderer can place:

| Owner | Content |
|---|---|
| Image model | subject, environment, lighting, palette — **never text** |
| Remotion components | scene layout, title overlays, captions, and media playback |
| Pillow, or YouTube Studio | any legible text that must exist |

> **Pillow caveat (v0.12):** the Pillow text-overlay pass is BACK, as a
> step separate from image generation. `video make` runs
> `scripts/pillow-text-overlay.py`, which writes a transparent banner to
> `assets/images/text/scene_N.png` and the renderer composites it ABOVE the
> background image (storyboard prop `textOverlaySrc`). The banner holds two
> lines: a key-info headline and — since 2026-11 — a BULLET line that only
> appears when the scene's narration really enumerates (three or more
> parallel segments, averaged ≤9 chars: "一次代码复盘 · 一个已合并的PR ·
> 一次故障演练"). The old first-sentence subline is gone (user note: it
> duplicated the bottom caption track — bullets or nothing). The same scan
> runs in `extractEnumeration` (packages/draft/src/visual-builders.ts) for
> the title card: the small line under the big caption is bullets or
> nothing, and the film's title no longer appears on the card at all.
> The headline is picked by priority — `visual.props.text_overlay` →
> `visual.props.caption` → `visual.props.text`/`title` → captions text —
> so with no `text_overlay` it shows the SAME short label the caption
> overlay burns at the bottom of the frame, and the frame prints that line
> twice. That duplication is the current house style (every shipped
> project shows it); set `visual.props.text_overlay` per scene to a
> distinct curated line to avoid it. `contact_sheet.py` is the only other
> Pillow pass and it draws review labels, not production text.

### Visual asset guardrails (v0.8)

Three guardrails around the least-reviewed part of the pipeline. Plan: `docs/v0.8-visual-guardrails-plan.md`.

**Content-keyed image cache (G1).** Every generated `assets/images/scene_N.jpg` carries a `scene_N.cache.json` sidecar hashing its inputs (visual line, `image_style`, provider, geometry). Editing a scene's `visual:` line, flipping `image_style`, or changing a ref image **deletes the stale jpg and regenerates it on the next `video make`** — pre-v0.8 the cache keyed on file existence, so edits never propagated. Pre-existing images without a sidecar are *adopted* (kept + sidecar written), so upgrading never re-spends. Run `video make <project> --dry-run` to see exactly which images regenerate before spending.

**Keyframe review (G3/G4, opt-in).** Add `require_visual_approval: true` to `article.md` frontmatter, then:

```bash
video visuals <project>                              # generate + contact sheet (assets/images/contact-sheet.png)
video visuals <project> --reject 7 --reason "太暗"    # force-regenerate one scene this run
video approve visuals <project>                      # freeze the current set into checkpoints/visuals.yaml
```

`video make` then refuses to render until the on-disk image set matches the approved checkpoint, naming the stale scenes. Gate off (default) ⇒ `make` behaves exactly as before. Reject requires an existing approved checkpoint; rejections force-regenerate on the next `video visuals` run.


### Historical pictures for the scene art

A history film used to invent every face, every artifact and every battle
from a text prompt. `video make` now looks for a **real, freely-licensed
picture** of the thing each scene shows, and uses it in one of two ways.

| Mode | What happens | Cost |
|---|---|---|
| `direct` | the archive picture IS the frame — it becomes `assets/images/scene_N.jpg` | no image model at all |
| `reference` | the picture is attached to the request as a reference; the model draws the scene in the film's style | one image call (MiniMax-H3 edits) |

In practice `direct` is what reaches the screen: a reference needs a
provider with an edits endpoint, and the only one that had it could not
serve images. A `reference` plan therefore falls back to `direct` — the
picture becomes the frame — rather than being dropped.

**The flow.** One LLM call per video (`packages/prompts/prompts/image-source-plan.md`)
reads every scene and marks which ones are about a real historical subject,
what to search for, and which mode fits. Only the scenes it marks historical
spend a network round-trip — a modern or abstract film pays nothing. The
retrieval then queries **Wikimedia Commons** (the license comes with the
file record), **Wikipedia** article leads (license resolved through
Commons), the **Met / Smithsonian / Openverse** open-access collections, and
the **project's own pictures** (`assets/figures/`, the character bible's
reference sheets).

A second LLM call per video (`image-source-match.md`) then picks the
picture that really depicts the subject. An archive matches STRINGS, and a
query for 唐高宗 李治 comes back with `Gaozong of Song.jpg` — a Song
emperor with the same temple name. The matcher reads both the subject and
the returned titles, and may answer "none": a missing picture is better
than a wrong one.

If the matcher call itself fails (provider down, rate limit), no planned
scene gets an archive picture: each one is generated without it, and a
frame borrowed on an earlier run is regenerated the same way. The search
order never stands in — for the query "red ochre" its first hit was a
museum figurine, and with no reference-capable provider that picture became
the whole frame. Footage follows the same rule: a failed
`video-source-match` call leaves every planned scene with its generated
image instead of the first clip.

**License rule (strict).** Only public-domain / CC0 / PDM pictures enter
the pipeline. CC-BY and CC-BY-SA are rejected — a credit line nobody
maintains is a rights problem waiting to happen. Every borrowed picture is
recorded in `assets/images/scene_N.source.json` (machine-readable) and in
`assets/images/ATTRIBUTION.md` (one row per picture, with its author,
license and source link).

**Turning it off.** `--image-sources off` on `video make` / `video
visuals`, or `historical_images: off` in `article.md` frontmatter. Default
is `on` — the feature runs for every film, and the plan still decides
which scenes are historical (a modern film plans nothing and pays nothing).

## Write image-to-video footage prompts

Prepare these inputs for each shot and give them to a vision-capable model.

| Input | Requirement | What to provide |
| --- | --- | --- |
| `first_frame` | Required | Attach the approved image showing the starting pose, framing, and visible contact points. Check those details before using a newly generated frame. |
| `action` | Required | Describe the action the viewer must see, in order, including when key contacts begin, change, or end. |
| `end_state` | Required | Write one sentence describing what the viewer should see just before the cut. Add a hold instruction when the edit needs extra usable frames. |
| `last_frame` | Optional | Prepare an approved endpoint image when exact visual continuity matters, such as a match into a close-up. |

Label any accompanying character or style references by role. For `READY`,
send `video_prompt` and the approved `first_frame` to the footage provider.
Send `last_frame` as a native endpoint input only when the shot needs exact
endpoint control and the selected model and integration support that input.
Otherwise keep the image as a review reference. Use `editor_checks` to review
the clip in either case. For `NEEDS_REFERENCE` or `NEEDS_BRIEF`, resolve the
issue before submitting the shot.

```text
You write concise, shot-specific image-to-video prompts for an editor.
Use first_frame to establish the visible starting state, including pose,
object placement, framing, contact, light and style. Use action to determine
what happens and in what order. Use end_state to determine what must be
visible before the cut and whether to hold it. When last_frame is supplied,
use it to check the intended endpoint and describe any essential visible
details in the prompt so it works with first_frame alone. Use optional
character and style references for their assigned roles.
If a reference disagrees with the first frame, follow the first frame for
the visible starting state. If first_frame is missing, action requires a
different starting state, or last_frame conflicts with end_state, return
NEEDS_REFERENCE and ask for the specific frame or correction.

Anchor the shot on one focal subject and one primary action. Give the subject
an identifying visible detail and place it in the frame when that helps the
viewer follow the movement. Describe the few visible beats in sequence from
the starting pose to the final hold. For contact, name the limb and prop,
where contact starts, and whether it stays, moves or ends. Use anatomical
left or right when clear. Otherwise use a visible role, such as “the hand
gripping the cup handle.” Use “screen left” or “screen right” for positions
in the image.

When the brief requires a specific hand, trace it from the visible shoulder
through the elbow and wrist to the grip. Verify that the hand orientation
matches that arm. If the side or connection is ambiguous, or the hand
orientation is incompatible with the arm or grip, return NEEDS_REFERENCE
and request the specific framing or pose correction. When both hands are
visible, state each hand’s role if it matters to continuity.
For example, the right hand lifts the bag in the same grip while the left
hand stays on the raised knee. Include the required hand and contact in
the editor checks.

If a detail is unclear but the action can still be described reliably,
use an unambiguous visible descriptor. If the first frame conflicts with
the required starting state, or an obscured limb or contact point makes
the action impossible to specify reliably, return NEEDS_REFERENCE and
state exactly what must be visible or changed. If action or end_state is
missing or leaves the primary action or required cut point unresolved,
return NEEDS_BRIEF and state the ambiguity.

For a usable shot, write one short paragraph in this order:
visible starting pose, contact and shot size → action beats and any camera
move → cut or final hold → shot-specific continuity.

- Use the supplied timing. When action gives beat times, place those times
  next to their actions. A total clip duration alone does not establish
  intermediate timestamps. Without beat times, use relative order and a
  visible cut cue when needed. Describe the final hold in terms of visible
  limb position, prop position and remaining contact, where relevant.
- Describe the shot size and whether the camera holds or moves. If the brief
  leaves motion open and the action reads from the current framing, keep the
  camera fixed. When a move is needed, describe one path and what it keeps
  in view. Specify focal length, depth of field or a focus change only when
  the brief or visible framing supports it and it matters to the shot.
- Carry forward visible setting, lighting direction, shadow or reflection
  cues, palette, and style details that need to stay stable. Name only what
  matters to the action or continuity. Describe style through visible
  qualities, such as colored manga ink contours and cel shadows, or ink-wash
  edges and paper grain. Preserve any explicit changes cued by the brief.
- Phrase continuity as observable guidance, such as “the left hand stays on
  the knee” or “the window light and shadow direction stay fixed.” When a
  likely failure still needs an explicit negative instruction, add a short,
  shot-specific clause within the paragraph, such as “no hand swap” during
  a lift or “no exposure flicker” across a held shot. Preserve any required
  on-screen text.

Return:
- status: READY | NEEDS_REFERENCE | NEEDS_BRIEF
- video_prompt: one paragraph for READY; otherwise null
- editor_checks: two or three observable pass criteria for READY, covering
  the order of key contacts, the final state and any required hold, and the
  most important continuity constraint; otherwise an empty list
- issue: null for READY; otherwise one sentence stating what to change
  in first_frame or last_frame, or clarify in action or end_state
```

For a standalone cup placement, attach a `first_frame` showing the hand
gripping the handle with the cup bottom visibly above the table. Set
`action` to “Lower the cup until its base rests on the table, then release
the handle and move the hand slightly away.” Set `end_state` to “The cup
rests on the table and the hand is clear of the handle, holding until the
cut.” Omit `last_frame` for this shot. If the next shot cuts to a close-up of
the same cup, prepare a `last_frame` fixing its position and handle
orientation to match. For either setup, review the action in playback and
confirm that the base makes contact before the fingers release.

## Archival and generated footage

Use `video make --video-sources on` for archival footage. Choose a clip that
shows the actual subject and era. Keep the still when the available footage
only matches the keywords.

The [source pipeline](../../../../packages/video-sources/src) owns retrieval,
licence filtering, preprocessing and attribution. Run
`video validate <storyboard.yaml>` to check the project's media against the
[footage validation rules](../../../../packages/vdsl/src/validate-project.ts).

Review the rendered transition between stills and clips for visual continuity.

**Before spending on one, read
`docs/plans/2026-11-29-scene-motion-policy-still-push-over-ai-video.md`.**
It measures what a still + a Remotion Ken Burns push costs ($0) against what
an AI segment costs ($0.04/s), and it records the defect that decides most
cases: an AI segment does not animate the drawn composition, it RE-FRAMES it
(the same character ends up drawn differently for those seconds, and the
following still cannot match it). A scene whose subject is an artwork, a
document, or a memory must not animate at all.

**Gotchas.**

- *A rich query finds nothing.* An archive ANDs its terms: `唐太宗` returns
  five portraits, `唐太宗入军图 尉迟乙僧 绢本设色` returns none. The
  retriever therefore widens the search — planned query, then the bare
  subject, then single terms — and stops at the first real archive hit.
  The project's own pictures answer every query, so they cannot be that
  signal.
- *A reference needs an edits endpoint.* Only MiniMax-H3 takes a reference
  image — and its image API answers `400 bad_request`, so in practice a
  reference could never reach a provider. **A reference plan now becomes a
  `direct` plan instead**: the picture becomes the frame (if it may be), and
  the run log says so. A cast sheet still cannot be the frame, so that one
  is dropped.
- *The plan and its outcome are written down.* `assets/images/HISTORICAL.md`
  records what was planned for every scene and what each scene got — the
  scenes that asked for a picture and got none included. The console lines
  are gone when the run ends; this file is the durable record.
- *The picture is part of the image cache key* — so a different picture
  invalidates that scene's image, and a scene with no picture keeps the
  key it had before the feature existed (no mass re-spend on upgrade).
- *A cast sheet is never the frame.* The character bible's reference sheets
  inform a generated frame; showing the drawing instead of the person is
  not what the scene needs.
- *Name the subject the way the archive catalogues it.* A Chinese video about
  a non-Chinese subject must search the archive's name: `毛奇` is a Qing
  naval officer in the archive, the Prussian field marshal is `Helmuth von
  Moltke`.
