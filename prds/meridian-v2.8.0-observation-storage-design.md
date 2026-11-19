# Observation Storage V2

## Design Freeze

Frozen before implementation on 2026-09-16 for W5/AC09. This is an offline
storage-format change, not authorization to migrate or restart a live collector.
No package or manifest budget changes are part of this workstream.

## Layout And Runtime

- Runtime requires Node 22.13+ with `node:sqlite`. Node 18 is not supported by
  this storage format. The release owner must reconcile the package engine gate
  before release. No third-party dependency is introduced.
- Legacy `observations/POOL/YYYY-MM-DD.jsonl` remains untouched. A legacy pool
  without a published V2 generation fails with `observation_migration_required`.
- V2 is `observations-v2/POOL/store.sqlite`, SQLite user version 3. A SQLite
  transaction commits payload, event-ID index, window index and checkpoint
  together. FULL synchronous DELETE journaling, 4 MiB page cache, disabled mmap,
  file-backed temporary storage. No lifetime in-memory ID map or directory scan.
- Payload chunks are at most 64 KiB. Logical segments contain at most 4 MiB of
  chunks; segment numbers and byte counts are durable. SQLite pages/indexes, not
  an ever-growing JSON manifest, locate segments and identities. Each directory
  has a constant number of database/journal files, not one file per identity.
- Schema 3 adds interval indexes that seek directly to relevant window evidence.
  Earlier unpublished schema-2 staging databases are rejected; rebuild them
  offline from preserved originals. Migration report schema remains version 2.
- `events` has a unique event ID, canonical fingerprint, insertion sequence,
  timestamp, payload byte count and kind. An ID cannot change across dates,
  segments, late arrival, migration or restart. Swap finality/err gates apply
  before insertion and again on reading/migrating persisted evidence.
- New records: 256 KiB including newline-equivalent framing; append batch:
  4 MiB/10,000 records. A rejected batch is atomic. Migration accepts legacy
  valid records through 32 MiB, split into payload chunks without changing IDs or
  fields. Larger records, malformed complete lines, invalid UTF-8, invalid
  identities, unfinalized swaps and incomplete final lines block publication.
  Quarantine means preserve the entire original and report file/offset/length;
  never skip, truncate, invent or silently mark that pool migrated. A reviewed
  dedicated converter is required for records above the legacy limit.
- SQLite rollback recovery handles interrupted writes/torn journal tails.
  Uncommitted data is not evidence. Malformed committed payloads fail closed.
  Legacy torn JSONL tails are reported/quarantined, not automatically discarded.
- Private owned directories (0700) and regular single-link files (0600), with
  component-by-component symlink/forbidden-path checks. Reject unsafe existing
  objects rather than following or changing their permissions. The filesystem
  owner must not mutate the offline generation concurrently.

## Window Contract

`readObservationWindow(pool, {startAt,endAt,cutoffAt,cursor,budget})` returns
`{rows,complete,cursor,reason,work}`. The interval is half-open and at most 25h.
Rows from interval evidence (`source_request`, `repair_state`, `swap_cursor`)
  are indexed by their covered interval, not collection date.
Market rows are indexed by event time. Metadata/capability use durable latest
control pointers. Invalidations are indexed by signature and follow affected
swaps, even when recorded later. Pipeline-produced controls also carry their
requested interval. Returned rows retain insertion order for latest-request
semantics. Future recorded evidence is excluded by the caller's cutoff.

Each indexed seek/page is bounded. Default window cap is 32 MiB, 10,000 rows and
20,000 candidate references; callers can lower limits. No query sorts/scans the
lifetime corpus to find a window. Cursor binds database generation, pool and
exact requested window, and resumes candidate position. Any committed append
invalidates an outstanding cursor (including late events), returning an explicit
restart-required incomplete result, never false complete coverage. A page is not
a complete model input: callers must retain all preceding pages within their own
memory budget or abstain. The compatibility `readObservations(pool)` is bounded
and throws with a cursor on exhaustion; append never uses it.

