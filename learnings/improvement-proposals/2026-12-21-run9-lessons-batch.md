# Improvement proposal — run 9 (2026-12-21)

Sources: `learnings/lessons.yaml` (8 lessons, 4 high-confidence), git log (recent
fixes), source verification in `packages/image-sources`, `packages/llm`,
`packages/audio-assets`. No `projects/*/qa`, `article-review.yaml`, or `runs/`
artifacts exist in this workspace (checked; directory absent) — evidence is
lesson-store only, so recurrence counts are 1 unless the lesson itself says
"recurring".

Ranking: (recurrence × blast radius) ÷ effort.

---

## 1. Cross-scene duplicate images in the source plan (Commons same-hit collapse)

- **Evidence** — lesson `render:24 scenes rendered only 9 unique images…`
  (high-confidence, 2026-12-18, project 没有和平条约的战争如何被-监督). Verified:
  `packages/image-sources/src/retrieve.ts:360-370` (`collectCandidates`) runs
  per-scene `searchWithFallback` with `candidates.slice(0, maxPerScene ?? 5)`
  and no cross-scene awareness; nothing downstream dedupes the final pick.
- **Proposed change** — in `collectCandidates` (or the matcher step that picks
  one candidate per scene), track chosen asset URL/file across scenes: when the
  same Commons hit is already picked, drop it from later scenes' candidate
  lists (fall through to the next distinct hit); if a scene has no distinct
  candidate left, set `mode: none` in `source-plan.yaml` so it renders as a
  generated/neutral visual instead of a duplicate. Add a QA warn in the render
  report when unique-image / historical-scene ratio < 0.5.
- **Expected effect** — eliminates the "24 scenes, 9 unique images" defect
  class before render; the current fix is manual md5 + YAML rewrite + re-make.
- **Risk** — matcher quality: dropping the top hit may pick a less relevant
  image. Mitigate by demoting (not hiding) duplicates and only after the first
  scene that used them. Cache keys unchanged (plan content is the input).
- **Effort** — M (one module + unit test in `image-sources`, one QA check).

## 2. Pool fallback must fall through on "no credits" provider errors

- **Evidence** — lesson `draft:openai's key has no credits, so the draft
  generator pool (openai|gemini|glm) crashes…` (high-confidence, 2026-12-18).
  Verified seam: `packages/llm/src/retry.ts:203-213` — only
  "fallback-eligible" errors fall through; `packages/agent-storyboard/src/
  agent.ts:104-110` threads `fallback` through `callStructured`. A
  quota/credit 4xx is apparently classified non-eligible, so the run dies
  instead of trying gemini/glm.
- **Proposed change** — in the eligibility predicate in `retry.ts`, classify
  402/429-with-quota-message ("credits remaining", "insufficient_quota",
  "balance") as fallback-eligible (still cooldown-recorded). Existing pattern
  at `retry.ts:186` (missing-key → fallback) is the template. Unit test:
  primary throws a quota error → fallback provider is called and wins.
- **Expected effect** — dead OpenAI key no longer kills draft/storyboard runs;
  removes the documented manual workaround `--model glm`.
- **Risk** — a genuinely quota-limited fallback chain now retries once more
  per provider before failing (bounded, one extra request). Watch that
  cooldown entries are still written so circuit-breakers learn.
- **Effort** — S (one predicate + tests in `packages/llm`).

## 3. SFX cues silently resolve to mock silence when no library dir exists

- **Evidence** — lesson `render:minimax male_announcer is clear… the two
  whoosh sfx cues resolved to mock silence again (no sfx library dir) —
  recurring gap across the channel`. Verified:
  `packages/audio-assets/src/providers.ts:29-60` — mock provider returns
  `mock://silence/1s` CC0 placeholders with no warning surfaced; the file
  provider (`providers.ts:100-141`) throws only on a missing *tag* inside an
  existing dir, and mock is used whenever no real SFX source is configured.
- **Proposed change** — when an SFX (not BGM) tag resolves via the mock
  provider, emit a QA warn (render report) naming the tag and the missing
  directory, and print a one-line console warn during mix. Keep silence as
  the audio result (render output unchanged) so this is not a render-contract
  change — it is visibility only.
- **Expected effect** — the channel-wide SFX gap becomes visible per film
  instead of discovered by ear; unblocks a later decision to curate a library.
- **Risk** — noise if some projects intentionally use mock; gate the warn on
  non-`--fake` runs. Marked `needs-human-design` only if the team prefers a
  hard fail instead of a warn (render-behavior choice).
- **Effort** — S (one warn path + test).

---

Not proposed this batch: image-prompt ethnicity/banknote lessons (prompt-style
guidance — belongs in the skill's pitfall section / operator-authored lessons,
not code) and the single-narrator judge nuance (owner explicitly overrode).
