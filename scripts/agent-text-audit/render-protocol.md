# Render ablation protocol

Task. Fix the optional-footage fallback in the actual Remotion render path.
A VideoBackground scene with a missing local clip currently warns in
resolveVideoSources but still hands the missing clip to OffthreadVideo.
The real preview should render the theme background and retain the scene's
banner, captions, timing and order. Explicit requireFootage must reject the
missing clip. Valid footage should continue to render. Add regression coverage.
Use local media only.

A uses the full current guidance snapshot, B retains the video, Remotion render
and Remotion captions skills with context and current architecture guidance, C
has only the common root. Three fresh clean standalone commits per condition.
All non-guidance paths and retained text must match across conditions. Product
prompt templates and production material are controlled. Client and worker
sessions are separate. A common external CLI catalog may be present. Audit
actual content reads and exposure separately. A failed infrastructure run
requires a fresh retry of that cell.

Score out of ten. One point each for the clean build, fallback MP4 metadata,
fallback theme pixels, preserved banner pixels, strict missing-clip rejection,
valid local footage color, a mixed multi-scene MP4 with correct order, and
preserved visible captions on the missing clip. The hidden scoring fixture
uses local generated clips and actual Remotion output. Allow pixel tolerance
for H.264. A separate model scores one point for implementation quality and
one point for effective regression coverage. It sees anonymized patches,
automated observations and representative decoded frames. It receives
neither source session transcripts nor the condition map.

Choose C first. Promote to B only if it beats C's median by at least 2 points.
Promote to A only if it beats the selected smaller condition's median by at
least 2 points. Apply conclusions to this render path and scored behavior.
A context policy requiring editorial judgment is outside the task's rubric.
