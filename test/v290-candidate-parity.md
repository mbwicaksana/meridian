# AC07 Synthetic Candidate Parity

Run only in the source-only, network-disabled sandbox:

```sh
node scripts/run-isolated-tests.cjs node --experimental-vm-modules test/test-v290-candidate-parity.js
```

Allow 600 seconds of runner wall time. The real admission component still polls
and performs SQLite persistence; only its clock/wait and provider responses are
synthetic. No live provider calls, config imports, environment reads, or recorded
wallet/market fixtures are needed. No production test bypass is installed.

## Baseline

The checked-in expected digests were captured from these Git source objects:

- Commit: `040d8a43a2d9f18d4d4a5ade65b408a60aef032d`
- `tools/gmgn.js`: `e5bad7732e888897abd1aa9953f87ae4e780ba47`
- `tools/screening.js`: `e8c84efa404ed4c953ce621563d793d3d99b9285`

Reproduce the baseline without mounting `.git` or importing application config:

```sh
git show 040d8a4:tools/gmgn.js 040d8a4:tools/screening.js | node scripts/run-isolated-tests.cjs node --experimental-vm-modules test/test-v290-candidate-parity.js --capture-baseline
```

The sandbox verifies both full Git blob hashes before evaluating source. Capture
writes only `/results/v290-candidate-baseline.json` and the full workload report;
it never overwrites checked-in expectations. The fixture source hash is pinned,
so synthetic inputs cannot silently change with current implementation output.

## Matrix

- Exactly 20, 40, or 60 distinct rank candidates, with both full-survivor and mixed
  rejection variants; each runs cold and immediately warm at 0 and 2500 ms
  configured spacing (24 scans). Zero spacing is an explicit synthetic legacy
  setting, not a change to the installed/default delay. Admission remains active.
- `limit` and `enrichLimit` both equal the labeled cohort size in old and new
  executions. Provider rank cap stays 100, holder/trader limits stay 100, and two
  Meteora pools are evaluated per surviving mint. A third high-score pool tests
  that the existing two-pool envelope is not expanded.
- VM modules execute the complete old/current GMGN and screening source. Only
  imports are substituted with allowlisted synthetic dependencies. Read-only
  observation hooks at completed stage boundaries preserve algorithm behavior.
- Stages 1-8 retain ordered mint/pool identities, counts, available GMGN/selection
  scores, complete exclusion reasons and final candidate fields. Opportunity
  scores are also compared. Mixed data exercises rank market-cap/age/bundler/
  volume, token-info/top10/fees, sniper-holder, pool availability/mapping, chart,
  blacklist/deployer, TVL/bin-step, occupied mint, cooldown, wash, ATH and final
  indicator rejection. Synthetic shadow-sniper signals must not become live
  rejections. Existing dormant rules are not newly enabled.
- Warm invalidates raw discovery cache but preserves the real token-info cache.
  It is not a `forceFresh` claim. No holder/trader cache or enlarged TTL is added.
  At 2500 ms the full 40/60-cohort info caches naturally expire before reuse;
  those warm scans correctly issue the full cold request count again.
- The current transport factory uses the actual persistent admission gate,
  initially empty at elapsed time zero, capacity 5 and refill 4 units/second.
  Every dispatch is checked against an independent budget audit. A 5-unit/s,
  capacity-5 mock provider produces zero 429s in successful scans.
- A separate synthetic IP peer legally spends five provider units immediately
  before a heavy Meridian request. The resulting 429 must defer with the entire
  pending cohort and stop another direct read despite legal local admission.

## Evidence And Limits

`/results/v290-candidate-workload.json` contains full snapshots and digests,
source/fixture hashes, endpoint parameters and dispatch/receipt events, logical
and physical counters, weighted units, queue p95/max, scan time, cache hits and
per-observation evidence ages. The launcher prints the host evidence directory
and separately records source drift. Re-run if relevant sources drifted.

Evidence age is scan completion minus original response receipt, including cached
token-info timestamps. It can exceed cache TTL by completion even when valid at
cache lookup. This is disclosed, not treated as fresh deployment authority.
Provider response duration is zero. Timings are deterministic synthetic workload
measurements, not production latency or profit predictions. There are no claims
that zero 429s is guaranteed or that full scans/deployment refreshes were removed.
Duplicate work avoided is measured info-cache hits; concurrent scan sharing is
not measured here. Other agents own cancellation, restart, workflow, protection,
deployment-age, transport regression and release acceptance tests.
