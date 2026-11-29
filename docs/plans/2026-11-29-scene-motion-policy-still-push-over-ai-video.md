# Scene motion policy — still + push beats AI video

**Date:** 2026-11-29
**Status:** decided (evidence below)
**Scope:** which scenes of a story film get an AI-generated video background, and
which stay a still with a Remotion push
**Experiment:** `projects/the-last-leaf-extended/experiments/ai-video/`

---

## The finding

A 19-scene, 7m18s film (438 s) was built with **every still scene completely
frozen**: `kenBurnsScale` appeared zero times in the storyboard, and the shipped
scene mp4s measure a maximum pixel difference of 4 (pure codec noise) between
frame 200 and frame 400.

Meanwhile the repo has had `ImageBackground.kenBurnsScale` — a slow
camera push on the still — since CS-09, and `video motion --ken-burns <n>`
has always been the switch that writes it. **The capability was implemented,
documented, and never used.**

So the film was paying nothing for motion and getting none, while the obvious
alternative (an AI video background) costs `$0.04/s × 438 s = $17.52` for the
whole film at H3-Lite 768P.

## Measured: the free path carries the motion

Background-region motion, mean pixel difference between a scene's 6 s and 16 s
frames (240×135 grayscale; 0 = frozen):

| Variant | scene-03 motion | Cost |
| --- | --- | --- |
| Shipped film (frozen) | 0.59 | $0 |
| **Still + Ken Burns push 0.02** | **11.35** | **$0** |
| Hybrid: 6 s still+push / 9 s AI video / 6.15 s last-frame+push | 37.32 | $0.36 |
| Full AI video (H3-Lite 768P) | 36.20 | $0.85 |

The push reads as camera movement at a fraction of the cost. The hybrid's
extra motion over the full video is not better — it is the same kind of
motion for 42 % of the price.

## The narrative finding (scene-19)

Scene 19's subject is **a painting on a wall** — Behrman's last leaf, which the
scene's own narration says so: 「最后一片叶子落下的那个夜晚，是他把它画上去的」.

The H3-Lite clip turned the painted leaf into a real leaf drifting in the
wind. That is not a style nit: it contradicts the narration. A scene whose
subject is an artwork, a written document, or a memory must not animate its
subject.

## The policy

**Static close-ups use a still + a Remotion push. Always. $0.**

A still + push is the default for every scene whose subject does not itself
move. The push is `kenBurnsScale` on `ImageBackground` — already implemented,
already a documented human switch (`video motion --ken-burns 0.12`).

**A scene is EITHER a still + push OR a full video clip. Never a mix.**

The hybrid — a still head, an AI-video middle, a still tail — is what this
policy forbids. It is the worst of both: the seam costs a reframe jump, and
the middle inherits the AI segment's composition drift (measured below), so
the same character is drawn differently for the length of the middle. The
shipped film therefore has no hybrid scene; the scene-03 hybrid clip lives
in `experiments/ai-video/clips/` as the experiment record it is.

## The push was invisible: the travel was 7 px

