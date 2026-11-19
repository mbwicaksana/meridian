# Meridian v2.8.0 Runtime And Accounting Reliability PRD

## Status

- Owner: Meridian
- Created: 2026-09-16
- Target version: 2.8.0
- Baseline package version: 2.7.0
- Baseline Git HEAD: `ff33112de34c6e7b4c322136bd7bf7326cd7c1b4`
- Baseline source: dirty worktree, not HEAD alone; fingerprints below identify tested code
- Status: W1-W7 implemented and release-tested; live cutover blocked by active-position preflight
- Original authorization: test first, then write PRD; subsequently approved implementation and conditional live cutover
- Scope: position reconciliation, settlement accounting, state persistence, exit consistency, research storage, Insights reads, and one operational permission correction

The minor release groups reliability changes that add persisted
verification/policy metadata and a versioned observation-storage layout. A smaller
patch release can ship independently only after its scope and compatibility are
reviewed. Implementation results, acceptance mapping and the explicit deployment
blocker are recorded in `meridian-v2.8.0-rollout-record.md`. Baseline evidence
below is historical, not a claim that the final code still has those bugs.

## Ringkasan Untuk Operator

Pengujian membuktikan beberapa keadaan yang bisa membuat bot salah menganggap
posisi sudah tutup, mencatat angka sementara sebagai hasil final, atau memblokir
entry setelah permintaan close diulang. Pengumpulan data Insights juga dapat
berhenti untuk pool yang datanya melewati batas ukuran.

Update ini memperbaiki pelaksanaan dan pencatatan, bukan mencari setelan trading
baru. Trigger 1%, drop 0.75 untuk peak di bawah 5%, tier tinggi, stop-loss, ukuran
entry, dan cap harian tidak diubah. Perbaikan tetap dapat mengubah keputusan pada
kasus yang sebelumnya salah, misalnya tidak menutup posisi hanya karena API
sementara tidak menampilkannya.

Test reproduksi yang lulus berarti bug berhasil dibuktikan, **bukan bug sudah
diperbaiki**. Tidak ada transaksi, restart, perubahan izin backup, maupun perubahan
data live dalam pekerjaan pengujian dan penulisan PRD ini.

## Evidence And Isolation

Testing preceded this document. Final regression results were captured at
`2026-09-16T05:09:28.153Z`; reproduction evidence and hashes were finalized after
the additional recovered-PnL control, around `05:11Z`.

Test environment:

- Linux Bubblewrap with private network/PID namespaces, `--unshare-all`, and a cleared inherited environment.
- Node 22.23.0; TypeScript 5.7.3 for instrumented dashboard classes.
- Reviewed application source and installed dependencies mounted read-only at `/work`.
- Real home directory, live state/ledger/sidecars, PM2 sockets, runtime logs, and secret configuration were not mounted.
- Disposable `/work` and `/tmp` for generated fixtures; writable host output limited to `/tmp/opencode/meridian-audit-results-20260916`.
- Existing suites received writable copies of `*.example.json` and fixed fake API-key strings inside the sandbox only.
- A network probe returned `ENETUNREACH`; checks confirmed live home, state, ledger, and `.env` were absent.
- Synthetic VM reproductions used actual extracted source functions/blocks, not rewritten versions of the decision logic.
- Storage reproductions used the real store and real disposable files; dashboard reproductions used full classes transpiled in memory with an instrumented fake filesystem.

Do not run the raw application tests in the live directory without equivalent
isolation. Imports can load configuration, start timers, mutate test config, and
write logs even when trading is not explicitly invoked. `DRY_RUN` alone is not an
isolation boundary. Files named `*.txt` in the evidence directory are output from
synthetic tests, not production runtime logs.

## Baseline Test Results

### Reproductions

Final combined command, from `/home/bayu/meridian`:

```bash
node /tmp/opencode/meridian-audit-sandbox.cjs /bin/sh -c 'node --test /audit/meridian-audit-trading.cjs /audit/meridian-audit-accounting.cjs /audit/meridian-audit-insights.cjs > /results/final-reproductions.tap 2>&1'
```

