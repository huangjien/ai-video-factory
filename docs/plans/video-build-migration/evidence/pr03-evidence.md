# PR 03 evidence — 恢复时按当前输入判断复用

Branch `migration/pr01-verify-cli`, parent `b7fc2f3` (PR 02 evidence commit).

## What was broken

`runStep` skipped any step whose journal record said `succeeded` and whose output files existed (`stepAlreadyDone`) — reuse judged by success records + file existence, blind to current input. Observed end-to-end in PR 01's baseline: a truncated scene WAV passed the journal skip, and the failure surfaced only at mix (dead audio under the scene).

Root cause: the journal (a trace) was used as a reuse oracle. Per-input caches already existed (tail cache for render/mix, per-scene TTS sidecar) but the journal branch short-circuited them on every `--resume`.

## Fix

- `runStep` no longer skips on journal proof (the `stepAlreadyDone` branch is deleted from `runStep`, the function deleted from `make-journal.ts`, the re-export dropped from `@video/make` — no remaining callers). The journal keeps its diagnostic role: `report.resume.stoppedAt` still says where the last run stopped.
- Every step now judges by current input: tail-cache steps (render-preview, mix) hash their declared inputs; tts, generate-visuals, and render run their internal per-scene caches; steps without a trusted cache identity (sync-storyboard, text-overlay, voice-cast, sync-durations, captions, audio-assets) recompute — plan-sanctioned.
- TTS trusted identity gains an output half: the sidecar (`scene_N.wav.json`) records `bytes` (WAV size at write time); a cache hit now requires `meta.cacheKey === key && stat.size === meta.bytes`. Sidecars without `bytes` predate PR 03 and re-synthesize once.
- `runTts` returns `{ outputs, synthesized, cached }`; `report.tts` carries the per-scene counts; the CLI prints `tts: N cached, M synthesized` (user-visible spend line).

## Red → green (verbatim)

```
Tests  2 failed | 9 passed (11)     ← red: journal skip, no report.tts
Tests  50 passed (50)               ← green: run-make + render-cache + tts-cache + impact + storyboard-sync + sync-durations
Tests  233 passed (233)             ← full packages/make + CLI entry suites + runner units
```

New contract tests: unchanged inputs → `report.tts.synthesized === []`, cached = both scenes; narration edit on scene_2 → `synthesized === ["scene_2"]`, `cached === ["scene_1"]`. `resume.stoppedAt` diagnostic preserved.

## Real CLI (runner, all 10 scenarios pass)

`missing-asset` flips from the PR 01 baseline (exit 1, mix failed, WAV dead) to the PR 03 contract: `--resume` re-synthesizes scene_1 (`1 cached, 1 synthesized` on the CLI output), the build completes, and the repaired MP4 is valid (ffprobe h264 1920-wide). `resume-noop` holds: exit 0, 0 external calls, per-scene render cache shows `scene-01: cached, scene-02: cached`, mix 0 s — 0 scenes re-rendered, 0 mixes of changed audio. `resume-interrupt` unchanged (SIGINT mid-render, resume completes).

## Performance

Dry-run median 234 ms vs 234 ms parent baseline, delta 0 — within budget. No-change resume (`resume-noop`) costs 7.5 s vs 6.1 s fresh build: the delta is step bookkeeping (text-overlay PNG rewrites, captions rewrite, sync-durations remeasure, render QA), not paid re-work — the plan's cap is counts, and they are 0 (0 synthesized, 0 scenes re-rendered, 0 external calls).

## Known limitations

- Sidecars written before PR 03 lack `bytes`: every existing scene re-synthesizes once on the next build, then the identity is trusted. This is the plan's "缺少可信缓存身份的步骤重新计算" applied to TTS.
- Render/mix reuse still keys images by file stamp (mtime), so steps that rewrite files each run (text-overlay) keep the tail cache honest only because scene content hashing absorbs the churn. Content-hash unification across visual inputs is PR 06's scope.
- The dry-run impact table derives TTS reuse by its own copy of the rule; unifying that derivation is exactly PR 04 (共享 TTS 判定).

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/make/ packages/cli/src/make-command.test.ts packages/cli/src/workflow-commands.test.ts scripts/migration-verify.test.mjs
node scripts/migration/verify.mjs all --repo .
```
