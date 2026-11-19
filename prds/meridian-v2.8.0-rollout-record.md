# Meridian v2.8.0 Rollout Record

## Release State

- Updated: 2026-09-16 UTC
- Implementation: W1-W7 complete, reviewed and tested
- Runtime requirement: Node >=22.13.0; installed PM2 interpreter reports 22.23.0
- Release metadata: six package/lock manifests and workspace versions identify 2.8.0
- Trading config values: not changed by this release
- Offline migration: complete, original data preserved
- Live deployment: **BLOCKED by active-position preflight; not performed**
- Original Git HEAD: `ff33112de34c6e7b4c322136bd7bf7326cd7c1b4`; dirty worktree retained, no commit created

The operator approved implementing the entire PRD, then explicitly approved a
conditional live cutover: proceed only after fresh chain/accounting preflight,
abort if a position, pending accounting or data conflict remains. That abort
condition was met. This record does not describe the release as live or 100%
rolled out.

## Delivered Scope

| Workstream | Implemented behavior | Evidence |
|---|---|---|
| W1 | Finalized exact-account verification for missing/rediscovered positions; latest-discovery and lifecycle checks at final mutation; scoped protection observations cannot authorize entry | `test/test-v280-position-discovery.js`, `test/test-v280-state-discovery.js`, `test/test-v280-state-sync.js` |
| W2 | Bounded strict settlement across local/relay/recovery; no cached or trigger values promoted to authority; completed replay validates owner/lifecycle and creates no new marker | `test/test-v280-settlement-authority.js`, `test/test-v280-ledger-idempotency.js` |
| W3 | State fd closure, corrupt-state write prevention, ownership-safe retryable ledger locking and joined workers | `test/test-v280-state-persistence.js`, `test/test-v280-ledger-lock.js`, `test/test-v280-ledger-stress.js` |
| W4 | Armed-trailing stagnation parity, policy-bound confirmation, legacy pending invalidation, scheduled/executor integration | `test/test-v280-state-exits.js`, `test/test-v280-state-integration.js` |
| W5 | SQLite schema-3 segmented payload/index storage, bounded windows/cursors, historical snapshot import, resumable FULL-durability migration, current refresh/invalidation evidence | 31 observation storage/migration tests plus 147 productivity tests; all-pool offline rehearsal |
| W6 | Shared generation-bound assessment snapshot, worker parsing/verification, no economics chart reads, empty-index freshness, read-only schema-3 detail events | 92 dashboard tests, benchmark and offline browser smoke |
| W7 | Exact sensitive backup restricted from 0664 to 0600 after owner/type/link/inode checks | Permission-only operation and final stat, contents never read |

`tools/base-mint-age-sizing-replay.js` also stopped fabricating input rows from a
manifest when source rows are absent. Required replay/risk tests now use explicit
synthetic evidence. Original historical financial assertions remain in separate
opt-in tests with explicit source/hash checks, not silently declared passed.
No age-sizing policy, multiplier or financial history was changed.

## Final Automated Verification

Entry point:

```bash
npm run test:isolated
```

Durable harness source: `scripts/run-isolated-tests.cjs`,
`scripts/isolated-test-bootstrap.cjs`, `scripts/verify-v280.cjs`.
Linux Bubblewrap, private network/PID namespaces, source read-only, synthetic
configuration, no live state/ledger/logs/PM2 mount. Only generated evidence leaves
the sandbox. Vite's temporary config cache is a private writable overlay; installed
dependencies and application source remain read-only.

Final evidence root: `/tmp/opencode/meridian-v280-release-Flzgep`.

| Command | Exit | Result |
|---|---:|---|
| `npm run test:v280` | 0 | 167 tests pass, zero failures/skips; then 50 consecutive eight-worker rounds and version check pass |
| `npm test` | 0 | Entire configured root chain completed |
| `node test/test-state-atomic.js` | 0 | 14 pass; stale source-window assertions replaced |
| `npm run test:pm2` | 0 | Config checks and 28 process-control tests pass, no real daemon exercised |
| `npm --prefix dashboard test` | 0 | 92 pass, zero failures/skips |
| `npm --prefix dashboard run typecheck` | 0 | Client and server pass |
| `npm --prefix dashboard run build` | 0 | Client and server build pass |
| `node --import ./dashboard/node_modules/tsx/dist/loader.mjs dashboard/server/test/insights-benchmark.ts` | 0 | All synthetic API latency gates pass |

All eight final commands passed. The harness verified no source hash drift during
the run. AC06 retained all 400 mutations, joined all 400 workers, and failed zero
of 50 rounds. Source and artifact fingerprints are retained in
`source-hashes.json`, `sandbox-result.json` and test-specific evidence.

