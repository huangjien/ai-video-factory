# PR 02 evidence — 统一生产审批入口

Branch `migration/pr01-verify-cli` (stacked on PR 01, `main` unmerged per operator), parent `f9496a3` (PR 01 + ignore commit), candidate = commits in this stack.

## What was broken

Standalone `video resume` on an article project called `runMake({ projectRoot })` directly (workflow-commands.ts article branch) and skipped the production approval pre-flight `make` enforces: the fail-closed backlog store gate (2026-12-08) and the novel-adaptation gate receipts check (2026-12-07). A novel project that `make` blocks with exit 2 could be pushed through the paid pipeline by `resume`.

Root cause: the gates lived inline in `runMakeCli` (make-command.ts), owned by that command only; `runResume` had its own entry that never shared the rule.

## Fix

`packages/cli/src/production-gates.ts` — one `enforceProductionGates({ projectSlug, projectArg, cwd, command })` helper: null = production may run, 2 = blocked (reason printed, nothing spent). Both callers migrated in the same change:

- `make` (`runMakeCli`) — byte-identical messages (projectArg preserves the typed project name in fix hints).
- standalone `resume` (`runResume` article branch) — gate runs before the `runMake` dynamic import, before any pipeline work. CLI-flow (non-article) resume only prints guidance and spends nothing, so it stays ungated. A FINAL_APPROVED project still short-circuits before the gate (nothing to spend on).

Receipt behavior unchanged: standalone resume still does not stamp backlog publish receipts or sync the store; intentional changes to that belong to a reviewed decision (plan §交付审阅).

## Red → green (verbatim)

Unit repro (workflow-commands.test.ts, article project, isolated root, runMake mocked to pin the gate-before-pipeline boundary):

```
Tests  2 failed | 11 passed (13)      ← red, pre-fix
  ✗ exits 2 on a corrupt backlog store and never reaches the pipeline
  ✗ exits 2 when a novel entry is missing gate receipts

Test Files  4 passed (4)
Tests  67 passed (67)                 ← green, post-fix (4 plan-named suites)
Tests  77 passed (77)                 ← backlog-auto + vertical-command + command-guards callers
Tests  30 passed (30)                 ← final sweep: workflow-commands + make-command + runner units
```

## Real CLI (migration runner, extended with three scenarios)

| Scenario | Exit | Calls | Asserts |
| --- | --- | --- | --- |
| resume-standalone-blocked | 2 | 0 | gate message, no journal entries, no outputs |
| resume-standalone-warm-blocked | 2 | 0 | warm cache does NOT skip the approval entry |
| resume-standalone-ok | 0 | 0 | clean store → idempotent pipeline completes offline |

Full suite 10/10 pass (`node scripts/migration/verify.mjs all`). The `resume-interrupt` SIGINT assertion was hardened while adding these: Node may die by signal (code −1) or exit 130 depending on where the interrupt lands; both normalize to 130 (4/4 stable after).

## Performance

Blocked-path pre-check time vs PR 01 parent evidence, same runner/fixture/machine: missing-approval 714 ms vs 696 ms (+18 ms), corrupt-backlog 634 ms vs 604 ms (+30 ms) — within the max(100 ms, 15%) budget; the delta is Node-startup jitter, not gate cost (the helper adds one function call; make already loaded the store). Dry-run median 234 ms vs 234 ms baseline, delta 0. Blocked paths execute 0 model/media/render/publish calls (counter-verified).

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/cli/src/workflow-commands.test.ts packages/cli/src/make-command.test.ts packages/cli/src/backlog-store.test.ts packages/cli/src/visuals-command.test.ts
node scripts/migration/verify.mjs all --repo .
```

## Known limitations

- Identity resolution: gates match the backlog entry by the canonical root's basename — same rule `make` uses; `resume` has no `--lang` routing today, so language-workdir identity is make-only territory.
- `backlog-auto` / `vertical-command` call `approveCheckpoint` directly and predate this change; their behavior is covered by their suites (77 passed), not by the new helper — they never ran the pipeline.
- The novel-gates red test constructs the backlog entry in YAML with the fields the store validates; schema drift in backlog-store will surface as a fixture fix, not a gate change.
