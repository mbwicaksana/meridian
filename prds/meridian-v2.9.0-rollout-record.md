# Meridian v2.9.0 Rollout And Acceptance Record

## Release State

- Updated: 2026-09-16 UTC
- Authorization: approved implementation and release metadata/docs, NOT deployment
- Metadata: six shipped manifests, root/workspace lock entries and current-version contract identify 2.9.0; Node >=22.13.0 remains required
- Implementation: AC01-AC13 certified by isolated tests and independent review
- Final certification: **PASS, isolated implementation only**; final evidence root `/tmp/opencode/meridian-v280-release-8sHfFo`
- Deployment: **NOT performed**; no restart, artifact installation, live migration selection, signing or live provider probe
- Historical 2.8.0 migration/cutover: pending fresh position/accounting and storage preflight under separate authorization

Package version is not proof of the running version. The earlier 2.8.0 record
reports an aborted cutover after an active position was found and a completed
offline migration rehearsal, not a selected live migration. Neither state was
reinspected here. Do not infer a currently empty wallet or unchanged staged data
from historical evidence. Charon and strategy/risk settings remain out of scope.

## Implemented Contract

- Every GMGN attempt, including retries and direct/CLI/deployment-age reads, uses persistent weighted admission for the installation/provider/credential generation. Initial balance is empty; refill is 4 units/second, capacity 5, with one active network request and additional configured minimum spacing.
- Shared reset-aware cooldown uses validated provider evidence or a labeled local fallback. One ordinary request probes recovery. Retry, restart, cancellation, body lifetime and auth behavior remain fail-closed; no hidden redirect dispatch is allowed.
- Compatible in-flight reads and full scans share work without sharing incompatible identities, freshness requirements, configuration or candidate envelopes. Subscriber budgets and coverage are bounded; missing risk data is not a passing empty result.
- Entry revalidation deliberately uses `full_discovery_fallback`. No target-only optimizer or elimination of unrelated holders/traders reads is claimed. Expired exact-opportunity evaluation permits one full fresh `getTopCandidates({limit:10})` scan, retaining the configured 20/40/60 enrichment envelope and all final shortlist checks, before entry/wallet ownership.
- The original parent fallback set and relative ordering survive refresh. No universal 60-second rank/competitor observation-age gate is introduced. Refresh exhaustion, invalidation, missing/wrong mint, deadlines and cooldown defer rather than authorize entry or loop.
- Reporting is one honest deferred cycle summary with validated WIB retry time/source and incomplete coverage. It does not assert protection health, future cron timing, zero 429s or profit improvement.

### Observation Versus Completion

`requested_at` and `received_at` retain actual discovery observation times.
`raw_completed_at` records raw discovery completion and fixes its existing
60-second cache expiry. `completed_at` records the first successful FULL
evaluation of that raw/config/provider/envelope generation, after all screening,
PVP, OKX and indicator stages and final availability/revision checks. It is
immutable across cache deliveries, subscriber joins and later enrichment; LLM
completion cannot renew it. A new scan creates a new generation.

Only the exact-opportunity 60-second revalidation trigger uses full completion
age. This does not assert simultaneous observations or risk observations all
younger than 60 seconds. In-process provenance and synchronous final generation
checks prevent caller timestamps or cloned results from fabricating authority.
Separate response-receipt token-age, pool/mint, wallet, exposure/cap, duplicate and
pre-sign gates remain mandatory. Existing five-minute token-info, 30-second OKX
and raw discovery TTLs are not extended; force-fresh retains request-time/cache
bypass requirements without bypassing admission/cooldown.

## Verification Entrypoints

Run application tests only through the source-only isolated runner:

```sh
node scripts/run-isolated-tests.cjs
node scripts/run-isolated-tests.cjs npm run test:v290
node scripts/run-isolated-tests.cjs npm run test:v290:parity
node scripts/run-isolated-tests.cjs npm run test:v280
```

The default still invokes `scripts/verify-v280.cjs`, retaining the existing name
and `release` evidence entry. It now adds `release-v290` alongside v2.8, full root,
state-atomic, mocked PM2 control, dashboard tests, typecheck, build and benchmark.
`scripts/run-isolated-tests.cjs` and its bootstrap need no changes: the bootstrap
already creates sandbox-only configuration from `*.example.json` and provides
synthetic baseline API-key placeholders in a cleared environment.

