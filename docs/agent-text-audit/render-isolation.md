# Render ablation isolation correction

The first render round is excluded from the comparison. Each minimal-context
run read a same-repo video skill through a symlink in the user-level skill
directory. The trial checkouts were clean, but file access was broader than
the treatment allowed. See the [pilot leak record](render-pilot-leak.json).

The replacement round applies the same macOS Seatbelt policy to every arm.
It denies reads of the primary checkout, global skill roots, the pilot,
and peer checkouts. It allows writes inside the cell and to `/dev/null`.
The shell tool runs inside that policy directly. Using the CLI's inner macOS
profile on top of it blocked shell execution during bootstrap, so those
bootstrap attempts were discarded before scoring. The common build is run
before the model session, with local dependencies from the earlier
disposable checkouts. No candidate source or compiled package output from
the pilot was reused. The task, hidden probes, judge rubric, and pruning
threshold are unchanged.

A model usage limit interrupted the replacement runs. The completed cell
was preserved. The other cells were restored to their baseline commits
and rebuilt before fresh model sessions. They used the same coding model
and filesystem policy.