Result: **22 tests passed, 0 failed, 0 skipped, exit 0**. These comprise 11
current-defect assertions covering 9 defect families, 10 controls, and one
provenance check. Descriptor and storage defects each have two variants.

| ID | Defect | Actual tested result | Boundary |
|---|---|---|---|
| R01 | Portfolio omission becomes false local closure | Empty and nonempty portfolios omitting an open synthetic position set `closed=true`, with zero exact-account checks; rediscovery does not reopen it | Full extracted discovery/sync functions; synthetic provider and persistence |
| R02 | Cached settlement promoted to authoritative | Matching API entry missing withdrawals reports $1 PnL, but cached values produce a committed $10 PnL, $105 withdrawal, $5 fees, `authoritative`, and `cached_fallback_used=true`; pending disappears | Actual settlement block plus accounting mutation; fake API and ledger |
| R03 | Reclose after finished accounting strands a new marker | Recorded attempt A is followed by new attempt B; absent-account preflight returns already closed; accounting rejects B and entry is blocked at only $1 realized profit | Extracted close, ledger and daily-cap code; no submission |
| R04 | State-save descriptor leak | 32 saves produce 32 opens, zero closes, 32 renames; same leak when fsync throws | Fake descriptor accounting; not a live exhaustion test |
| R05 | Reclamation guard race escapes retry | Guard appearing after owner write throws generic `Ledger lock reclamation in progress`, with zero automatic sleeps/retries; public result is `persist_failed` | Deterministic fake-filesystem interleaving |
| R06 | Stagnation ceiling differs between loops | Armed trailing, peak 2%, current 1.8%, drop 0.75, age/ceiling 240m: index evaluator returns null, state evaluator returns STAGNATION | Full extracted evaluators; valid synthetic min-age 120, stagnation peak 1, trigger 1 |
| R07 | Trailing confirmation combines two policies | Peak 2%; A=1.4 under drop 0.5 seeds count 1; B=1.2 under drop 0.75 confirms although A never crossed the new 1.25 floor | Serialized synthetic state with changed config; not live reload integration |
| R08 | Observation growth permanently blocks subsequent append | A crossing append succeeds at 36,001,614 stored bytes; later reads and a 180-byte append fail, including on a new date | Real store; separate cumulative-pool and single-file variants |
| R09 | Insights repeats whole-corpus work per page | 401 rows cause 3 full scans, 1,203 economics calls, 1,203 trade lookups and 2,406 JSON reads, even with zero eligible comparisons | Full instrumented TypeScript classes; not HTTP latency measurement |

Important controls passed:

- An already unresolved close marker blocks duplicate submission before the inner close; this is NOT the finished-accounting replay defect R03.
- Recording the same completed attempt remains idempotent and retains original PnL.
- No matching API entry keeps cached settlement provisional and pending; complete API data commits its own values.
- Explicitly incomplete scans, deployment grace, and a different owner do not close the tracked position.
- Armed stagnation below the ceiling and unarmed stagnation at the ceiling agree across evaluators.
- Unchanged drop 0.75 requires two distinct qualifying observations; a duplicate tick does not count.
- Synthetic trigger 1, sub-5 drop 0.75, mid drop 2, and high drop 2.5 retain current tier semantics.
- The legacy confirmed-trailing recheck really skips recovered PnL and emits an unrecovered exit; see the stale text-test failures below.

### Existing Regression Suites

Commands below ran inside the sandbox through:

```bash
node /tmp/opencode/meridian-audit-sandbox.cjs node /audit/meridian-audit-regressions.cjs
```