`test:v290` explicitly runs all ten durable node-test files with
`--experimental-vm-modules`: admission, admission-epoch, admission-process, transport,
transport-review, transport-security, transport-coverage, workflow-discovery,
workflow-entry and config. It then invokes `test:v290:parity` as a standalone
script, not under `node --test`, and runs the current-version contract.

The eleventh durable test, `test-v290-candidate-parity.js`, validates the pinned
baseline and fixture hashes itself. No baseline recapture or environment inherited
from another test is required. `test-v290-workflow-release.js` was inspected: it
is an aggregate workflow/root/v2.8/dashboard/build harness, not an additional test
suite. It is intentionally not nested inside `test:v290`, where it would duplicate
release verification. Its existing entry remains untouched. Temporary review
reproducers are not durable test inputs and were removed before certification.

## Evidence Ledger

All paths below are synthetic isolated test evidence, not runtime/archive logs.
Previous reports are attributed, not represented as new independent reruns.

| Checkpoint | Evidence | Result and boundary |
|---|---|---|
| Transport final review | `/tmp/opencode/v290-transport-final-review.md`; `meridian-v280-release-bvM3RF/transport-final-tests.txt` | Reviewer reports no findings; 86 node-test entries pass, including 23 security cases and upstream script with 25 internal cases; exit 0, no source drift |
| Transport independent edge checks | `meridian-v280-release-quyLvU/independent-final-checks.json` | Reviewer reports 16 additional checks pass; external checks are not durable suite entries |
| Security repair history | `/tmp/opencode/v290-transport-security-fixes.md` | Red/green evidence for redirect denial, auth/body-failure persistence and pre-truncation credential screening; not final full-release approval |
| Workflow correction | `/tmp/opencode/v290-workflow-fixes-final.md`; `meridian-v280-release-Tguaaq/workflow-final.txt` | Implementer reports 42 workflow entries pass after body-drain regression, exit 0/no drift; later independent findings and repairs are recorded below |
| Previous integration | `meridian-v280-release-4RXNam` | Implementer reports workflow, full root, v2.8, dashboard tests/typecheck/build pass before metadata checkpoint; exit 0/no drift confirmed; not final v2.9 aggregate evidence |
| Previous parity | `meridian-v280-release-NUtp64/v290-candidate-workload.json` | 24/24 snapshots plus external-IP case reported pass, exit 0/no drift confirmed |
| New wired v2.9 test | `meridian-v280-release-NKlNvK` | **128/129 pass; exit 1**, no drift. Only config test fails: omitted delay is 350, expected 2500. Parity/version chain correctly does not run after failure. Parent owns correction; do not waive AC11 |
| New standalone parity script | `meridian-v280-release-Gcf80l/v290-candidate-workload.json` | **24/24 snapshots pass**, external-IP mock produces one 429 and explicit deferred coverage; exit 0, no drift |
| New v2.8 entry at version 2.9 | `meridian-v280-release-pc0ran` | **167/167 pass**, 50/50 eight-worker stress rounds, 400 joined workers/mutations retained, current-version contract passes; exit 0, no drift |
| Metadata wiring/syntax audit | `meridian-v280-release-wJSSfP/v290-release-metadata-check.json` | Exact durable-file inventory matches the two v2.9 scripts, VM flag and standalone parity verified, default includes both release suites, runner/contract syntax valid; exit 0, no drift |
| Final independent review and repairs | `/tmp/opencode/v290-final-independent-review.md`, `v290-secret-final-review.md` | Missing risk evidence, diagnostic credential exposure, HTTPS origin policy and epoch-suite wiring were repaired; final focused rereviews report no remaining finding |
| Final integrated release | `/tmp/opencode/meridian-v280-release-8sHfFo` | All nine commands pass, exit 0 and `source_drift: []`: v2.8 167/167 plus 50/50 stress; v2.9 147/147 plus 24/24 parity; full root, state-atomic, PM2 mocks, dashboard, typecheck, build and benchmark |

Relative evidence roots above are under `/tmp/opencode/`. Each sandbox retains
`source-hashes.json` and `sandbox-result.json`. The new targeted npm commands
printed TAP to the invoking terminal; no separate TAP file was requested for
those checks. Parity retains its complete structured workload artifact. A passing
subset does not erase the wired v2.9 config failure or certify the final tree.

## AC01-AC13

These are certified implementation checkpoints, not deployment acceptance.

