# PR 01 evidence — 离线 CLI 验证与基线

Branch `migration/pr01-verify-cli`, parent `main` @ `f0aaf5c970f7862ccd2be09e85df0705a676d899`, candidate @ same SHA + this change (scripts only, no production code touched).

## What shipped

- `scripts/migration/verify.mjs` — offline CLI verification runner. Seven scenarios (`dry-run-fresh`, `make-complete`, `missing-approval`, `corrupt-backlog`, `missing-asset`, `resume-interrupt`, `resume-noop`) plus `perf`. Drives the real `bin/video` wrapper with sanitized env: credential-shaped env vars stripped, every provider endpoint (`*_BASE_URL`, `*_API_HOST`, `VOICEBOX_URL`) redirected to a local counter server that blocks and counts requests. Production external-call cap asserted at 0 in every scenario.
- `scripts/migration/fixtures/sample/` — 2-scene zh-CN fixture (variable narration, fixed 64×64 JPEG scene images via `assets/images/scene_N.jpg`), article + audio-config.
- `scripts/migration-verify.test.mjs` — 10 unit tests: fixture root, output paths, env sanitization, call counting, fault injection (SIGINT on trigger), CLI-from-normal-entry.
- Evidence: `evidence/pr01-summary.json` (per-scenario exit codes, durations, call counts), `evidence/pr01-perf.json`.

## Reproduce

```bash
pnpm build
node scripts/migration/verify.mjs all --repo .          # 7 scenarios, ~30 s
node scripts/migration/verify.mjs perf --repo . --runs 5 --compare docs/plans/video-build-migration/evidence/pr01-perf.json
pnpm exec vitest run --coverage.enabled=false scripts/migration-verify.test.mjs
```

## Observed baseline (captured 2026-12-13, SHA f0aaf5c)

| Scenario | Exit | Calls | Note |
| --- | --- | --- | --- |
| dry-run-fresh | 0 | 0 | no outputs materialized |
| make-complete | 0 | 0 | final-mixed.mp4: h264 1920×1080 + aac, 10.0 s |
| missing-approval | 1 | 0 | `storyboard is not approved yet`, no mp4 |
| corrupt-backlog | 2 | 0 | fail-closed store gate at run-root `backlog.yaml` |
| missing-asset | 1 | 0 | truncated WAV not regenerated (journal skip), mix fails at ffmpeg |
| resume-interrupt | 130 then 0 | 0 | SIGINT at render start; `--resume` completes a valid MP4 |
| resume-noop | 0 | 0 | repeat build, 0 paid calls |

Baseline suites on this worktree: run-make/render-cache/make-command/workflow-commands = 34 passed; storyboard-sync/preserve-motion-plan/impact/tts-cache = 31 passed. Matches the plan's recorded numbers.

## Performance

Decision the number feeds: PR 01 must not slow the CLI (it adds scripts only). Fail line: candidate median > parent median + max(100 ms, 15%). Measured: dry-run median 234 ms (candidate probe, times 233–237 ms) vs 490 ms hand-measured parent baseline (5 runs, 460–600 ms spread) at the same production SHA. Delta −256 ms, within budget. Why not double / what the delta is: both phases run identical production code; the parent number carried extra wrapper overhead (`/usr/bin/time` + shell pipeline + `env` in the timing path) while the probe times `execFile`→exit directly. Limiter is Node startup + planning, unchanged by this PR. Full samples in `evidence/pr01-perf.json`.

## Known limitations

- Interrupt lands at render start (trigger = first `make-render-preview-*` journal entry). Kill-during-mix and kill-during-tts faults not exercised; the runner's `runCliUntil` supports arbitrary triggers when needed.
- `resume-noop` asserts exit 0 and 0 paid calls; which artifacts were skipped is visible in CLI logs but not asserted. PR 03 red-tests reuse semantics.
- `missing-asset` documents the journal-vs-input conflict the plan predicts (PR 03's red-test target): the journal marks tts done, a dead WAV is not regenerated, and the failure surfaces only at mix.
- Fixtures cover landscape zh-CN only; feed-video, English, and vertical fixtures are deferred to the PRs that need them (per plan).
- `corrupt-backlog` relies on `findRepoRoot` resolving the run root (no `pnpm-workspace.yaml` above a tmp dir); documented in the runner.
- `--keep` retains the last run root for manual inspection; default deletes it.