| Inner command | Final result |
|---|---|
| `node test/test-state-atomic.js` | Exit 1: 12 pass, 2 fail; fixed-length source-text checks are false negatives |
| `npm run test:v233` | Exit 0: all five component commands pass |
| `node test/test-stagnation-exit.js` | Exit 0: 33 pass |
| `node test/test-lessons-pending-accounting.js` | Exit 1: real eight-worker test hits the reclamation race |
| `node test/test-external-close-sync.js` | Exit 0 |
| `node test/test-pending-close-reconciliation.js` | Exit 0 |
| `node test/test-close-remediation.js` | Exit 0 |
| `node test/test-v212-settlement-telemetry.js` | Exit 0 |
| `node test/test-daily-realized-profit-cap.js` | Exit 0: 24 pass |
| `node test/test-deploy-sizing.js` | Exit 0: 25 pass |
| `npm run test:post-close-productivity` | Exit 0: 147 pass, 0 fail, 0 skipped |
| `npm --prefix dashboard test` | Exit 0: 82 pass, 0 fail, 0 skipped |

**10 of 12 regression commands succeeded.** No aggregate case count is claimed
across mixed custom harnesses. Separately, `npm --prefix dashboard run typecheck`
completed with exit 0 in the same sandbox; its recorded confirmation run ended at
`2026-09-16T05:18:25.836Z`. The full root `npm test`, build, PM2
integration tests, browser smoke, blockchain checks, and production latency/load
tests were not run in this session.

The `state-atomic` failures come from `test/test-state-atomic.js:154-173` searching
only the first 1,200 characters of `updatePnlAndCheckExits`. The relevant comment
is now at offset 1,565 and the recovery message at offset 1,915. The complete
function still performs the recheck (`state.js:1973-1978`), as the new behavioral
control proves. Repair these assertions; do not remove working recovery logic or
classify this as another runtime defect.

The pending-accounting suite failed with `Ledger lock reclamation in progress`.
Another worker then reported ENOENT during test cleanup. The deterministic R05
test separately isolates the initiating race. This run does not establish its
production incidence or a failure-rate estimate.

Initial harness attempts had missing sandbox `/tmp/opencode`, a missing dummy
OpenAI key, and read-only synthetic config rename errors. These were corrected
in the harness only. Their output is retained under the unprefixed result names;
do not count those setup failures as additional product defects. Final evidence
uses `final-*` filenames.

## Prior Operational Evidence

The earlier read-only audit is context, not a new measurement during these tests:

- At `2026-09-16T04:26:48Z`, collector status reported 769 jobs, 601 summaries generated in that pass, and 186 error entries: 146 budget-exceeded plus 40 unsafe/oversize.
- Metadata inspection at `04:27:27Z` found 18 pools above 32 MiB total and 3 daily files above 32 MiB. Error-entry counts are not unique pool counts.
- The local ledger then had 757 performance entries, zero pending, and zero authoritative entries with the cached-fallback flag. R02/R03 reproduction does not imply those 757 trades are corrupt.
- The operator backup `/tmp/opencode/user-config.backup-20260916T035949Z.json` still had mode 0664 under a 0775 directory when checked for this session. Only permissions were inspected, not contents. This establishes local exposure risk, not proof of another user reading it.
- Meridian PID 1892 and dashboard PID 88755 remained online at the session health check; neither was restarted by these tests.

## Goals And Invariants

- Keep genuinely open positions under protection when discovery sources omit them.
- Commit only complete, identity-bound authoritative settlement, once per actual close lifecycle.
- Keep ordinary accounting contention retryable without compromising lock ownership.
- Close every explicitly opened state-file descriptor, including failure paths.
- Apply one documented stagnation contract in both monitoring paths.
- Require all trailing-confirmation observations to belong to the same effective policy.
- Permit bounded observation reads and continued collection as history grows.
- Eliminate repeated whole-corpus Insights work while retaining all assessment gates.
- Restrict sensitive backup permissions without printing, copying, or committing secrets.

Trading configuration invariants are the operator-requested baseline, not a fresh
read of live configuration: trigger 1%, sub-5 drop 0.75pp, 5-to-10 drop 2pp, and
10-plus drop 2.5pp. Preserve SL, direct TP, OOR/low-yield thresholds, entry sizing,
maximum positions, and the $1,000 Asia/Jakarta daily-cap contract. No profit
improvement is claimed by this reliability release.

