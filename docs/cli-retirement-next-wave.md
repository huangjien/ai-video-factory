# CLI retirement after the first wave

At `e6d0f6f`, the repository has **131,368 tracked source and test lines** across 575 files under packages, scripts, and bin, using the same scope as the first audit. Of those, 72,806 are outside test files. The first-wave commit removed 17,493 net lines from its 148,861-line parent. Estimates below count whole candidate files, except where noted. Shared callers, compatibility shims, and retained tests can reduce the net savings.

## Cut first

| Cut | Gross lines (non-test) | What changes |
| --- | ---: | --- |
| Advisory and shadow Decisions API | **6,508 (3,535)** | Retire the separate decision provider runtime, draft-bar and review-verdict shadow runs, QA triage and caption-overlap shadow calls, and the extra decision score alongside prompt evals. Keep real draft judging, backlog ranking, deterministic QA and final-render gates, structural prompt evals, and the regular chat-model rubric. Existing decision logs stay readable as project artifacts. |
| Standalone `video revise` | **1,026 (591)** | Keep `video draft --from-review`, its artifact loader, and the shared patch engine. The standalone command's extra options, validation and review behavior are retired. Users who rely on that command need the migration documented. |
| Standalone `video review`, optional | **Up to 878 (441)** | This stops generation of the standalone content, visual, and technical review files. Extract the loader so existing review artifacts still work with `draft --from-review`. Keep automated article scoring. |

The first two cuts total **7,534 gross lines, or 5.7% of the current tree**. Adding standalone review raises the gross ceiling to **8,412 lines, or 6.4%**. The first cut is the best starting point because it removes extra model calls while leaving the production decisions in place. Four local decision log files contain 52 draft-bar observations, so the diagnostic data is exercised even though it does not select the draft.

The 6,508-line count comprises 1,088 lines of QA advisories and tests, 3,654 lines of decision runtime and provider code, and 1,766 lines of draft and review shadow callers, the decision-rubric adapter, their tests, and the caption corpus builder. The last number includes the review shadow module. The standalone review and revise estimates exclude that module, as well as shared review code and the real draft judge. If published SDK consumers still need the Decision API, the 3,654 runtime lines stay in-tree or need a separately supported package. In that case the first two cuts fall to at most **3,880 lines** before any other compatibility retained by those consumers.

## Cut only with output changes approved

| Cut | More gross lines (non-test) | What changes |
| --- | ---: | --- |
| Automatic historical-image sourcing | **5,330 (2,625)** | The same automation can still render and publish, with generated or operator-supplied stills in place of new archival search results. The feature is enabled by default for historical scenes. Preserve old asset credits and sidecars, including the digest reads make uses for cache invalidation. Do not remove provenance for existing images or supplied clips. |
| Automatic dialogue dubbing | **1,792 (1,014)** | Use one narrator in new automatic runs. Preserve existing per-scene WAVs, character-art identity, and approval gates. Audit the voice-cast artifact and quality receipt readers before changing that stage in make. |

The broader plan totals **15,534 gross lines (11.8% of the current tree)**. Combined with wave one, that is **22.2% of the original baseline** before retained adapters and tests. The broader plan still leaves approximately **41,400 lines** to remove to reach 50% of the original baseline.

## Keep for the protected workflows

- **Backlog automation.** Keep the store, scheduler, quotas, locking, ranking, draft/approve/render sequence, retries, and publish receipts. Harvest and judging read analytics and lane definitions. Preserve the active article judge, which is separate from the draft-bar shadow caller.
- **Publishing.** Keep the platform packages, credentials, upload and packaging paths, thumbnails, vertical derivatives, and Shorts provider adapters. The auto lane calls these features and their receipts. The video-generation adapters removed from other call sites in the first wave still serve Shorts.
- **Localization.** Keep article translation, budgeted condensation, language workdirs, caption and timeline alignment, and shared asset resolution. Automation calls translation directly between the Chinese and English publishes.
- **Supplied footage.** Keep `make-footage` preflight, local clip precedence, clip duration checks, Remotion binding, captions and audio, and `final --mix`. Automatic archival-picture lookup is separate from this path.

The audit inspected current sources and local diagnostic receipts. It did not change runtime code or establish whether external package consumers use the candidate interfaces.
