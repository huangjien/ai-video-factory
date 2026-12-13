# PR 06 evidence — 统一渲染和混音复用判定

Branch `migration/pr06-shared-render`, parent `9682abd` (PR 05 evidence commit, merged into `huangjien/pstack1`).

## Structure that changed

1. **Per-scene render freshness terms**: one `sceneRenderTerms()` in `@video/video-renderer/scene-cache.ts` — the renderer (`pipeline.ts`) and the dry-run table (`impact.ts`) both assemble their `SceneCacheTerms` through it. The dry-run's clip path now comes from `sceneClipPath`'s two-directory convention instead of a regex guess over `assets/video` only (the `assets/ai-video` counterpart was invisible to the table). The compiled-plan terms (`projectHash`, compiled `captionsHash`, audio) stay renderer-only; the table's offline subset keeps its documented under-predict direction.
2. **Tail-cache specs**: `renderTailCacheSpec()` / `mixTailCacheSpec()` in `render-cache.ts` — ONE definition of render/mix inputs; the make steps and the dry-run's mix prediction consume the same spec. `computeMakeImpact` became async and gained `mixRemix` (`mix: will re-mix` / `mix: cached` in the table).
3. **BGM pre-resolution**: the audio-assets step now resolves the library BGM (including the `_unresolved-*.silent.wav` placeholder) BEFORE the mix step's key is computed — see the bug below.

## Bugs found and fixed while wiring (the plan's "若发现现有键漏掉输入，先独立交付能复现的修正")

- **Footage clips were not a render-tail input.** Replacing `assets/video/scene_N.mp4` changed neither storyboard nor captions nor images, so the render step's tail cache skipped `runRenderPreview` and the scene cache that would catch the clip never ran. Fixed by stamping `assets/video` + `assets/ai-video` in `renderTailCacheSpec`; the red test pins key-change on a clip rewrite (verified red with the stamps removed, green with them).
- **The mix re-ran forever on fresh projects.** The unresolved-BGM placeholder (`_unresolved-calm.silent.wav`) was created mid-mix — AFTER the mix step's cache key was computed — so the stored key never covered it and every dry-run predicted re-mix. Two fixes: the audio-assets step pre-resolves the library BGM (placeholder exists before the key), and the placeholder write is idempotent (skips identical bytes — mtime no longer churns).
- **The mix stamped `preview.mp4` by mtime while the concat rewrote the file every render-step run** (same bytes, new mtime — measured: sha256 stable across runs, mtime never). Moved the preview term from stamps to content in `mixTailCacheSpec` — the plan's "按媒体体积测量是否复用已有 digest 或需补充内容检查" applied at 645 KB.
- **A data-URI regression in the new term builder**: compiled plans embed scene images as `data:` URIs; the builder's path resolution mangled them, so the renderer wrote sidecars without `imageHash` while the table hashed the real file — table predicted re-render for scenes the renderer cached, forever. Fixed (data URIs bypass path resolution); regression test asserts a data URI and its file produce the same digest term.

## Red → green (verbatim)

```
Tests  2 failed | 9 passed (11)   → 10 passed (10)   (clip-identity pin, removed-then-restored stamps)
Tests  47 passed (47)             (tts-cache + impact + narration + run-make)
Tests  313 passed (313)           (packages/make + packages/video-renderer after the builder migration)
Tests  360 passed (360)           (final: make + renderer + CLI entry suites + runner units)
```

## Real CLI (runner, 14/14 scenarios)

New `render-prediction` scenario: warm table `render: all 2 scenes cached` + `mix: cached`; a storyboard CONTENT edit flips `mix: will re-mix` while scene fragments stay cached (a trailing comment is not a scene input — measured); the resume re-mixes and the table returns to all-cached. New `image-prediction` scenario: cold table predicts `adopt: 2` for the fixture's shipped legacy jpgs, the build adopts them, the warm table predicts all-cached, the resume regenerates nothing. All 14 scenarios pass with 0 external calls.

## Performance

Dry-run median 239 ms vs 255 ms parent baseline (delta −16 ms), within budget. The mix prediction hashes `preview.mp4` (~645 KB, milliseconds) per table call — the measured delta shows no regression.

## Known limitations

- The table's mix prediction hashes `preview.mp4` content on every dry-run (~645 KB here; a feature-length preview would make this measurable — revisit if previews grow past tens of MB).
- The dry-run still omits `projectHash`/`captionsHash`/audio terms (compiled-plan territory) — the under-predict direction is documented in `SceneCacheTerms`.
- `sceneRenderTerms` resolves digests synchronously; scene-cache reads stay sync to match the impact table's idiom.

## Known incident during verification

While debugging the (then-flaky) scenario, a concurrent render from ANOTHER session on this machine (`/Users/huangjien/workspace/ai-video-factory`, started 11:32–11:43) was consuming the CPU, and a cleanup `pkill` intended for this worktree's orphaned browser pools also killed that session's make process and its live chrome-headless render. That session's render must be re-run. The "flake" itself turned out to be the placeholder bug above (deterministic), plus a hung probe (spawnSync ignores callbacks — fixed) that made later runs read stale evidence and report false passes.

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/make/ packages/video-renderer/ packages/cli/src/make-command.test.ts packages/cli/src/workflow-commands.test.ts packages/cli/src/visuals-command.test.ts scripts/migration-verify.test.mjs
node scripts/migration/verify.mjs all --repo .
```
