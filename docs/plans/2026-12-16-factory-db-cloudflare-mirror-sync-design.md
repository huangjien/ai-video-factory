# Syncing the backlog into the Cloudflare D1 mirror (2026-12-16)

Companion to `~/workspace/website/docs/plans/2026-12-14-factory-db-admin-tabs-design.md`
(slice 6 there). This doc designs the **factory side**: when and how the
authoritative `data/factory.db` reaches the D1 mirror the website reads.

Status: **design** — not implemented.

## 1. Current state (three Cloudflare paths, one authority)

`data/factory.db` is the authority; `backlog.yaml` is an export of it
(2026-12-13-backlog-db-truth-design). Three derived payloads already leave the
repo:

| Path | Payload | Consumer | Trigger |
| --- | --- | --- | --- |
| `video backlog sync` → data-api `backlog` namespace | `backlog.yaml` | data-api's own backlog viewer | quiet sync after every mutation |
| `video db import` → data-api `assets` namespace | db export (YAML) | data-api viewer | explicit + db import path |
| `video db push` → data-api `PUT /api/v1/factory/import` | NDJSON rows | **D1 mirror** (website admin tabs) | manual only |

The website's BacklogTab reads the D1 mirror (website doc §3, slice 1 done).
Its freshness is therefore bound to how often `video db push` runs — today:
only when a human remembers. Slice 6 asks for the mirror to ride the same
hooks the YAML path uses.

## 2. The contract stays exactly as built

The mirror contract needs **no protocol change**:

1. CLI fetches `GET /api/v1/factory/schema` (the manifest).
2. Gate both ways: local schema newer than manifest → abort ("deploy the
   updated worker first"); manifest implements a schema the CLI knows →
   export exactly the manifest's tables with exactly those columns.
3. Export → NDJSON (`{"table", "row"}` per line), `PUT /api/v1/factory/import`
   with `X-Factory-Tables` and `X-Factory-Schema-Version` headers and the
   write token (`DATA_API_TOKEN`, endpoint `DATA_API_URL`).
4. Worker converges each declared table on the payload (delete + chunked
   inserts, one transaction per table, mirror state recorded last).

Because the import is a **snapshot swap**, every push is a full refresh —
there is no diff protocol to design. Freshness is a property of *when* the
push runs, not of what it contains.

## 3. Trigger design: one hook, two payloads

`syncBacklogQuietly(repoRoot)` (`backlog-cloud.ts`) already fires after every
mutation that touches the store:

- `backlog-command.ts` — add / approve / drop / reset / record / sync
- `backlog-judge-panel.ts` — judge writes
- `backlog-auto.ts` — auto-producer (only when it changed something)
- `make-command.ts` — publish / stage stamps
- `shorts-command.ts` — shorts stamps

**Design: add the D1 push to the same hook.** Rename the wrapper to
`syncStoreToCloudflareQuietly(repoRoot)` and run, in order:

1. `video db import`'s file→db reconciliation is *not* re-run here — the hook
   only fires after a code path that already wrote the database. (The
   receipts path — `wechat/upload.json` harvest etc. — calls
   `video db import` explicitly first; its quiet sync then sees the fresh db.
   Ordering invariant: **file → db → cloudflare**, never file → cloudflare.)
2. YAML push (unchanged, sha256-deduped by the worker).
3. D1 push: manifest → export → PUT, with the gates from §2.

Both pushes are best-effort: never throw into the caller's command, one
`console.error` line on failure, retried by the next mutation's hook. A
failed push is visible on the website tab as an old `imported_at` — staleness
is displayed, never hidden (website doc's freshness rule).

**2026-12-28 追记——挂点下沉到唯一写入口。** 上表靠各命令自觉调用，后来新增的
路径（harvest、draft）和直连 store API 的脚本漏接：2026-12-27 一次全量 harvest
把 152 条写进了本地数据库，远端毫无动静。现在 `saveBacklogStore`——所有变更的
唯一出口（含 recordLinks / recordPublish / recordQuality）——保存成功后自己经
动态 import 触发 `syncStoreToCloudflareQuietly`（动态导入：db-mirror-push →
backlog-cloud → backlog-store 是环，写路径不能静态引）。上表所列的命令级调用
已退役；`video db import` 保留显式同步（它绕过 store 写入器直接写库），
`video backlog sync` 保留为手动治愈口。「每次 store 变更 ⇒ 远端跟随」从约定
变成了构造保证。

## 4. Skipping no-op pushes (local hash, no protocol change)

The import is write-amplifying (delete + reinsert per table) while most
mutations touch nothing the mirror reads (e.g. a `make` stage stamp that only
moves `progress`). Cheap skip, worker unchanged:

- After exporting the NDJSON, hash it (`sha256`, same primitive as the YAML
  path) and compare against `data/.mirror-push.sha256` (git-ignored, one hex
  line). Equal → skip the PUT, report `unchanged`.
- Different (or state file missing) → PUT, then write the hash **only after
  HTTP 2xx**. A failed push leaves the old hash, so the next hook retries.
- The hash covers payload bytes only — schema-version changes always
  re-push (they change the export), and the worker's mirror state keeps
  recording `imported_at` on every real push.

Worker-side skip (send `X-Factory-Content-Hash`, let `factory_mirror` compare)
is deliberately deferred: it saves D1 writes but needs a worker migration; the
local hash already removes the common case.

## 5. What the mirror covers grows for free

The push exports **whatever the manifest declares**. When website slices 2–5
add `videos`, `video_metrics`, `run_steps`, `judge_runs`, `judge_rankings`,
`lessons`, `idea_events`, `publish_receipts` to the worker registry, the same
hook starts mirroring them with zero CLI change. The CLI must not special-case
table names anywhere — one reason the exporter is manifest-driven today.

## 6. Edge cases carried over from the reference doc

- WeChat short links have `platform`/`video_id` NULL — mirrored as NULL; the
  site says "unlinked", no join invented.
- Timestamps are TEXT in two shapes (`…+00:00` receipts, `YYYY-MM-DD`
  videos) — the exporter writes exactly the stored strings, **never JS
  `Date`** (SQLite bind rejects Date objects; that failure class already
  bit the receipts path on 2026-12-15).
- `video_metrics` rows are cumulative snapshots; the mirror keeps all of
  them (dedup, deletion, or "latest day" filtering is a read-side concern).

## 7. Failure modes and their answers

| Failure | Behaviour | Repair |
| --- | --- | --- |
| `DATA_API_TOKEN` unset | `skipped`, one line | set the secret; next mutation retries |
| manifest fetch fails (worker down / DNS) | `failed`, non-fatal | next mutation retries; `video db push` manual |
| schema gate trips either way | `failed` with the exact message | deploy the matching worker, then push |
| PUT fails mid-import | worker rolls back per table; mirror state not advanced | same retry |
| hash file deleted | full re-push (harmless, idempotent) | — |

## 8. Cutover

1. Land the hook + hash skip (CLI only). `video db push` stays manual.
2. Run the factory for a few days; watch the tab's `imported_at` track
   mutations. No website change needed.
3. Only when the data-api's own backlog viewer is migrated to the mirror:
   retire `syncBacklogToCloudflare` (the `backlog` namespace YAML) — the
   assets-namespace db export (`syncDatabaseExportToCloudflare`) is decided
   separately with its consumers. The website cut over already (slice 1).

## 9. Verification

- CLI unit tests: hook fires on a mutation; network failure does not fail the
  command; hash skip skips the PUT and still writes nothing; failed PUT keeps
  the old hash; schema-gate error surfaces verbatim.
- Property test already in place for the YAML path extends to the new
  wrapper (quiet sync never throws).
- E2E (website doc §6): apply migration, run the data-api worker, mutate one
  idea locally, watch the tab update without any manual push.
- Existing suites: `pnpm lint`, `pnpm format:check`, `pnpm test` in both
  repos.