The configured root chain prints one pre-existing optional historical daily-cap
stream skip because its source-locked historical data is unavailable. Its 24
required synthetic policy checks pass. Historical age-sizing and risk datasets
were not reverified and were not reconstructed to force green results. This is a
testing limitation, not a waived runtime accounting guard.

Earlier integration failures are retained, not hidden: missing historical
fixtures, obsolete text assertions, dashboard schema-2 assumptions and the Vite
read-only cache were corrected with focused tests/isolation changes. An earlier
benchmark during concurrent migration missed the cold target (6,936 ms); the final
serial release run below passed. Neither that failed run nor synthetic tests are
represented as production performance or guaranteed deadlines under arbitrary
host load.

## Acceptance Matrix

| Criterion | Status | Final proof and boundary |
|---|---|---|
| AC01 | PASS, isolated | Omitted open account retains monitoring; executor accepts only fresh target-bound protection and entry remains blocked |
| AC02 | PASS, isolated | Finalized absence, owner/lifecycle/current-discovery rechecks and conflict cases; real provider incident timing not simulated exhaustively |
| AC03 | PASS, isolated | Incomplete/cache, complete, retries, byte/row limits, relay/recovery tests |
| AC04 | PASS, isolated | Finished and unresolved retries distinguished; malformed historical replay does not clear pending |
| AC05 | PASS, isolated | 1,000 saves, balanced opens/closes, write/open/fsync/rename faults, unreadable registry protection |
| AC06 | PASS, isolated | Deterministic races and 50/50 real eight-worker rounds; no lost mutations/cleanup races |
| AC07 | PASS, isolated | Both evaluators and extracted scheduled dispatch agree on armed/unarmed ceiling boundaries |
| AC08 | PASS, isolated | Old-policy A cannot confirm new-policy B; C required; restart/duplicate/unchanged-settings controls |
| AC09 | PASS, isolated/offline | >32 MiB variants, ID conflicts, late events, cursors/crashes, refreshed evidence; all 548,858 existing rows reconciled offline |
| AC10 | PASS, isolated | 401 rows cause one full scan; simultaneous summary/trades share; no economics observation reads |
| AC11 | PASS, isolated | Corrupt/changed/stale/truncated evidence cannot inherit presentable money; schema-3 reader fails closed |
| AC12 | PASS, synthetic benchmark | Cold 4,460 ms, warm p95 149 ms, health p95 11 ms; not live network/disk-cache-cold measurement |
| AC13 | PASS, configured release suites | Full root/release/dashboard/typecheck/build pass; optional historical streams unavailable as disclosed above |
| AC14 | PASS, isolated | Numeric trading policy/config values unchanged; synthetic 1/0.75/2/2.5 tier invariant and SL/cap/sizing regressions |
| AC15 | PASS, operational | Exact backup mode 0600, owned single-link regular file, content not read/copied |

Acceptance tests passing are separate from deploying the release. Production
cutover, live migration selection, and post-deploy smoke remain incomplete.

## Performance And Browser

Benchmark: actual Fastify routing/serialization via injection, 1,000 verified jobs,
296,333,230 bytes of synthetic prepared artifacts, all seven horizons, eight
concurrent summary/trade requests and 200 warm requests. Real model verifier runs
in workers. Host: Intel i5-4300U, four logical CPUs, 7.66 GB RAM, Node 22.23.0.

- Cold refresh: 4,460.32 ms, target <=5,000 ms.
- Changed-generation refresh: 3,992.28 ms.
- Warm API p95: 148.93 ms, target <=500 ms.
- Health p95 including timer scheduling delay: 11.05 ms, target <=100 ms.
- Observation reads during assessment: zero.

`v280-insights-benchmark.json` retains raw samples and measurement method. Files
were on sandbox tmpfs; these results are not live disk/network benchmarks.

Offline built-client smoke: 42 browser checks and 15 static-server checks passed.
Fresh Chromium, desktop 1440x1000 and mobile 390x844, no overflow in collapsed or
expanded Insights, no console/page errors, technical details closed initially,
withholding advice visible. APIs were mocked; external requests, mutations,
WebSockets and service workers were blocked. Screenshots use fallback fonts.
Results/screenshots are `v280-offline-browser-smoke.json` and
`v280-offline-insights-*.png` under the final evidence root. No live-browser pass
is claimed.

## Offline Migration And Compatibility

Complete staging root:

```text
/home/bayu/.local/share/meridian-release-staging/meridian-v280-offline-3P60kA
```