Explicit non-goals:

- No trailing optimization, new profit floor, ratcheting, or tier-boundary redesign. Existing downward floor jumps at 5% and 10% remain intentional behavior.
- No disabling safeguards to resume entry; unresolved accounting still blocks new entry, not risk-reducing management.
- No live-data backfill, blanket clearing of pending markers, or rewriting historical PnL.
- No changes to legacy learning inputs, signal weights, pool filters, or strategy selection.
- No fee-unit verification, model training, relaxed model gates, or numeric trailing recommendations from Insights.
- No unrelated cleanup of the dirty worktree, forced commits, PM2 migration, or changes to Charon.

## Functional Requirements

### W1. Position Discovery And Closure Authority

Affected source: `tools/dlmm.js:1058-1090,3420-3504,3680-3687`,
`state.js:2204-2275`, `index.js:1363-1384,2346`.

Treat indexed portfolio/relay omissions as discovery uncertainty, not proof of
closure. Before marking a missing tracked position closed, obtain exact-position
chain evidence with explicit commitment/context, matching wallet/lifecycle, and
bounded request time. Finalized account absence is required for this auto-close
path; a timeout, malformed response, or stale/conflicting observation preserves
the open local record and marks the scan incomplete for entry authorization.

Do not place new RPC waits on unrelated positions' protection paths. Coalesce
duplicate verification requests and preserve existing grace and owner checks.
Do not mark an unverified missing position as capacity available for a new entry.

For a previously auto-closed local record rediscovered as open, verify the exact
account and owner before restoring monitoring. Preserve deployment identity,
capital and confirmed peak; invalidate unsafe transient close confirmations.
If durable settlement already exists or lifecycle identity conflicts, report the
conflict and keep new entry blocked instead of silently reopening or erasing
accounting. A pending marker is not cleared solely because discovery changed;
it requires evidence resolving that specific attempt's submission status.

### W2. Authoritative Settlement And Idempotent Close

Affected source: `tools/dlmm.js:314-331,3919-3942,4166-4178,4695-4824`,
`lessons.js:229-257,435-477`.

Validate identity, deposits, withdrawals, fee completeness, finite amounts and
arithmetic consistency before setting settlement authority. Reuse the strict
recovery settlement validator where compatible rather than creating another
definition of authoritative. Missing values must not become zeros; real zero
fees remain valid. Cached/trigger amounts may support explicitly provisional
display, never fill missing authoritative accounting components. Do not subtract
protocol or execution costs twice or change the documented accounting basis.

An incomplete matching API row must continue bounded retries or remain pending,
not terminate retries as a successful settlement. All execution/relay/recovery
routes must use equivalent authority checks; the demonstrated defect was the
local close route, not proof that every route is defective.

Under the ledger lock, distinguish an unresolved close from one already fully
accounted for before creating a new marker. Repeating a completed close for the
same exact lifecycle returns an explicit idempotent result without new attempt,
network submission, or ledger mutation. Unresolved duplicates keep their current
no-resubmission behavior. Preserve rejection of genuinely conflicting attempts.
Do not treat any matching position string as sufficient if ownership/lifecycle
or settlement validity is uncertain.

Already-stranded conflicting markers require a separate evidence-bound repair
plan; the release must not automatically drop all conflicting markers.

### W3. Locking And State Persistence

Affected source: `lessons.js:89-158`, `state.js:333-355`.

Treat the post-owner-write reclamation collision as retryable contention within
the existing deadline. Cleanup/release must remove only the caller's lock, not a
replacement owner's lock. Keep live-owner protection and dead-owner recovery.
Do not paper over the race by swallowing errors, increasing timeout indefinitely,
or bypassing the lock. Tests must join/terminate all workers before cleanup so
one failure does not manufacture secondary ENOENT failures.

Retain the state writer's atomic temporary-file/rename behavior. Save the fd
returned by `openSync`, then close it in `finally`, including an fsync exception.
Test write, open, fsync and rename failures without exhausting real descriptors.
The current load-on-error empty-state fallback remains a related risk: add a
test proving an unreadable existing state is not overwritten as an empty registry
by a following mutation, and define a fail-closed write guard if that path fails.
This latter scenario was source-inspected, not reproduced in this session.

