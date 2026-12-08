# Improvement proposals — batch 2026-12-08 (progress visibility)

**Status: applied.** All eleven proposals from the progress-visibility
audit shipped, plus four items the work itself uncovered. The audit
below is kept as the record of *why* each change was made and what was
rejected — do not delete it when editing. Each section carries an
**Applied** block stating what actually landed, with the file paths and
the commit.

The product question the batch answered: an AI product should let the
operator know (a) where it stands, (b) what is finished and what is
not, (c) what to run next, and (d) where the last run died.

| # | Proposal | Status | Commit |
|---|---|---|---|
| P1 | Approval gates fail open when the backlog store is unreadable | **applied** | `6ddd1c8` |
| P2 | No per-step journal: a killed make left no trace | **applied** | `6ddd1c8` |
| P3 | Manual run failures invisible in every status output | **applied** | `6ddd1c8` |
| P4 | No next-action line in the per-project status | **applied** | `6ddd1c8` |
| P5 | No cross-project overview | **applied** | `6ddd1c8` |
| P6 | The render tail cached nothing — an interrupted render re-rendered | **applied** | `6ddd1c8` |
| P7 | No resume: a re-run restarted from step one | **applied** | `6ddd1c8` |
| P8 | `backlog.html` went stale after every pool mutation | **applied** | `8d9ee0f` |
| P9 | A crashed make still read as "not made" | **applied** | `8d9ee0f` |
| P10 | Four state sources, none of them talking | **partial** | `4d28040` |
| P11 | A checklist row said nothing about *when* | **applied** | `4d28040` |
| P12 | `video final` never exited; the orphaned browser held the port | **applied** | `7fab10f` |
| P13 | The acceptance gate could not run (its fixture was deleted) | **applied** | `7fab10f` |
| P14 | A YouTube upload without a receipt read as "not published" | **applied** | `4d28040` |

> **Commit map.** The work landed in four commits, not one, because the
> audit items were worked in the recommended order and each was
> verified on its own: `6ddd1c8` (P1–P7, the v0.12.0 release commit),
> `7fab10f` (P12–P13, the render-exit fix and the acceptance fixture),
> `8d9ee0f` (P8–P9, the backlog page and the partial make), `4d28040`
> (P10–P11 and P14, the status surfaces).

---

## P1 — Approval gates fail open when the backlog store is unreadable

`video make` read `backlog.yaml` to check the three novel-approval
receipts (`script-review`, `characters`, `storyboard-frames`). A
malformed store made that check impossible — and the old code carried
on into a paid render, spending money on an unapproved adaptation.

**Applied** (`6ddd1c8`): the catch branch now stops the run with exit
2, naming the cause and the fix; nothing is spent. A *missing* store
still works (the loader returns an empty store without throwing).
`packages/cli/src/make-command.ts` — proven red against the old
behaviour: with the fail-open branch restored, the new test fails.

## P2 — No per-step journal

The `MakeReport` lived in memory, so a killed process left no record of
where it died: an interrupted render was indistinguishable from a
render that never started.

**Applied** (`6ddd1c8`): every step writes a run record under
`projects/<slug>/runs/` (stage `make-<step>`) — `in_progress` before the
step, rewritten with the outcome after — plus one summary record per
run. A process killed mid-step leaves the `in_progress` record behind:
that is the interruption trace.
`packages/make/src/make-journal.ts`, `packages/make/src/index.ts`.

## P3 — Manual run failures invisible

`video backlog status` read only the repo-root tick log
(`runs/backlog-auto-*.yaml`), so a failed manual `video make` /
`translate` / `render` appeared nowhere.

**Applied** (`6ddd1c8`): the status scans every project tree a backlog
entry points at (project root, `l10n/<lang>/`, their `vertical/` cuts)
and lists the failed records, newest first, capped at five.
`packages/cli/src/backlog-status.ts`.

## P4 — No next-action line

**Applied** (`6ddd1c8`): `video status <project>` ends with
`Next: <command>` — the one verb that moves the film forward, in the
backlog's own pipeline order.
`packages/cli/src/status-command.ts`, `packages/cli/src/status-overview.ts`.

## P5 — No cross-project overview

**Applied** (`6ddd1c8`): `video status --all` lists every project in
the repo — stage marks, the last run, the master's age, the next
command — so a project the state machine never saw (an agent-drafted
film) is visible for the first time. One line per project, most
recently touched first. `packages/cli/src/status-overview.ts`.

> **Rejected:** a separate `video projects` command. `--all` is the same
> surface with the same vocabulary; a second entry point would be two
> places to keep in step.

## P6 — The render tail cached nothing

The front of the pipeline cached itself (per-scene image sha sidecars,
content-keyed narration, a derived storyboard hash). The tail cached
nothing, so an interrupted render meant re-rendering from scratch — the
most expensive minutes in the run.

**Applied** (`6ddd1c8`): `render-preview` and `mix` are content-keyed
with a sidecar next to the output. Unchanged inputs reuse the rendered
output; an overwrite of the output invalidates the entry.
`packages/make/src/render-cache.ts`.

## P7 — No resume

**Applied** (`6ddd1c8`): `video make --resume` reads the journal, skips
the steps it proves are done (their files are still on disk) and reports
where the previous run stopped.
`packages/make/src/make-journal.ts`.

## P8 — `backlog.html` went stale after every pool mutation

