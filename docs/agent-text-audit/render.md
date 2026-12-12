# Optional-footage render ablation

**The pre-registered rule selected C, minimal repository guidance.** All three
conditions had a median of 10/10. Each produced one patch that the blinded
judge scored 9/10. Extra guidance had no measured score benefit on this task.

| Condition | Three scores | Median | Repo skill entries | Median run input tokens |
| --- | --- | ---: | ---: | ---: |
| A · Full | 10, 9, 10 | 10 | 29 | 657,156 |
| B · Domain-only | 10, 9, 10 | 10 | 3 | 656,638 |
| C · Minimal root | 10, 9, 10 | 10 | 0 | 806,900 |

Run inputs include repeated instructions and shell output. They measure observed
run cost. The direct token cost of the available instructions was outside the
measurement.

All nine patches built and passed seven hidden probes on the real Remotion
path. The probes checked MP4 metadata, theme-colored fallback pixels, banner
pixels, the strict-mode diagnostic, valid footage, mixed scene order, and
visible timed captions. The unpatched control passed two of seven probes.
It rendered the valid clip and reported the strict error. Its optional and
mixed renders failed with an OffthreadVideo 404.

## Access and blinding

The sealed trials observed 4 guidance files read, including the
common root. 368 paths had no confirmed content read. The video skill
and rendering reference were the usual reads in A and B. One B run also opened
the Remotion render skill. C read only the common root when it read guidance.
The root was injected in all nine runs. Each run also received the same four
system skill entries in its catalog. The catalog supplied descriptions, and
the transcript audit tracked observed body reads separately. There were no
observed external skill reads in the sealed runs.

The [isolation correction](render-isolation.md) explains why the first round
was discarded and how the quota interruption was handled. The sealed trials
used `gpt-6.3-astra`. The judge used `gpt-6.2-sol` and saw only
anonymous diffs, probe results, and decoded frames. The baseline trees are
nested subsets with 1,145 identical shared paths, including
the common root.

## Changes retained

The footage reference drops 1,569 bytes of repeated pipeline and validation
details. It links to the executable validator and keeps the editorial
decision about whether footage depicts the right subject and era. The
working-tree fix from the pilot independently passed the real render
probes and focused regression tests. Optional missing clips now omit only
the video layer. Required missing clips still reject with the scene and path
in the diagnostic. The working-tree fix received no credit in the sealed
comparison.

The results support minimal guidance for routine caption-parser and
optional-footage maintenance. Editorial, publishing, and other render
workflows were outside these rubrics.

- [Scorecard](render-scorecard.json) and [per-file exposure log](render-exposure.csv)
- [Blinded decoded frames](render-evidence/frames.png) and [judge rationale](render-evidence/judgment.json)
- [Verified fallback MP4](working-tree-evidence/verified-absent.mp4) and [verified mixed MP4](working-tree-evidence/verified-mixed.mp4)
- [Protocol](../../scripts/agent-text-audit/render-protocol.md), [baseline overlay](render-baseline-overlay.patch), and [unpatched control](render-control.json)