### W4. Exit Consistency

Affected source: `index.js:2582-2629`, `state.js:2115-2159`,
`config.js:698-706`, `state.js:1293-1391`.

Follow the existing stagnation PRD: once trailing is armed, stagnation does not
own that position, including the optional hard-age ceiling. Do not enable a
currently disabled/null ceiling or change any age/peak thresholds. Both full
evaluators and scheduled dispatch must agree for identical inputs. Other exits
such as OOR, low yield and SL keep their existing priority and authority.

Bind pending trailing confirmation to the effective settings that produced it.
On a relevant config change, reset/reseed pending evidence before counting a new
qualifying observation. Preserve confirmed peak, already-armed status, and any
submitted close intent. Keep duplicate/freshness checks. Legacy persisted pending
evidence without a policy identity is invalidated once rather than accepted as
new-policy evidence. This compatibility behavior is necessary because state is
persisted across restarts. Do not reset confirmations on every unrelated config
reload or change the intentional tier-crossing semantics as a side effect.

### W5. Bounded Observation Storage

Affected source: `post-close-productivity-store.js:68-93,278-312`,
`post-close-productivity-pipeline.js:567,591-592,721`.

Replace dependence on loading the complete lifetime pool history before each
append. Use bounded segments and an event-identity index/checkpoint so append and
requested-window reads remain bounded as history grows. Bound record size,
segment size, retained memory and work per pass explicitly. Preserve event-ID
idempotency and conflicting-duplicate rejection across dates/segments, including
late events, torn-tail handling and finalized-swap gates. Budget exhaustion must
produce a resumable cursor and an incomplete result, never silently complete
coverage over a truncated window.

The solution must handle existing oversized daily files, not only rotate future
files. Provide an offline, resumable migration with source hashes, row-count and
identity reconciliation, temporary output, atomic publication, and a preserved
original. Streaming must remain bounded even for malformed/oversized records.
Stop and report invalid evidence rather than inventing, dropping or truncating
rows. Existing valid long records need an explicit migration path or documented
quarantine; new record limits cannot silently invalidate persisted data.

Do not merely raise `MAX_INPUT_BYTES`, remove checks, delete old observations, or
merge a partial model input into a presentable verdict. Manifest/snapshot input
limits and secret/symlink protections remain independent and unchanged. Schema
and migration details must be frozen before implementing this workstream.

### W6. Insights Assessment Snapshot

Affected source: `dashboard/server/src/post-close-insights.ts:119-169`,
`dashboard/server/src/post-close-productivity.ts:270-293,336-390`,
`dashboard/server/src/read-model.ts:91-120,155-162`.

Compute a single fully gated assessment snapshot per refresh. Paginate/filter
that snapshot rather than calling the full-scanning list repeatedly. Summary and
trade views share the snapshot and concurrent refresh; assessable rows must not
require chart/observation loading solely to retrieve economics. Preserve the
detail verifier's authority checks, denominator, exclusions and redaction.

Use bounded cache freshness, initially at most 30 seconds, keyed/invalidation-
aware for model/source/summary generations. Changed or corrupt evidence must not
inherit a valid verdict from an older generation. If freshness cannot be assured,
label stale/unavailable data and withhold monetary conclusions. A cache alone is
not sufficient: move large synchronous I/O/parsing out of the serving event loop
or schedule bounded batches that allow other handlers to progress.

Trade-index refreshes can write SQLite during GET enrichment in current code.
Avoid repeated refreshes per row; an empty index must also have a valid freshness
state. Treat this as supporting work to W6, not an independently reproduced tenth
defect or a claim that GET currently changes trading data.

### W7. Operational Backup Permissions

After separate implementation/operations approval, verify the exact known backup
is a regular file owned by the expected user with no symlink substitution, then
restrict it to mode 0600. Prefer a private 0700 directory for future sensitive
backups. Do not open its contents, create another copy, commit it, or change the
shared `/tmp/opencode` directory's permissions globally. No permission fix has
been performed by drafting this PRD.

