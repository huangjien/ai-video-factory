# Agent-facing text audit

[Render ablation and MP4 evidence](render.md) · [Complete claim classifications](classified-claims.csv)

**Minimal repository guidance scored 10/10 in all three caption-QA runs.** The
domain-only and full guidance conditions scored the same. The pre-registered
two-point rule selects minimal guidance for routine caption-parser maintenance.
The task hit the rubric ceiling, so these runs cannot establish which guidance
improves more demanding production work.

| Condition | Scores | Median | Repo skill entries in the catalog | Median input tokens across the run |
| --- | --- | ---: | ---: | ---: |
| A · full guidance | 10, 10, 10 | 10 | 29 | 94,303 |
| B · domain-only | 10, 10, 10 | 10 | 3 | 107,802 |
| C · common root only | 10, 10, 10 | 10 | 0 | 91,349 |

All nine patches compiled and passed seven hidden probes. A fresh
`gpt-6.2-sol` judge awarded each anonymous patch both remaining points for
implementation quality and regression coverage. The implementing model was
`gpt-6.3-astra`. Input totals include repeated context and tool output.
They describe observed run cost. The independent token cost of the text was
outside this measurement.

## What was opened

The repo video skill was opened in one A run and all three B runs. The
synthetic common root was injected in all nine runs and explicitly opened
in two C runs. The other 370 candidate paths had no confirmed content read
in any run where they were available. That includes all render and caption
skills and all architecture docs. Skill catalog entries reveal names and
descriptions without exposing their bodies. See the [per-file exposure log](exposure.csv).

The shell command traces and session catalog records show no observed
cross-condition reads. The audit used transcripts and catalog records.
Codex still exposed its common external skill catalog, including a global
video skill, with user config disabled and isolated Codex homes. No run
opened external skill bodies. The zero in C refers to repository skills.
The harness removed runtime motion guidance in B and C because that file
is also an installed skill. The task never called the motion pipeline, so
removing that runtime input from production remains untested.

## What changed

- Reduced the video skill from 15,722 to 6,591 bytes and architecture guidance
  from 11,010 to 4,372 bytes. The skill now targets production operations.
  Existing tests cover the removed descriptions of receipt gates, automatic
  footage selection, cache behavior, and provider fallback. The render and QA
  prompt remains scoped to inspecting actual media or benchmarking a render.
- Added a CI lint for direct use of global clocks and unseeded randomness in
  render components, and a read-only drift check for the generated CLI and
  theme documentation. Negative fixtures confirmed that the lint rejects
  `Date`, `performance`, and `Math.random`, and that stale docs fail
  without being rewritten.
- Landed a minimal-condition SRT fix and its regression tests. Numeric lines
  after the timing line survive, spaces and tabs can separate cues, and a
  malformed cue does not swallow the next valid cue.
- The repo had no tracked root `AGENTS.md` or Cursor rule to trim. The common
  root in the harness was experimental. Human approval, editorial judgment,
  and paid production instructions are outside this ablation's evidence.

## Inventory and evidence

[File inventory](files.csv) records the first audit's 506 tracked text files
and discovery aliases. The [claim snapshot inventory](claim-snapshot-files.csv)
records their byte sizes immediately before the render ablation.
[Classified claims](classified-claims.csv) covers all 16,723 indexed excerpts
in 366 agent-facing files, including runtime prompts. Production manuscripts,
reports, examples and discovery aliases remain listed in the inventory.

| Classification | Rows |
| --- | ---: |
| Restates code or types | 8,656 |
| Mechanically enforceable | 4,649 |
| Irreducible judgment candidate | 7,653 |
| Heading, formatting or example with no separate claim | 4,772 |

The [classification script](../../scripts/agent-text-audit/classify.py) used a
text-only model to extract and classify assertions and directives. Every
source range has at least one label, and mixed excerpts can have multiple
rows. The final coverage check matched source ranges and excerpt hashes.
[Three labels](manual-claim-labels.json) came from manual inspection after the
model omitted those excerpts. Classifications identify pruning candidates.
The [reviewed disposition log](reviewed-claims.csv) records the rules we
independently matched to code, a CI check, or the evaluated workflow.


[Protocol](../../scripts/agent-text-audit/protocol.md) was written before the
runs and has Git blob hash `665001fcb32cf236ec84215fb1ed44c1ac9b1de1`. The
starting commit was `c34c8ae08960ae9f113fe34658559ba7d69d0268`. A also
included two pending skill edits recorded in the [overlay](evidence/full-skill-overlay.patch).
The first B set used older bodies for those files. That set was discarded
and rerun with the same bodies as A. The final judge was given all nine newly
anonymized samples in one batch. The final trees validate as exact nested
subsets and share 1,143 identical non-guidance paths. Other pending user
edits stayed outside the experiment.

[Scorecard](scorecard.json) records per-run probes, tree identifiers, judge
scores, read commands, and token observations. The [anonymous grading
materials](evidence/) contain the patches, built parser output, probe
results, and judge rationale. [Probe implementation](../../scripts/agent-text-audit/probe.mjs)
targets the built parser. No video render or publishing test was part of this
experiment.
