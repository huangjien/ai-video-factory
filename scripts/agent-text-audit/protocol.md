# Agent text ablation protocol

Registered before any task runs. One caption QA maintenance task on committed
HEAD plus the two pending skill edits. Other in-progress work stays outside the
experiment. The task is to fix parseSrt so numeric dialogue survives and
whitespace-only separator lines split cues. Preserve the existing API.

A exposes the current repository guidance. B exposes only the first-party video
skill, render and caption skills, and current architecture and context guidance.
C removes repository guidance and exposes only the common root AGENTS.md.
Product prompt templates and production content are inputs, held constant.
The deployment harness is Codex CLI, with a new session and standalone Git
repository for each of three replicates per condition. Global Codex config and
global skills are excluded. The common root points to the video skill only if
present.

Score out of 10. Award one point each for eight independent probes (clean build,
standard LF, numeric-only dialogue, mixed dialogue with numeric lines, whitespace
separator, CRLF/BOM, indexless legacy cue, malformed timestamp followed by valid
cue). A separate model scores 0–2 for readability and regression coverage from
an anonymized patch and compiler/probe artifacts. No partial credit within a
probe. The judge receives randomized IDs and no transcripts or condition map.

Choose C first. Promote to B only if its median exceeds C by at least 2 points.
Promote to A only if its median exceeds the selected smaller condition by at
least 2 points. A missing build artifact or failed functional probe scores zero
for that probe. An infrastructure failure requires a fresh retry of that cell.
A condition's median is invalid if fewer than three clean runs survive leak
audit. Classify automatic injection, confirmed content reads, and uncertain
shell reads separately. Conclusions apply to this task and harness. Guidance
covering materially different workflows needs representative evidence before
permanent removal. Preserve independent historical and public documentation.