## Acceptance Matrix

All entries are future release gates, not completed fixes. Promote the synthetic
reproductions into durable regression tests that assert the desired behavior.
Do not retain assertions that require the bug merely to obtain a green release.

| ID | Required acceptance |
|---|---|
| AC01 | Empty/omitting portfolio with exact account still open preserves tracking and SL/trailing eligibility; uncertainty cannot free an entry slot |
| AC02 | Verified absence closes only the matching owner/lifecycle after the accounting precondition; timeout, stale context, wrong owner and rediscovery conflicts do not silently close/reopen |
| AC03 | Incomplete API row plus cache never commits or clears pending; complete authoritative response commits exactly once with its own values |
| AC04 | Reclosing an accounted lifecycle creates no new marker or transaction; unresolved duplicate remains blocked; conflicting identity remains fail-closed |
| AC05 | At least 1,000 synthetic saves have balanced open/close counts; failure injection also leaves no descriptor leak and no partial committed JSON |
| AC06 | Deterministic reclaim interleaving retries successfully; replacement-owner lock survives; eight-worker test retains every mutation in 50 consecutive isolated runs, workers joined before cleanup |
| AC07 | Both stagnation evaluators and scheduled dispatch agree below/at/above ceiling for armed/unarmed positions; armed trailing never exits for stagnation |
| AC08 | After drop 0.5 to 0.75, A=1.4 cannot help B=1.2 confirm at peak 2%; B is count 1 and a distinct qualifying C confirms; unchanged settings/duplicate ticks retain current behavior |
| AC09 | Existing >32 MiB single-file and cumulative-pool fixtures migrate without loss; subsequent small append succeeds; window reads and duplicate checks remain bounded and restart-safe |
| AC10 | 401-row Insights corpus uses one full assessment scan per refresh; simultaneous summary/trades requests share it; zero eligible rows cause zero chart/observation reads |
| AC11 | Corrupt/changed generation, stale cache, failed verifier and truncated scan cannot expose previously valid money/verdicts as current; counts match existing honest behavior |
| AC12 | In a documented 1,000-job synthetic benchmark: warm API p95 <=500 ms; cold refresh <=5 s; health p95 <=100 ms during refresh; report hardware, concurrency and measurement method |
| AC13 | Source-window false negatives replaced with behavior/structural tests; existing relevant suites and full isolated release regressions pass without retry-until-green or suppressed failures |
| AC14 | Trigger/drop tier invariant, SL, daily-cap policy, entry sizing and unchanged guards pass regression checks; no config values altered |
| AC15 | Exact sensitive backup has verified mode 0600 with no content disclosure; unrelated files and directory permissions untouched |

AC12 numbers are proposed engineering targets, not current measured performance.
If the implementation cannot meet them, report the evidence and seek a revised
target rather than claiming success from the operation-count reproduction.

## Delivery And Rollout

1. Preserve the tested source fingerprints and promote reproductions into reviewed tests. Turn each defect assertion into a failing desired-behavior test before its fix.
2. Deliver W1-W3 safety/accounting changes as a reviewable unit; apply W7 as an explicitly approved operational action. Do not weaken daily-cap gates to hide pending failures.
3. Deliver W4 with parity/reload tests, keeping numeric policies unchanged.
4. Freeze W5 layout and migration design, test disposable >32 MiB fixtures and crash recovery, then prepare an operator-reviewed migration plan. No live migration is implicit.
5. Deliver W6 with honesty tests, scan counters and controlled latency testing. Update release metadata and changelog only when implementation is accepted.
6. Run full regressions and builds in a network-disabled sandbox with synthetic configuration. Review unrelated dirty worktree changes rather than reverting them.
7. Deploy only with operator approval and an exact-position/accounting preflight. Restart only affected Meridian services, never Charon, and preserve state and pending records.
8. Monitor exact-position conflicts, authoritative/provisional accounting, pending age, descriptor trend, observation progress and dashboard responsiveness. Declare rollback triggers before rollout.