The component's transform was `scale(1 + k*eased) translate(-k*60*eased,
-k*40*eased)`. The zoom was real — 12% at k=0.12 — but the TRAVEL was a
fixed pixel count: **7 px** on a 1920-wide frame. A picture that grows 12%
without moving reads as "the picture got bigger", not as a camera move; on a
TV it reads as a still frame.

The travel is now a share of the frame (`0.25 × width × k`), so at k=0.12
the picture moves 57 px — 3% of the frame width — and scales with the
resolution instead of drifting off-frame on a portrait render. The pan is
also proportional to `k`, so a still (`k=0`) does not drift at all.

Measured on the shipped scene-03 still (background-region pixel difference
between two frames 8 s apart, outside the film's head/tail fade):

| Push | Visible motion | Left / right crop | Top / bottom crop |
| --- | --- | --- | --- |
| 0 (the shipped film) | 0.08 | — | — |
| 0.05 | 32.5 | 69 / 23 px | 39 / 21 px |
| 0.08 | 36.4 | 107 / 36 px | 60 / 28 px |
| **0.12 (chosen)** | **37.8** | **160 / 46 px** | **90 / 34 px** |

The crop is taken from the frame's edges, not from its subject: at k=0.12
the stills keep their subject and lose only the outermost margin.

**AI video is reserved for scenes whose MOTION carries meaning, and only for
the seconds where it does — and only when the scene can absorb a change of
composition.**

A hybrid clip — still+push head, AI video middle, last-frame+push tail — is
NOT a permitted form: see the rule above. It was measured, and the numbers
below are why it is rejected rather than merely unused.

**Cost table for a 19-scene / 438 s film:**

| Approach | Cost |
| --- | --- |
| Still + push everywhere | **$0** (the shipped film) |
| Hybrid, 9 s of video per scene | $6.84 (not permitted — see above) |
| Full AI video, H3-Lite 768P | $17.52 |
| Full AI video, H3-Lite 480P | $10.95 |

## The second cost: the AI segment drifts off the film's composition

Measured on the shipped scene-03 hybrid, rendered through the repo's own
renderer and compared against the still version frame by frame (mean pixel
difference, 480×270 grayscale; 0 = identical):

| Time | Difference from the still version | What is on screen |
| --- | --- | --- |
| 1–5 s | 1.9 → 5.7 | still + push (only the camera moved) |
| 7–15 s | 19 → 39 | the AI segment — **the composition drifted** |
| 17–19 s | 38.9 | the tail, which inherited the AI segment's drifted frame |

The AI segment did not animate the drawn composition — it re-framed it. The
girl moved toward frame right and the shot tightened. The tail cannot repair
that, because the tail IS the AI segment's last frame (that is what makes the
middle→tail seam invisible).

So a hybrid buys continuity at the seams but inherits the AI segment's drift
in the middle: **the same character, drawn differently, for nine seconds.** In
a film whose consistency is its whole point, that is a worse defect than a
frozen frame.

## Cost of the wrong call

The experiment spent **$1.45** (scene-03 $0.85 + scene-19 $0.60) to establish
this. The recommended path spends nothing.

## Implementation notes

- **Do not** put an AI clip in `assets/video/scene_N.mp4`. That path is
  reserved for public-domain footage: the validator demands a
  `scene-video-source/1` sidecar with a `PD` / `CC0` / `PDM` licence and a
  1080×1920 portrait clip. AI output is neither, and writing a PD sidecar for
  it would be a false provenance claim.
- AI clips live in **`assets/ai-video/scene_N.mp4`** with a
  **`scene_N.source.json`** sidecar (`schema: scene-ai-video/1`) naming the
  model, the prompt, when it was generated, and what it cost. The validator
  enforces the same two duties as the public-domain path — the clip must be
  renderable (frame size, silent, covers the scene) and what made it must be
  recorded — with provenance in place of a licence. A clip here is a FULL
  scene: the renderer swaps the still for it whole, so a hybrid cannot be
  expressed through this path without the ffmpeg assembly the policy
  rejects.
- The renderer finds the clip by the same scene-number rule and swaps the
  still for it automatically, so **no storyboard edit is needed** and the
  human approval of the storyboard stands.
- `VideoBackground` now draws the Pillow title banner
  (`textOverlaySrc`), the same layer `ImageBackground` draws, so a video
  scene keeps its title. The still→video swap used to drop that prop
  entirely — every public-domain clip lost its banner.
- A `VideoBackground` scene does NOT get the scene's still bound as a
  background layer: the video is full-bleed, so the still would be a second
  invisible full-frame image — megabytes of base64 in the bundle.
- Generate **image-to-video** with the scene's own still as the first frame.
  Frame 0 then matches the shipped still exactly, so the cut does not jump
  and the ink-and-wash style cannot drift.
- H3-Lite caps a single generation at 15 s. A longer scene needs a
  continuation seeded with the previous segment's last frame — NOT the
  hybrid shape, which the policy forbids.
- `OffthreadVideo` must not run past the clip's end — pad the last frame.

## Reproduce

```bash
cd projects/the-last-leaf-extended/experiments/ai-video
set -a && source ~/.config/secrets/ai.env && set +a
node generate.mjs <n> <sec> prompt.txt          # one segment, i2v from the still
bash build-hybrid.sh                            # head | AI middle | tail
node render.mjs --mode push --push 0.12 scene-<nn>   # the free path
node render.mjs --mode video --clip clips/scene_<n>_hybrid.mp4 scene-<nn>

# How visible the push is, on the shipped still (fade-free: `cut`
# transition, sampled outside the film's head/tail fade):
node probe-push.mjs
# First/last frame of real scenes at a push amount, to check the
# framing survives the zoom:
node probe-frames.mjs 0.12 1,4,19
```

The script compiles the shipped storyboard **in memory** and renders into the
experiment directory — the project and its scene cache are never modified.