| ID | Checkpoint | Durable evidence and limit |
|---|---|---|
| AC01 | Targeted PASS | Admission/transport tests charge every 1/5-weight dispatch and retry, FIFO/spacing and no refund; legal local budget is not proof of upstream IP capacity |
| AC02 | Targeted PASS | Admission-process tests cover shared budget, restart, owner death/birth identity, clock shifts, corruption and SQLite contention; no exhaustive power-loss/fuzz certification |
| AC03 | Targeted PASS | Admission reset parser and transport/review/security tests cover first/final 429, body/header conflicts, missing/malformed signals and persistence contention |
| AC04 | Targeted PASS | Shared gate, workflow and deployment-age tests block all represented caller paths; process/probe retry tests preserve exclusive weighted recovery and bounded transfer; no live cooldown experiment |
| AC05 | Targeted PASS | Transport and discovery tests distinguish params/provider/config/envelope and subscriber freshness; one cancellation cannot cancel surviving compatible work |
| AC06 | Targeted PASS | Force-fresh tests enforce actual minimum request time, cache bypass and shared gate; immutable raw/full completion remains separate from observations |
| AC07 | PASS, synthetic parity | Standalone parity reproduces 24 pinned baseline snapshots at 20/40/60 with all/mixed survivors and cold/warm phases; IDs, counts, ordering, scores, exclusions and limits unchanged |
| AC08 | PASS, permitted fallback only | Workflow-entry tests exercise full-discovery exact refresh, final membership, wrong/absent mint, original fallbacks, exhaustion and invalidation; target-only equivalence/savings NOT implemented or claimed |
| AC09 | Targeted PASS | Transport-coverage and discovery tests preserve bounded pending cohorts during queue/deadline/cancellation, ignored abort and supersession; never claim a completed reduced scan |
| AC10 | PASS, synthetic scope | Extracted orchestration/deploy wrapper and real SL preflight demonstrate independent protective admission and guard/lease cleanup; missing/null/nonfinite/empty GMGN risk evidence fails closed. Not live SL/trailing health or an executed transaction |
| AC11 | PASS | Omitted delay is 2500 ms, explicit numeric values remain unchanged, malformed values fail before dispatch, and weighted admission remains mandatory |
| AC12 | PASS, synthetic scope | Formatter/cycle tests validate one WIB/source summary; transport, audit, `update_config` and CLI tests reject raw, nested and cyclic credential exposure. No Telegram network delivery exercised |
| AC13 | PASS, isolated | Final integrated run passes v2.8, v2.9, full root, state-atomic, PM2 mocks, dashboard, typecheck, build and benchmark with no source drift |

## Synthetic Throughput

Source: the fresh `Gcf80l` parity artifact above. Baseline commit
`040d8a43a2d9f18d4d4a5ade65b408a60aef032d`, pinned source blobs and fixture hash
are documented in `test/v290-candidate-parity.md`. Complete old/current GMGN and
screening sources run in VM modules with synthetic providers, the real persistent
admission gate, empty starting balance and advancing fake time. Rank cap remains
100, holders/traders limits 100, and two pools per surviving mint remain evaluated.

All timing columns are **milliseconds of synthetic time**, not measured production
latency. R = actual GMGN dispatches, U = weighted units, hits = token-info cache
hits/duplicate requests avoided. Queue and evidence columns are p95/max. Evidence
age is completion minus original response receipt, including cached observations.

