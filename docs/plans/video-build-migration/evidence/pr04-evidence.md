# PR 04 evidence — 共享 TTS 判定

Branch `migration/pr04-shared-tts`, parent `19291f8` (PR 01–03 merged into `huangjien/pstack1` per operator; this branch stacks on that merge).

## Structure that changed

The TTS cache judgment existed twice and had already diverged:

- Execution (`synthesizeSceneAudio`): key derivation + sidecar comparison + PR 03's byte-size trust.
- Dry-run table (`computeMakeImpact`): its own copy of the parameter assembly, key-only comparison (no byte check), plus its own provider mapping (`ttsCacheProviderName`) that sent unknown values — including `fake` — to `"edge"`.

Target shape: one `judgeTtsSceneCache()` in `tts-cache.ts` — key derivation, sidecar comparison, byte-size trust, and the four-verdict mapping (`cached | synthesize | resynth | undetermined`) live there and nowhere else. Both callers migrated in the same wave; the inline derivations and the now-orphaned `readTtsMeta`/`stat` import deleted. `runTts` returns `{ outputs, synthesized, cached }`; the CLI prints `tts: N cached, M synthesized`.

## Pin held

237 tests across `packages/make` + CLI entry suites + runner units stayed green through the move; the pre-existing suites (tts-cache, impact, narration, run-make) are the behavior pin. The two impact fixtures that hand-wrote pre-`bytes` sidecars were updated to record `bytes` — matching what real sidecars carry since PR 03.

## Equivalence proof

New harness asserts the table predicts the next build's spend exactly: `impact.ttsCached === next.tts.cached` and `[synth+resynth+undetermined] === next.tts.synthesized`, plus verdict-mapping unit tests (no WAV → synthesize; truncated → resynth; key stale → resynth; sidecar without bytes → undetermined; full match → cached). End-to-end, the new `dry-run-prediction` runner scenario runs the real CLI: cold dry-run prediction vs the build's printed spend, warm dry-run prediction vs the resume's spend — both match, 0 external calls.

Two divergences were found and fixed while proving equivalence (attack-the-premise, evidence in the probe):

1. `ttsCacheProviderName` mapped `fake` → `"edge"`, so the table judged fake-run sidecars under an Edge key. Now passes `fake` through.
2. `--fake` reached only the image side of the table; the TTS judgment now also resolves voice/provider under the fake namespace when `opts.fake` is set (the CLI already passed the flag; impact ignored it for TTS).

## Planned behavior deltas (not silent)

- The impact table gains the third outcome the plan names: `undetermined` (key matches, sidecar predates the byte-size trust check). CLI line: `tts: X synthesize, Y re-synth, Z cached, W undetermined` — omitted entirely when W = 0, so existing output stays byte-identical (plan §交付审阅).
- A truncated WAV now shows as `re-synth` in the table (was `cached` under the old key-only rule — the divergence PR 01's baseline exposed).
- `runTts`/`MakeReport` gained the `tts` spend counts; CLI prints one line.

## Perf

Dry-run median 233 ms vs 234 ms parent baseline (delta −1 ms), within budget. TTS call caps: warm resume synthesizes 0 (`tts: 2 cached, 0 synthesized`), 0 external calls across all 12 scenarios. All 12 runner scenarios pass, including new `vertical-reuse` (vertical fixture: make + resume reuse all narration) and `dry-run-prediction`.

## Known limitations

- English-workdir (`l10n/en-US`) narration reuse is not yet exercised end-to-end: `video translate` needs a live model and cannot run under the interception env. The translated fixture lands with the PR that adds it (07/08 fixture work), per the plan's "远程 fixture 缺失时，核心测试仍可运行".
- Provider fallback is covered at the resolution level (`resolveAvailableNarration` chain, narration.test.ts); a real provider downgrade mid-run stays execution-only by design (retry/fallback selection is execution's job).
- `judgeTtsSceneCache` is synchronous to keep the impact table sync; the execution path's per-scene check is now sync I/O inside an async pool — negligible at fixture scale.

## Reproduce

```bash
pnpm build
pnpm exec vitest run --coverage.enabled=false packages/make/ packages/cli/src/make-command.test.ts packages/cli/src/workflow-commands.test.ts scripts/migration-verify.test.mjs
node scripts/migration/verify.mjs all --repo .
```
