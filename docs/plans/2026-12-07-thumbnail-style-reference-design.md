# Thumbnail style match — reference-frame edit (2026-12-07)

## Problem

`video thumbnail` generates from text alone. v0.10.3's `applyVisualIdentity`
appends the style preset suffix + setting to `youtube/thumbnail-prompt.txt`,
but a text contract cannot pin palette/medium: the thumbnail still reads as a
different film. The video's actual frames (`assets/images/scene_N.jpg`) — the
ground truth of its look — never reach the generator. `--reference` (H3 edit
mode) exists but is opt-in and unused by default.

## Decision (user-approved 2026-12-07)

Approach A: auto reference-frame edit, defaulting on for both `video thumbnail`
and the auto-generate inside `video youtube --upload`. Frame pick: deterministic
`assets/images/scene_1.jpg`.

## Mechanics

- `resolveThumbnailReference()` (pure, exported): explicit `--reference` >
  auto-picked `scene_1.jpg` > none. Auto-pick requires the caller to opt in
  (`autoReference: true`) and no explicit `--provider` (`providerExplicit`) —
  a human's explicit provider choice wins for that run.
- With a frame attached, the chain always keys on `minimax-h3`
  (`providerChain(route, "minimax-h3", true)` → fallback
  `cloudflare-minimax-h3`, both reference-capable). image-01 (`minimax`) is
  never handed the frame: its single reference slot is a character likeness,
  so a style frame would be misread. If the reference chain fails, generation
  fails LOUD (null + hint to retry with `--no-auto-reference`) — no silent
  text-only fallback art.
- Edit-mode brief prepended to the base prompt: keep the reference's exact
  medium/palette/linework/lighting, re-compose as a thumbnail. The v0.10.3
  style suffix stays as the redundancy net.
- CLI: `--no-auto-reference` disables the pick; `--reference <path>` overrides
  it. youtube path passes `autoReference: true` (its `providerName: "minimax"`
  is a default, not a human choice — hence the explicit flag, not presence of
  providerName).
- Routing: `thumbnail.reference_fallback` gains
  `minimax-h3: [cloudflare-minimax-h3]` and the reverse (was empty).

## Non-goals

No per-scene frame ranking; `scene_1.jpg` (title card) is the film's face and
deterministic. No text-side prompt-authoring change (approach C) — revisitable
if edit mode shows prompt-quality gaps.
