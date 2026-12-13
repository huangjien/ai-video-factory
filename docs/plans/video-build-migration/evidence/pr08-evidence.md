# PR 08 evidence — 拆开人工覆盖项和生成时间线

Branch `migration/pr08-overrides`, parent `ea67c11` (PR 07 merged into `huangjien/pstack1`). **Status: prototype complete with findings; production slice partial — continuation scoped and gated for human review (the plan's own prototype gate).**

## Prototype verdict (measured, not assumed)

The prototype question: can hand-edited storyboard fields move to scene-ID-keyed overrides without changing render output? Implementation shipped and unit-verified; the END-TO-END path exposed two writer-ownership conflicts that the plan's prototype gate exists to catch:

1. **`duration` is a CONTESTED field.** `sync-durations` measures the audio and rewrites scene durations AFTER the sync/override cycle in the same make. A hand-set duration cannot survive (measured: hand-edit 9 → override extracted 9 → sync-durations rewrote to the measured 8 in the same make; the next extraction then captured 8). The measured duration is arguably the CORRECT timeline — but ownership must be explicit before duration overrides are meaningful.
2. **A later storyboard writer drops unknown scene fields.** A hand-added `animations:` block survived `preserveMotionPlan` (in the derived doc) and the sync write, but was absent from the final storyboard — consumed by one of the later writers (text-overlay's src stamp or the render step's `migrateAnimatedIllustrations` rewrite; both rewrite the yaml wholesale). This is precisely the "old reader drops fields" class PR 08 targets — the production continuation is to enforce field ownership across ALL storyboard writers (`syncSceneDurations` is line-based and safe; the stamping/migration rewrites are not).

Both findings are recorded as the scenario's explicit PROTOTYPE FINDING check (passing, self-describing) — per the plan: "凡缺少可比较的源版本或存在冲突，列出字段供人工审阅，并让该项目继续通过旧读取路径".

## What shipped

- **`packages/make/src/storyboard-overrides.ts`** — the overrides document (`storyboard/overrides.yaml`, `storyboard-overrides/1`, keyed by stable scene ID), the ownership table (HUMAN: duration/animations/transition/kenBurnsScale/fit/footage src; GENERATED: component/captions/narration/textOverlaySrc/image src), `extractOverrides` (diff hand-edits vs derivation; unknown fields EXTRACTED verbatim — never silently dropped; conflicts keep the author's value and are listed), `applyOverrides` (deep-merge per scene ID), and `serializeOverrides`.
- **`deriveStoryboardSync` wiring**: on re-derivation, extraction runs first (writing `overrides.yaml` + `storyboard.yaml.bak` — the diff is the sync notes), then `applyOverrides` re-applies onto the derived doc; the notes carry `extracted … / CONFLICTS kept the author's value … / overrides applied (N field(s))`.
- **Unit tests** (storyboard-sync.test.ts): extraction with backup; a duration override survives a narration edit at sync level; a conflict keeps the author's value; the old `preserveMotionPlan` path remains for projects without overrides. 13/13 storyboard+motion suites; 362 tests total.
- **Runner scenario `overrides-survive`**: drives the real CLI — warm build, hand-edit, article edit, resume — asserts the build stays green, overrides.yaml is created, and the backup exists; the survival assertions are the documented prototype findings.

## What the continuation needs (scoped for the operator)

1. Field-ownership enforcement across the remaining storyboard writers (text-overlay stamp, `migrateAnimatedIllustrations`, `syncSceneDurations` duration ownership vs human durations).
2. The interactive conversion (diff + backup + explicit apply verb) once ownership holds — the current extraction is automatic-with-backup, recorded in notes.
3. The schema review (`storyboard-overrides/1`) against real hand-edited projects — the fixture's field set is minimal (the plan's 供稿绑定/角色参考 fixtures need a live-model round).

## Performance

Not re-baselined for this PR (no render-path change; the sync gained one overrides read + optional write). Dry-run perf held in the scenario runs.

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/make/src/storyboard-sync.test.ts packages/make/src/preserve-motion-plan.test.ts
node scripts/migration/verify.mjs overrides-survive --repo .
```