The pipeline reads requested job/repair windows only. Its shared per-pass storage
budget caps bytes, candidate work and calls independently of retained history.
Incomplete, changed, corrupt or deferred input publishes an unavailable summary
and unavailable estimates, replacing any previous verdict. It never analyzes a
truncated prefix/tail as complete. Storage cursors/reasons are exposed in status;
no unbounded page accumulation is used to bypass the model-input cap. Market
repair and network request bounds remain separate.

## Offline Migration Protocol

The migration CLI requires an explicit private `--offline-root`, `--source`
legacy pool directory, `--pool`, and `--work` directory under that root. It never
discovers live roots or configuration. Source and work/target must be disjoint.
One invocation performs a bounded step; repeat the identical command to resume.
`--audit` reads source evidence and builds/verifies a disposable temporary V2
generation; it does not modify originals or publish a runtime target. Reports
contain paths, hashes, counts, offsets and reason codes, not observation payloads.

Source inventory is bounded to 4,096 daily files. Identity reconciliation and
chunk hashes live in SQLite, not a lifetime JS set. The source hash contract is
SHA-256 per 64 KiB chunk plus a SHA-256 rolling chain (initial 64 zero hex digits,
then SHA256(previous hex + chunk SHA256)); byte length is reported separately.
This explicit hash scheme permits durable hashing checkpoints without serializing
undocumented Node hash internals. Stat identity (device/inode/size/mtime/ctime)
and each chunk hash are checked on resume and before publication. Changed or
removed/added sources abort that generation; do not resume it against new input.

Migration checkpoints include phase, source file/byte offset, physical row count,
duplicate count, unique count and ordered ID/fingerprint reconciliation hash.
Each row and its checkpoint commit atomically. Interrupted operations roll back
and replay idempotently. Final verification streams source chunks again and
reconstructs target rows from bounded segments, verifying fingerprints, unique
counts and the ID reconciliation chain. Originals are never renamed or edited.
Invalid/oversize/torn records leave temporary output non-publishable for operator
review. No automatic discard switch exists.

Only an explicit `--publish TARGET` under the offline root may publish a fully
verified generation. Target must not exist; temporary output and target must
share a filesystem. Close/fsync database, atomically rename the generation
directory, fsync parent. A durable receipt binds target and source generation;
re-running after an interrupted publish recognizes the published receipt rather
than overwriting it. SQLite journal recovery plus phase checkpoints cover crashes
before/after row commits, verification and publication. Retain originals and the
receipt through rollout/rollback review. Never point old JSONL readers at V2 or
roll back over observations collected after publication.

## Operator Commands

Example paths below refer only to an operator-prepared, quiescent offline copy.
Commands must run in the approved isolated environment, never on live sidecars.

```sh
node scripts/migrate-post-close-observations.js --offline-root /tmp/offline --source /tmp/offline/original/observations/POOL --pool POOL --work /tmp/offline/work-POOL --audit
# Repeat until the report says ready, reviewing errors instead of bypassing them.
node scripts/migrate-post-close-observations.js --offline-root /tmp/offline --source /tmp/offline/original/observations/POOL --pool POOL --work /tmp/offline/work-POOL --publish /tmp/offline/staged/observations-v2/POOL
```

Publishing to this offline target does not deploy anything. Operator approval,
collector quiescence, Node version validation, full source/receipt review and a
separate deployment plan are required to select it as the runtime generation.

## Acceptance Evidence

Required automated tests: actual >32 MiB daily and cumulative source fixtures,
including the prior two 18 MiB valid-record reproduction; exact IDs/fingerprints,
small append after migration, cross-segment/date duplicates/conflicts, late
events, window cursors, restart and changed-generation behavior, bounded work,
partial/crash migration, changed-source abort, malformed/torn/oversize evidence,
permissions/symlinks and incomplete-window non-presentation. Run the existing
productivity suite in the source-only sandbox. No live data is an acceptance
fixture.

