# PR 09 evidence — 精简重复工作流和文档

Branch `migration/pr09-cleanup`, parent `2f5cb1d` (PR 08 merged into `huangjien/pstack1`).

## Inventory result (the plan's caller audit)

The migration PRs (01–08) deleted their own dead code at landing time — the inventory found NO caller-less internal state or branches left behind:

- `stepAlreadyDone` (journal-as-oracle) — deleted in PR 03; no remaining callers.
- The inline render/mix tail-cache specs — replaced by the shared factories in PR 06; no remaining callers.
- The rewrite → re-sync → re-TTS loop — deleted structurally in PR 07 (no second TTS step exists).
- `preserveMotionPlan` / `deriveStoryboardSync` / `runAudioAssets` / `resolveLibraryBgm` — all retain live callers (verified by grep); the PR 08 overrides path composes with `preserveMotionPlan` rather than replacing it, per the plan's "已有必要兼容项保留到业务确认迁完".
- No public command was retired; no caller inventory for retirement was needed. The additive `overrides.yaml` path from PR 08 is the only new surface.

## Docs drift fixed (the only real drift found)

- `docs/workflow.md`: the make line's pipeline comment now reads `voice-cast → storyboard → tts → render → mix (idempotent)` (PR 07 reordered the pipeline).
- `docs/USAGE.md`: the voice-cast section's "runs a voice-cast stage after TTS" now reads "before the storyboard sync and before TTS".
- `docs/USAGE.zh-CN.md`: no change needed (its "逐场时长在 TTS 后重测" remains true — sync-durations still follows TTS).
- `node scripts/generate-command-docs.mjs --check`: 0 files changed (generated docs in sync).

## Real CLI pass (make / resume / status / approve / rollback)

Fresh fixture, offline (credentials stripped): `new` → `approve storyboard` ("Checkpoint storyboard approved.") → `make` (exit 0) → `status` (QA ✓ 0 errors, upload hint) → `resume` ("✓ resume complete: 10 output(s)", exit 0) → `rollback` help intact. The runner's 14 scenarios cover make/resume/standalone-resume/blocking paths with call interception (0 external calls); 16/16 pass on this branch.

## Tests

```
Test Files  10 passed (10)
Tests  147 passed (147)    (packages/workflow + workflow-commands + status-command + command-guards + backlog-auto + runner units)
```

## Performance

`status`/`resume` timings are covered by the runner's scenario durations (resume-noop ≈ 7 s, dominated by process startup + cache reads; no paid calls). No regression budget exceeded.

## Known limitations

- The plan's "article 项目从当前产物显示构建进度" — the make progress lines + runs journal + store receipts already provide this; no change was needed (verified by the real-CLI pass above).
- Docs limited to the two stale order statements; a fuller docs pass (USAGE restructure) would touch review-gated CLI semantics and is deferred with the operator.

## Reproduce

```bash
pnpm build
node scripts/generate-command-docs.mjs --check
pnpm exec vitest run --coverage.enabled=false packages/workflow/src/ packages/cli/src/workflow-commands.test.ts packages/cli/src/status-command.test.ts packages/cli/src/command-guards.test.ts packages/cli/src/backlog-auto.test.ts scripts/migration-verify.test.mjs
node scripts/migration/verify.mjs all --repo .
```
