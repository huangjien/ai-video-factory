# PR 07 evidence — 将配音编辑移到合成前

Branch `migration/pr07-voice-cast-first`, parent `2049e26` (PR 06 merged into `huangjien/pstack1`).

## Structure that changed

The make pipeline's step order: `voice-cast` now runs FIRST — before `sync-storyboard` and before `tts` — instead of after TTS. Two structural changes follow:

- The reported-speech rewrite (article.md → quotes, with `article.md.bak`) lands BEFORE the storyboard ever exists; the single `sync-storyboard` derives from the confirmed text. The old rewrite → re-sync → re-TTS loop is deleted structurally (there is no second TTS step to run).
- The narrator resolution is hoisted into `resolveNarrationProvider()` — one deterministic resolution shared by the voice-cast stage (which needs the narrator's voice before TTS exists) and the TTS step. Previously the stage read the narrator from the TTS step's output, which is why it had to run second.

## Red → green (verbatim)

```
Failed Tests 2 (run-make STEP_ORDER × 2)   ← red: voice-cast expected before sync-storyboard/tts
Tests  1 failed | 239 passed (240)          ← progress.test.ts order pin (updated)
Tests  240 passed (240)                     ← green
Tests  49 passed (49)                       ← voice-cast + voice-cast-stage + voice-cast-dub + narration + run-make
```

## Real CLI (runner, 15/15 scenarios)

New `voice-cast-order` scenario: on a fresh fixture, `voice-cast` runs before the first `▷ tts`, exactly ONE `▷ tts` step occurs (no re-synthesis loop), and the resume reuses all narration (`tts: 2 cached, 0 synthesized`). All 14 prior scenarios pass unchanged.

## Preserved behaviors (plan §交付)

- 单人旁白: no quotes → `single` decision, unchanged.
- `--voice-cast off`: stage skipped by mode, unchanged.
- 已批准角色绑定: `cast:` bindings still resolve from the workspace 角色圣经 (unchanged code path).
- 已有 per-scene WAV / 语言版本: untouched by the reorder (TTS cache identity unchanged since PR 04).
- 回退行为: no model / no advice / invalid rewrite → single-voiced, unchanged (the stage never fails a render).
- 顾问不可用: `--fake`/mock → advisor null → single, unchanged.

## Planned behavior deltas (not silent)

- Step order changes (voice-cast first) — visible in every make log and in `report.steps`.
- The rewrite now re-derives the storyboard ONCE (before visuals) instead of twice (before TTS re-run); visuals/captions/overlay spend is unchanged because dialogue rewrites never touch visual lines.

## Known limitations (review-gated item for the operator)

- The rewrite still AUTO-APPLIES per the reviewed rule in `voice-cast.ts` ("the model advises, the rule decides"). The plan's "让人工能检查建议和批准修改" is served by reviewable artifacts — `article.md.bak`, the voice-cast run receipt, and the `article.md: N reported line(s) turned into quotes` line — but an INTERACTIVE approval gate (propose → human accepts → build) would need a new checkpoint stage in the workflow state machine. That is a CLI-semantics change this PR defers deliberately; decide on return.
- The advisor-driven rewrite path needs a live model; offline fixtures cover the quoted-dialogue multi-voice decision and the single/no-advisor paths. Reported-speech fixtures with a live advisor land with the operator's review round.

## Performance

Dry-run median 266 ms vs 239 ms parent (+27 ms), within the max(100 ms, 15%) budget — the delta is the hoisted narrator resolution now running on every make (it previously ran inside TTS; net work is unchanged).

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/make/ packages/cli/src/make-command.test.ts packages/cli/src/workflow-commands.test.ts scripts/migration-verify.test.mjs
node scripts/migration/verify.mjs all --repo .
```