## Implementation Clarifications

The frozen layout above is implemented without changing the 32 MiB
manifest/snapshot budget. The following clarifications record the concrete API
and operational bounds, not a different storage layout:

- `readObservationWindow` additionally returns `wholeWindow`. `complete` means
  the scan reached its end; `wholeWindow` is false for every continuation page,
  including the final page. `buildProductivitySummary({observationRead})` refuses
  incomplete scans and isolated continuation pages. Page consumers must dedupe
  identities across pages; controls/invalidations can occur on multiple pages.
  Rows within each page are insertion-ordered; consumers needing an aggregate
  ordered model input must not simply treat a final page as the entire input.
- Metadata and each of the three capability types have indexed as-of heads.
  Interval controls carry `start_at/end_at`; metadata, capabilities and signature
  invalidations need no invented requested interval.
- Collector storage limits per pass: 64 MiB decoded payload reads, 100,000
  candidates, 256 window calls, 32 MiB append input and 50,000 append rows.
  A pool retains at most 32 MiB/10,000 rows. At most four candidate repair windows
  are inspected per pool, with a durable round-robin offset for larger sets;
  the existing four-window network repair bound remains. Append failures also
  invalidate that pool's summaries for the pass, even if previous evidence
  appeared complete. Jobs/summary enumeration is not a lifetime-observation scan.
  Initial over-budget windows are withheld individually, allowing other selected
  windows to collect; the durable rotation prevents an old dense window from
  monopolizing every pass.
- Byte bounds are serialized payload bounds, not a claimed OS RSS ceiling.
  SQLite cache is 4 MiB per connection. Parsing/canonicalization temporarily
  retains a bounded number of copies of one record; existing validation still
  bounds nesting to 32 and nodes to 500,000. Legacy records can therefore require
  more transient memory than new 256 KiB records, but never lifetime-sized memory.
- Migration defaults to 4 MiB source/hash work and 1,000 rows per invocation.
  API callers can request 64 KiB through 32 MiB and 1 through 10,000 rows.
  Atomic completion/verification of one legacy record may exceed the byte
  target by at most one 32 MiB record plus a 64 KiB source chunk. Incomplete lines
  are checkpointed as 64 KiB database chunks, not repeatedly copied as a growing
  string. A >32 MiB unterminated line blocks without scanning its entire tail.
- Migration serializes commands with an owner-checked, dead-owner-recoverable
  work-directory lock. Audit does write its explicitly named work directory;
  source read-only means no original observation file/directory is changed.
  Source stat inventory is rechecked each invocation; source chunks are checked
  when consumed and all are checked again before publication. Publication also
  re-verifies every target row rather than trusting an earlier ready report.
- The original source itself is the quarantine artifact. The blocked report
  includes file, checkpoint offset, buffered bytes, record-start bound and source
  length. Operators must retain the entire source, including a torn final line.
  No quarantined generation is accepted by the runtime reader.
- Prepare the private offline root, source copy, and target parent directories
  before invoking the CLI. A partial publish command must be repeated until
  `phase: published`; `ready` is audit completion only. Do not mix audit commands
  into a publication already carrying a target receipt. Disk headroom must cover
  originals, temporary database, SQLite journals and the largest legacy row.
- New small append replay uses the ID index only. Oversized legacy rows are
  imported/reconciled through the migration API, not re-submitted as new batches
  that exceed the new append limit. Originals retain their byte-for-byte hashes.

### Files And APIs

- `post-close-observation-storage.js`: bounded SQLite schema, payload segments,
  durable ID/window/control indexes, atomic append and resumable reads.
- `post-close-productivity-store.js`: existing `appendObservations` returns the
  inserted count; new `readObservationWindow` returns the explicit read envelope;
  `readObservations` is a bounded compatibility helper and throws on exhaustion.
- `post-close-productivity-pipeline.js`: window integration, shared pass budgets,
  `observation_storage` summary/status evidence and fail-closed economics.