The page was regenerated only by `video backlog html`, the judge panel
and the score command, so every add/approve/drop/record/reset — and the
nightly auto-producer — left it showing the old pool.

**Applied** (`8d9ee0f` + `7625ea7`): the page is derived from the
store, so it now follows it. Nine mutation sites rewrite it — add,
approve, drop, reset, record, the draft's drafting/drafted stamps, the
draft's revert, the harvest's additions, the judge panel's score
clear, and the nightly auto-producer's approval; the regeneration is
best-effort, because the store is the source of truth and a page
failure must not fail the mutation. The last three sites were found by
re-reading the audit item against the code on 2026-12-08: the first
pass covered only the six obvious ones, and the harvest, the revert
and the score-clear still left the page stale.
`packages/cli/src/backlog-html.ts`, `backlog-command.ts`,
`backlog-draft.ts`, `backlog-auto.ts`, `backlog-harvest.ts`,
`backlog-judge-panel.ts`.

## P9 — A crashed make still read as "not made"

The store stamps `make-zh` only when the *whole* make succeeds, so a run
that died at the render read as "not made" for a film whose scenes were
already paid for.

**Applied** (`8d9ee0f`): the per-step journal is the evidence. The make
row now shows how far the run got and where it stopped —
`make-zh ● (8 步完成 · 停在 render-preview)` — and a journal-complete
run counts as made even without a receipt.
`packages/cli/src/backlog-status.ts`, `packages/make/src/make-journal.ts`.

## P10 — Four state sources, none of them talking (PARTIAL)

The machine-readable state lived in `backlog.yaml` (receipts),
`state.yaml` (the state machine), `runs/*.yaml` (an audit stream) and
`production/production-log.md` (an agent's prose) — and nothing said so
when they disagreed.

**Applied** (`4d28040`): the state sources are now stated and ordered:
`state.yaml` + `runs/*.yaml` + `backlog.yaml` are machine-readable,
`production/production-log.md` is the human narrative for the agent-side
steps the CLI cannot record. The journal reader moved into the package
that owns it (`@video/make` → `makeProgress`), so the CLI and the
backlog read one implementation. A project without a `state.yaml` gets a
view derived from its artifacts instead of exiting 1 with nothing
printed, and a disagreement between the store and the journal is
surfaced: `⚠ 冲突：backlog 记录 make-zh 已完成，但最后一次 make 停在
render-preview`.

**Also applied (2026-12-08, same day):** every flow now leaves a
state.yaml — `video draft` creates the project itself and used to be
the one flow that produced a tree the state machine had never seen
(`video status` fell back to the derived view; `video final` failed in
silence). And every project tree is resolvable: `isProjectRoot` now
accepts a rendered movie, so the two Python-pipeline films
(`the-memento`, `october-and-june-en`) show up in `video status --all`
with an honest note that the CLI pipeline has nothing to run for them.
`packages/cli/src/draft-command.ts`, `project-path.ts`,
`status-overview.ts`, `render-command.ts`.

## P11 — A checklist row said nothing about *when*

**Applied** (`4d28040`): every row carries when it ran and how long it
took, read from the run records —
`make-zh ✓ (12-07 01:07 · 0s)`, `translate-en ✓ (12-07 01:09 · 1m22s)`.
"How long has this been sitting here" is the question a bare ✓ cannot
answer. `packages/cli/src/backlog-status.ts`.

## P12 — `video final` never exited

`renderPlanToVideo` opened the shared Chrome and never closed it — the
scene-batch path closed its own, the whole-plan path did not. The
command finished its work and then hung forever, the orphaned browser
held Remotion's server port, and every later render in that window died
with `Visited "http://localhost:3000/index.html" but got no response`.

**Applied** (`7fab10f`): the browser is closed after the whole-plan
render, on the failure path too. A bounded retry — once, and only
inside the first 15 seconds, i.e. while the failure is still in the
browser↔server handshake — clears the residual flake; a failure after
minutes of rendering is the render itself and is never paid for twice.
`packages/video-renderer/src/browser.ts`, `render.ts`,
`packages/cli/src/render-command.ts`.

## P13 — The acceptance gate could not run

`projects/benchmark-v01/` was deleted from the repo on 2026-12-05 while
`scripts/acceptance.mjs` still pointed at it, so the gate died on a
missing file — a crash that reads like a broken gate rather than an
absent fixture.

**Applied** (`7fab10f`): the script materialises the fixture it needs —
restored from the data API, the removed `AnimatedIllustration` component
mapped to `Paragraph`, the six silent WAVs synthesised at the
storyboard's exact durations, the state aligned, the master rendered —
and reports a failed check instead of crashing. `.gitignore` now
matches the repo's decision to drop the fixture from tracking.
`scripts/acceptance.mjs`, `.gitignore`.

## P14 — A YouTube upload without a receipt read as "not published"

Found while wiring P11: a film whose upload succeeded but left no
`youtube/upload.json` receipt showed `publish-yt-zh ✗`, and the
next-action chain told the operator to upload it again.

**Applied** (`4d28040`): a succeeded `youtube` run record is proof of
publication, the same rule the journal is for a make.
`packages/cli/src/backlog-status.ts`.

---

Sources swept: the progress-visibility audit of the `video` pipeline
(38 projects, `runs/*.yaml`, `backlog.yaml`, the CLI's status
surfaces), the `§62.4` acceptance audit, and the renderer/browser
lifecycle in `packages/video-renderer`.
