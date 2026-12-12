# CLI and package retirement audit

A **manual, still-image video factory** is the smallest product boundary identified here that could cut the tracked code in half. It keeps the topic-to-MP4 workflow, deterministic QA, supplied footage rendering, and local project artifacts. It gives up unattended channel operations, in-repo platform publishing, localization, and several editorial and media features currently used in production.

## Size and confidence

The baseline is 665 tracked TypeScript, JavaScript, Python, Swift, and shell source files under `packages/`, `scripts/`, and `bin/` with recognized source extensions. I counted physical lines in the current checkout, including the previous consolidation. This excludes media, docs, prompts, lockfiles, generated output, and extensionless launchers. Tests are identified by their `.test.` filenames and counted independently.

| Measure | Baseline | 50% target | Gross candidate pool |
| --- | ---: | ---: | ---: |
| Source and tests | 148,640 | 74,320 | 79,135 (53.2%) |
| Source excluding test files | 83,177 | 41,589 | 43,376 (52.1%) |

The [file inventory](cli-retirement-inventory.csv) assigns each file to one group. Candidate counts include tests dedicated to the removed behavior. Mixed integration tests stay in the shared bucket. These are counts of candidate files for a proposal. The net result depends on compatibility adapters, retained functions in candidate files, and regression coverage for remaining behavior. The pool leaves **4,815 total lines** and **1,787 non-test lines** of margin above the respective targets.

## Retirement decisions

| Feature group | Gross lines | Non-test lines | Behavior lost and boundary to preserve |
| --- | ---: | ---: | --- |
| Channel operations | 19,892 | 11,156 | Retire all `backlog` subcommands, `db`, `analytics`, and `prices` from the core distribution. Export existing backlog, publication and analytics records first. `draft --from-backlog`, publish receipts, scheduler jobs, and website/data API sync need an explicit migration. Preserve novel and visual approval as local project gates for any projects still supported. |
| Platform publishing | 11,681 | 6,958 | Retire `youtube`, `bilibili`, `douyin`, `wechat`, `thumbnail`, `shorts`, `vertical`, and companion upload scripts from core. Preserve the final MP4 and local QA output. Generic pre-authored portrait storyboards can stay supported by the renderer. The automatic vertical derivative and platform metadata and upload steps move outside core. |
| Editorial review and iterative revision | 11,109 | 5,335 | Retire `review`, `revise`, the review panel, structured patches, and iterative draft judging. Keep a direct draft path and deterministic validation. This changes automatic fact-check escalation, generator selection, and revision behavior. Preserve manual review checkpoints and convert the surviving cross-feature tests to the new entry point. |
| Footage acquisition and editing | 7,793 | 5,361 | Retire `clips`, `edit`, shot catalogues, AI clip beats, sourcing and associated keyframe production scripts. Keep rendering with operator-supplied footage if desired. Separate the existing local footage binder and `make-footage` preflight from sourcing. Remove the AI clip options from `visuals`. |
| Standalone authoring and audio verbs | 6,154 | 3,037 | Retire standalone `research`, `script`, `storyboard`, `motion`, `audio-plan`, `audio`, `audio-asset`, and `mix`. Preserve research functions used by draft and the audio pipeline used by make. Existing motion declarations stay readable through VDSL and the renderer. |
| Historical picture sourcing | 5,330 | 2,625 | Retire historical-image planning, search, licensing selection, retries and newly generated attribution sidecars. Keep arbitrary supplied local images and historical credit files. Current projects with borrowed media need an inventory-filtered migration so existing credits remain associated with the media. |
| LLM decision and advisory QA | 4,742 | 2,585 | Retire the shared decision provider runtime, multimodal rubric execution, advisory QA, and caption-overlap shadow calls. Keep deterministic reports and checks. Retain structural prompt evals after pruning retired targets and decoupling hosted rubric execution. |
| Character continuity and voice casting | 4,021 | 2,042 | Retire `character`, character-sheet generation and runtime cast resolution, and dialogue dubbing. Keep ordinary single-voice narration, pre-baked assets and manual approval for supported projects. Existing character references need to be baked, migrated, or explicitly marked unsupported. |
| Extra operator tools | 3,501 | 1,963 | Retire `studio`, `theme` inspection, `retrospect`, `learn` entry points, `scene` history CLI, `decision inspect`, and specialist benchmark scripts in this group. Keep themes, local project discovery and checkpoint mechanics used by core. Keep the still-image `visuals` approval path, structural prompt tooling, and the previous audit tooling. |
| Localization | 3,246 | 1,648 | Retire `translate` and l10n workdir generation and condensation. Keep direct authoring and rendering in either supported language where the core accepts it. Freeze existing language workdirs or export them as independent projects before removing cross-directory lookups. |
| Generated video provider adapters | 1,666 | 666 | Retire the media-generator video adapters after removing their consumers in Shorts, Clips and visual clip-beat generation. Keep image adapters and operator-supplied media. |
| **Total candidate pool** | **79,135** | **43,376** | |

## Package boundaries

| Proposed outcome | Packages and interfaces |
| --- | --- |
| Candidate for removal from core | `bilibili`, `douyin`, `youtube`, `video-sources`, `image-sources`, `agent-storyboard`, `motion`, `script`, `review`. Several have public npm entry points. External consumers are unknown and need an explicit deprecation or an independently maintained package. |
| Keep with narrowed responsibility | `cli`, `draft`, `make`, `llm`, `media-generators`, `qa`, `prompts`, `learn`. The latter can retain its store and prompt-rule interface while losing its CLI. The prompt eval runner currently imports the storyboard agent, review judge and decision rubric; pruning those eval targets is required before removing those packages or modules. |
| Preserve as shared runtime | `audio-assets`, `audio-mix`, `audio-plan`, `media`, `research`, `theme`, `tts`, `vdsl`, `video-components`, `video-renderer`, `workflow`. Preserve local read/write and project adaptation contracts across these packages. |

The retained CLI starts with `new`, `draft`, `make`, `preview`, `final`, `validate`, `status`, `qa`, `visuals`, and approval controls. Keep the supplied-footage path where it is still an intended input. Scope changes in mixed files such as `make-command.ts`, `draft-command.ts`, and the QA command need to be implemented and counted separately.

## Choosing the boundary

Start with the overlapping standalone verbs, AI footage acquisition/editing, surplus operator tools, and generated video adapters. Those four buckets total **19,114 lines (12.9%) gross**, even if every candidate is removable. If channel operations stay in the repository, the full plan falls to **59,243 lines (39.9%)**. If platform publishing and localization both stay, it falls to **64,208 (43.2%)**. If all three stay, the proposed cuts reach **44,316 (29.8%)**. Keeping those workflows and reaching 50% would require a substantially narrower rendering or authoring product, or an architectural rewrite with a separate estimate. Moving workflows to another service reduces this repository's size while transferring maintenance.

Local records dated November 12 through December 12, 2026 include 92 `backlog-auto` receipts (76 succeeded, 16 failed), 60 successful `draft-judge` receipts, 3 successful translation receipts, and 4 successful records each for YouTube, Bilibili and Douyin. A receipt can represent a no-op, packaging-only result or retry. This sample establishes that these workflows are exercised and cannot establish adoption for every command or external client.

Before deletion, decide the fate of unattended production, distribution, and bilingual delivery. Export and verify old records, disable migrated launchd schedules, and preserve explicit approval or migration failures for old projects. Use the clean build, lint, CLI contract checks, deterministic QA, preserved property tests and a supplied-footage render as the acceptance gate. Measure the final code size with the same scope after adapters and tests are in place.