- `post-close-observation-migration.js`: `migrateObservationStep(options)` for
  one durable offline step, report or blocked error with `error.report`.
- `scripts/migrate-post-close-observations.js`: audit and explicit offline publish.
- `test/test-v280-observation-storage.js` and
  `test/test-v280-observation-migration.js`: W5/AC09 regressions.
- `test/test-post-close-productivity-pipeline.js`: legitimate storage-contract
  update for V2 instead of appending bytes to a now-nonexistent daily file, and
  expanded research-only import allowlist; all prior economic gates retained.

### Verified Results

All execution used `node /tmp/opencode/meridian-audit-sandbox.cjs ...` from the
repository, Node 22.23.0, source-only `/work`, disposable fixture directories,
no network/live sidecar/configuration access:

```sh
node /tmp/opencode/meridian-audit-sandbox.cjs node --test test/test-v280-observation-storage.js test/test-v280-observation-migration.js
node /tmp/opencode/meridian-audit-sandbox.cjs npm run test:post-close-productivity
```

The observation suite has 31 passing tests after review, including two actual 36,001,596-byte
legacy fixtures: one daily file, and two 18,000,798-byte daily files. Exact
identity/fingerprint reconciliation and unchanged original SHA-256 hashes pass;
both permit a subsequent small append. Tests kill real child processes during a
row transaction and immediately before/after generation rename, then recover.
The existing productivity suite has 147 passing tests, no failures or skips.

Release packaging now declares Node >=22.13 and includes both new test files in
`test:v280`. No live migration, restart, or power-loss/filesystem hardware
durability claim follows from these synthetic tests.

Review corrections preserve legacy `startAt/endAt` payload fields while normalizing
only their index bounds. Controls with genuinely unavailable intervals are retained
but cause `legacy_observation_window_unavailable`, never invented coverage.
Publication retries reverify staged data. Snapshot builders batch inputs above
4 MiB without reducing the separate 32 MiB manifest budget.

Final review also adds an explicit sealed historical-snapshot import, preserving
valid legacy records through 32 MiB without relaxing new append limits. A bounded
migration work step commits its payload/index/checkpoint transaction once, rather
than fsyncing each verification row; FULL synchronization remains enabled.

Unknown legacy controls withhold historical coverage but do not stop new provider
collection. Complete refreshed coverage uses current stream heads and the latest
capability/provider evidence, with post-invalidation verification. A re-observed
identical swap retains its original identity/sequence and cannot disappear from
refresh evidence merely because it predates an unknown control. Final refresh
regressions cover these cases without changing schema 3.

## Completed Offline Rehearsal

The final disk-backed rehearsal is recorded in
`/home/bayu/.local/share/meridian-release-staging/meridian-v280-offline-3P60kA/assessment/final-report.json`.
It published 124 pools (24 populated, 100 empty) only to private staging and
reconciled all 548,858 unique rows from 54 source files. No duplicates, dropped
rows, malformed inputs or unknown-bound controls were found. Originals remained
unchanged through 2026-09-16T10:53:15.917Z. Snapshot completion at 10:35:24.378Z is
not an atomic live-collector cutoff.

Sources occupy 663,423,682 bytes; stored payloads occupy 662,874,824 bytes plus
548,858 source newline bytes. SQLite targets occupy 2,541,764,608 bytes. Plan for
this measured expansion, not the initial optimistic 1.5x estimate. Private disk
staging had an 8 GiB planning cap and 4 GiB free-disk reserve. Earlier tmpfs and
per-row-fsync attempts remain recorded as failed/incomplete rehearsals.

The final reader refresh corrections preserve the migration schema and all
payload/index identities; no remigration is needed solely for those corrections.
Before live selection, compare every original and target hash again while the
collector is quiescent, and preserve any live V2 pools created since the snapshot.
Do not replace an existing V2 generation or regard empty staged pools as evidence.
See `meridian-v2.8.0-rollout-record.md` for current deployment status.