| Delay | Cohort | Phase | R / U | Scan ms | Queue p95/max | Evidence p95/max | Hits |
|---:|---|---|---:|---:|---:|---:|---:|
| 0 | 20 all | cold | 61 / 221 | 55290 | 1251/1251 | 54289/55039 | 0 |
| 0 | 20 all | warm | 41 / 201 | 50290 | 1251/1251 | 104329/105079 | 20 |
| 0 | 40 all | cold | 121 / 441 | 110330 | 1251/1251 | 108579/110079 | 0 |
| 0 | 40 all | warm | 81 / 401 | 100330 | 1251/1251 | 208659/210159 | 40 |
| 0 | 60 all | cold | 181 / 661 | 165370 | 1251/1251 | 162869/165119 | 0 |
| 0 | 60 all | warm | 121 / 601 | 150370 | 1251/1251 | 312989/315239 | 60 |
| 0 | 20 mixed | cold | 48 / 168 | 42030 | 1251/1251 | 41279/41779 | 0 |
| 0 | 20 mixed | warm | 31 / 151 | 37780 | 1251/1251 | 78809/79309 | 17 |
| 0 | 40 mixed | cold | 95 / 335 | 83810 | 1251/1251 | 82559/83559 | 0 |
| 0 | 40 mixed | warm | 61 / 301 | 75310 | 1251/1251 | 157619/158619 | 34 |
| 0 | 60 mixed | cold | 142 / 502 | 125590 | 1251/1251 | 123589/125339 | 0 |
| 0 | 60 mixed | warm | 91 / 451 | 112840 | 1251/1251 | 236179/237929 | 51 |
| 2500 | 20 all | cold | 61 / 221 | 150251 | 2500/2500 | 142500/150000 | 0 |
| 2500 | 20 all | warm | 41 / 201 | 102500 | 2500/2500 | 242500/250000 | 20 |
| 2500 | 40 all | cold | 121 / 441 | 300251 | 2500/2500 | 285000/300000 | 0 |
| 2500 | 40 all | warm | 121 / 441 | 302500 | 2500/2500 | 285000/300000 | 0 |
| 2500 | 60 all | cold | 181 / 661 | 450251 | 2500/2500 | 427500/450000 | 0 |
| 2500 | 60 all | warm | 181 / 661 | 452500 | 2500/2500 | 427500/450000 | 0 |
| 2500 | 20 mixed | cold | 48 / 168 | 117751 | 2500/2500 | 112500/117500 | 0 |
| 2500 | 20 mixed | warm | 31 / 151 | 77500 | 2500/2500 | 187500/192500 | 17 |
| 2500 | 40 mixed | cold | 95 / 335 | 235251 | 2500/2500 | 225000/235000 | 0 |
| 2500 | 40 mixed | warm | 61 / 301 | 152500 | 2500/2500 | 375000/385000 | 34 |
| 2500 | 60 mixed | cold | 142 / 502 | 352751 | 2500/2500 | 335000/352500 | 0 |
| 2500 | 60 mixed | warm | 142 / 502 | 355000 | 2500/2500 | 335000/352500 | 0 |

Zero spacing is an explicit synthetic legacy setting, not a new default. Warm
invalidates raw discovery cache but preserves token-info cache and is NOT a
force-fresh measurement. At 2500 ms, full 40/60 scans outlast info reuse windows;
warm scans legitimately repeat all cold requests. Evidence can age beyond TTL
by completion despite being valid at cache lookup. No TTL extension, holder/trader
cache or concurrent full-scan-sharing throughput gain is claimed by this matrix.

Provider response duration is zero. Successful scans have zero mock 429s against
a capacity-5/refill-5 provider. A separate legal synthetic IP peer spends that
provider bucket immediately before a heavy Meridian request: one real mock 429
causes deferred cohort reporting and blocks a later direct read despite valid
local admission. This is why zero production 429s cannot be promised. Cold
full-survivor counts remain 61/121/181 requests and 221/441/661 units; full refresh
still pays that workload when needed. Neither timing nor callback admission proves
production speed, executed trades, profitability or rollout readiness.

## Completed Certification And Rollout Boundary

1. Certification completed with default 2500 ms, private limiter-state exclusion, temporary repro cleanup, final independent rereviews and the integrated isolated run above.
2. Two intermediate benchmark runs exceeded the 5-second synthetic cold target (one at 7.216 seconds); the final serial run passed at 4.701 seconds. Two intermediate v2.8 runs exposed missing VM fixture dependencies for new executor helpers; the fixture was corrected and final v2.8 passed 167/167 plus 50/50 stress. These failures are retained, not promoted as passing evidence.
3. Only after separate deployment approval, obtain fresh authorized version/process, position/accounting and storage preflight. Historical 2.8.0 offline migration and old position observations are not sufficient; preserve existing/new storage generations and abort on conflicts.
4. Any future rollout/rollback must preserve shared GMGN cooldown and compatible accounting/storage. Do not roll back to a client that forgets an active ban, lower candidate counts, disable filters, rotate keys/IPs or touch Charon. Never stop protection or force-close a position merely to create a deployment window.

Implementation certification is complete. Deployment remains **NOT performed**;
no live process, migration target, provider or wallet operation was changed.

## Fresh Deployment Preflight

Read-only preflight at `2026-09-16T22:36:59.357Z` found two local open
positions and the same two V2 DLMM accounts at finalized slots 447637657-447637658.
Pending accounting and active close intents were both zero; the performance ledger
contained 771 records. The preflight result was `ready: false`.

The controlled restart and 2.8 storage cutover were therefore aborted before any
process stop/start, migration selection, file copy, signing or wallet operation.
No position was force-closed. Retry only after a new read-only preflight proves an
empty and accounting-safe window, followed by the required quiesced storage checks.
