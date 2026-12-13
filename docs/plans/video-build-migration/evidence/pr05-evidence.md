# PR 05 evidence — 共享图片判定

Branch `migration/pr05-shared-image`, parent `9682abd` (PR 04 evidence commit, merged into `huangjien/pstack1`).

## Structure that changed

The image cache judgment existed twice and had already diverged:

- Execution (`generateSceneVisuals`): key assembly + sidecar comparison + the G1 legacy-adoption guard — a sidecar-less jpg is adoptable only when the scene bakes no text (`cast === null && bakeDigest === ""`).
- Dry-run table (`computeMakeImpact`): its own assembly and comparison, with an adoption rule that MISSED the bake guard — a legacy jpg under a text-baking scene was reported adoptable while the run regenerated it.

Target shape: one `judgeImageSceneCache()` in `visual-cache.ts` — key assembly (`imageCacheKey` with `IMAGE_PROMPT_REVISION`), sidecar comparison, and the adoption guard live there and nowhere else, mapping to `cached | generate | regenerate | adopt` with a reason string. Both callers migrated in the same wave; the table's inline key derivation deleted. Empty-visual and self-rendered scenes stay the callers' skip (not a verdict).

## Pin held

252 tests across `packages/make` + CLI entry suites + runner units stayed green through the move (visual-cache, impact, image-sources, scene-cast, attribution-refresh, run-make among them).

## Equivalence proof

New tests in `visual-cache.test.ts`: verdict mapping (generate on missing jpg → cached after a mock build → regenerate on a visual edit → adopt for a legacy jpg with no bake → regenerate when the same legacy jpg sits under a baked scene); and table-vs-run equivalence (`computeMakeImpact` buckets match `generateSceneVisuals` outcomes across a generate → edit → regenerate cycle).

End-to-end, the new `image-prediction` runner scenario drives the real CLI with `--image-provider mock` (offline, tiny rasters): the cold table predicts `adopt: 2` for the fixture's shipped legacy jpgs (zero spend — adoption writes sidecars, no generation), the build adopts them, and the warm table predicts `all 2 cached` while the resume regenerates nothing. All 13 runner scenarios pass.

## Planned behavior deltas (not silent)

- The table's adoption rule gains the bake guard: legacy jpg + baked text now reports `regenerate` (was `adopt` — the divergence; the run's behavior is unchanged and the table now agrees with it).
- `judgeImageSceneCache` carries a `reason` string; execution's stale-image log line now states it (`scene_N: stale image — regenerating (key mismatch …)`), replacing the vague `(visual/style changed)` suffix.

## Perf

Dry-run median 255 ms vs 233 ms parent baseline, +22 ms — within the max(100 ms, 15%) budget. The delta is the judge's extra `statSync` per scene at table time, not a regression in the run path (execution's check count is unchanged). 0 external calls across all 13 scenarios.

## Known limitations

- Historical-retrieval inputs (`sourceDigest`) are judged offline from the recorded source sidecar on both sides; a live retrieval that resolves a DIFFERENT picture re-keys at execution time — the table's prediction for that scene is then an over-report, documented and safe direction.
- The approved-reference (`castDigest`) path is judged, not exercised, in the equivalence tests: no fixture ships a character bible (PR 07/08 fixture work). `scene-cast.test.ts` covers the cast resolution itself.
- `imageCacheKey` assembly remains in two places by design: the judge (read path) and execution's `cacheKeyFor` (which must re-key with the post-borrow digest before writing a fresh sidecar). The RULE — verdict mapping and trust — is single-sourced; the argument assembly cannot merge without dragging retrieval timing into the judge.

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/make/ packages/cli/src/make-command.test.ts packages/cli/src/workflow-commands.test.ts packages/cli/src/visuals-command.test.ts scripts/migration-verify.test.mjs
node scripts/migration/verify.mjs all --repo .
```