- 124 pools, 24 populated and 100 empty; 54 original files.
- 548,858 original rows and 548,858 verified unique IDs, zero duplicates/drops.
- Source bytes: 663,423,682; payload bytes: 662,874,824; newline bytes: 548,858.
- Target SQLite bytes: 2,541,764,608, schema 3 in `staged/observations-v2`.
- 441 bounded migration steps, zero timeouts, all SQLite/ID/fingerprint checks pass.
- Originals rehashed/restatted unchanged through 2026-09-16T10:53:15.917Z.
- `assessment/final-report.json` SHA256: `ccfc7456bc3201bf583550f11cb8909601714a52c1f48e87186ae6f4bd51bd44`.

The snapshot was taken while services ran, with per-file identity checks; it is
not a quiesced collector snapshot. Final hash/inventory comparison after stopping
the collector is mandatory before selection. Reader/refresh corrections made
after staging retain schema 3 and all payload/index identities; migrations need
not be replayed merely for those corrections, but final target hashes must still
match the report.

Preserve all existing/new live V2 pools. Stage each absent pool separately or use
an atomic whole-directory cutover only if the live V2 root is still absent under
quiescence. Never overwrite an existing V2 pool from a legacy snapshot. No
historical source is deleted. Earlier failed tmpfs/per-row-disk attempts remain
as evidence and must not be confused with the completed staging root.

## Deployment Preflight And Abort

Initial public finalized RPC scan at 09:54Z returned zero legacy and zero V2
owner-held accounts. That old result was deliberately not reused for cutover.

After the operator selected **Terapkan sekarang**, fresh preflight at
`2026-09-16T11:17:29.136Z` found:

- Local open positions: 1.
- Pending accounting: 0; recorded trades: 763.
- Legacy owner accounts: 0 at finalized slot 447509184.
- V2 owner accounts: 1 at finalized slot 447509184, matching the local open position.
- Active close intents: 0.
- Result: **not ready; cutover aborted before any stop/start, copy or live V2 selection**.

No position was force-closed to enable deployment. No services, wallet operations,
configuration values or Charon processes were changed by the aborted cutover.
Meridian remained PID 1892 and dashboard PID 88755 at the preflight.

The running agent process has not reloaded the new main code. However, its
short-lived productivity workers launch source from the working tree each pass;
they can already encounter the new migration-required guard. Therefore it would
be inaccurate to claim the entire running stack is still a pristine 2.7.0
snapshot. Observed collector `observation_migration_required` is fail-closed
pending the authorized migration, not successful data collection. Do not remove
that gate just to silence errors.

## Remaining Safe Cutover

1. Recheck local open/intents/pending and fresh finalized legacy+V2 owner scans. Verify any exact position/accounting exception; stop on uncertainty. Public calls use no signing or credentials.
2. Only in a safe empty-position window, stop Meridian gracefully using its approved PM2 adapter. Confirm agent and child collector exited, then recheck chain/accounting so an in-flight entry cannot slip through.
3. Compare the complete live legacy inventory and hashes with the frozen snapshot; verify staged target hashes and schema. Preserve/reconcile any new live V2 generation; abort on overlap/change rather than overwrite.
4. Preserve existing dashboard dist in a private rollback directory. Select the verified absent V2 targets atomically on the same filesystem. Keep original JSONL and receipts.
5. Install client/server artifacts from the final verified evidence directory, start Meridian and restart its dashboard only. Do not restart the shared daemon or touch Charon.
6. Verify process identity, health, version/build, correct storage generation, bounded collector progress, pending accounting and descriptor trend. Browser-smoke the deployed client separately; do not call secret/config/log endpoints.
7. Record all commands/times/evidence and update this record to deployed only after verification succeeds.

If preflight finds an open position, retain protection and wait for another window.
Do not use blanket pause, stop management, force-close, change entry policy, or
schedule an unattended cutover without explicit approval. If startup fails after
selection, prefer preserving the compatible data generation and stopping new entry
over reverting ledger/state. Do not restore an old database over new observations.

Fresh read-only preflight at `2026-09-16T22:36:59.357Z` again blocked cutover:
two local open positions matched two finalized V2 accounts at slots
447637657-447637658. Pending accounting and active close intents were zero, and the
ledger contained 771 records. No process or storage change was attempted.

## Limitations

- No live cutover/post-deploy monitoring complete as of this record.
- Historical age-sizing, risk calibration and optional daily-cap source streams are not newly verified; their synthetic replacements are labeled as such.
- Old completed ledger entries without owner/lifecycle evidence intentionally fail closed on replay; no automatic historical repair was performed.
- Model inputs/fee units remain separate blockers. This release does not produce numeric trailing advice or prove higher profit.
- Tests, builds and migration evidence are not a guarantee against all provider/network failures or filesystem power loss.