Rollback must not erase ledger entries, clear unresolved attempts, or restore stale
state over new observations. If W5 changes storage compatibility, quiesce that
collector and select a verified compatible reader/data generation; do not point
old code blindly at new segments. A safety failure may require pausing new entry
while keeping position protection running rather than an immediate blind restart.

Implementation may legitimately delay a close while waiting for evidence or stop
accepting cached PnL previously recorded as final. These are explicit corrections
to authority, not promises of unchanged incident-path behavior.

## Evidence Locations And Reproducibility

Temporary harness files are in `/tmp/opencode`:

- `meridian-audit-sandbox.cjs`
- `meridian-audit-bootstrap.cjs`
- `meridian-audit-regressions.cjs`
- `meridian-audit-trading.cjs`
- `meridian-audit-accounting.cjs`
- `meridian-audit-insights.cjs`

Evidence root: `/tmp/opencode/meridian-audit-results-20260916`.
Key artifacts: `final-reproductions.tap`, `final-regressions.json`,
`final-*.txt`, `dashboard-typecheck.txt`, `dashboard-typecheck-result.json`, and
`evidence-hashes.json`.
These paths are temporary and are not a guarantee of availability after reboot.
Before implementation, preserve reviewed synthetic harnesses/evidence in the
normal test/release workflow; a checkout of this PRD alone does not recreate them.

| Artifact | SHA256 |
|---|---|
| Final reproduction TAP | `ed943f0607b011c628bd5656270b3703849e0dbe0ac6e6dac2c29112e9769a60` |
| Final regression JSON | `524817569adb9454849111e3e6412b8d722fd97299d457171de2b3013ef68388` |
| Sandbox launcher | `64d4e58360cf99efe7c2d8f7b607de5959e9606711dbc1ca4a6c8533e1e05b3f` |
| Trading repro | `9e3f6536acb33de9230154e0286691559efbddeefe728f71ed74e99f24a49ef8` |
| Accounting repro | `7c752f5f3d8cd8d7226c3c1302def23e14b0ffe9a4e6f00700380ed015b788d2` |
| Insights repro | `5f4feb687fb0cc5feacf028b140524e140d58aecc597d782cb93f4a43262822c` |

| Tested source | SHA256 |
|---|---|
| `state.js` | `e2662f5fc7afa0fb3f06a00777334eead3cb22cd277aa19be098329668f75328` |
| `index.js` | `acdaaeafb23c9757d920bf7d6e490cd954e5d20501e83170350d33f0f8399c2a` |
| `tools/dlmm.js` | `ed26f6a75c89f225d4d7604ec5e5fe10fc91ea168751f270d70afc7311cff2c9` |
| `lessons.js` | `52639cbb20860cdd80f98adf3c31502b5671c2652015a5dcf64cbd18ecdebd62` |
| `config.js` | `baf6099d48da9dc12934456aa266df5a3655d6b49794f61279fe39bb4c699dcf` |
| `daily-realized-profit-cap.js` | `2870dbc0db6bbc3419d812e256225854ccb5cedc65e8254e1808673b622dfd45` |
| `post-close-productivity-store.js` | `317e5e3dca3c3c01996625ac0f6b8cd588b979cce5ff8afa1d38dad504b5455d` |
| `dashboard/server/src/post-close-productivity.ts` | `4bccc3e402818dee6aaf94c0b47fb87373eb9c77c20206ea1d8fd033d2d14663` |
| `dashboard/server/src/post-close-insights.ts` | `2bbf05c114530fd5cafb1c9217756aea75fdc8d7a30f450130fe029ecbf19260` |

Source extraction proves the exercised branches, not all import-time behavior,
actual Solana finality, transaction execution, production incident frequency or
financial loss. Existing suite passes do not negate the reproduced gaps. This
baseline evidence alone is not a release-complete declaration; consult the rollout
record for final tests and the remaining live cutover gate.
