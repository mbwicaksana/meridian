# Meridian v2.5.0 Post-Close Range And LP Productivity PRD

## Status

- Owner: Meridian
- Target version: 2.5.0
- Current package version at drafting: 2.4.0
- Created: 2026-09-12
- Status: proposed specification; implementation and rollout not yet performed
- Release type: backward-compatible additive minor release
- Scope: original-range evidence, sustained pool activity, hold-versus-close
  research, historical calibration, dashboard, and trailing research integration
- Production trading policy and config migration: none
- Accounting and immutable trade-history migration: none
- Persistence: additive research sidecars and versioned derived model artifacts

Parent contracts:

- `prds/meridian-v2.3.6-post-close-trailing-shadow-prd.md`
- `prds/meridian-v2.3.7-post-close-lp-estimator-integrity-prd.md`
- `prds/meridian-v2.4.0-dashboard-evidence-and-access-prd.md`

This request authorizes writing the PRD only. Live parameter changes and service
restarts require separate operator approval. Implementation approval, when given,
does not authorize changes to live trading policy.

## Versioning Decision

The target is **v2.5.0**, not v2.4.1. This release adds range-productivity
analysis, activity ingestion, research reports, and dashboard read interfaces.
Existing endpoints and accounting contracts remain compatible, making this a
SemVer MINOR release rather than a patch or major release.

Changed feature/time semantics require a new estimator identity,
`post-close-lp-productivity-v3`, and a new dataset schema. Old validation must not
be relabeled as validation of the new model. Sidecar schemas are versioned
independently of application SemVer.

At implementation release, synchronize all six package/lockfile version surfaces,
lockfile workspace versions, the runtime version test, changelog, and rollout
record. Writing this PRD must not bump the running package version.

## Problem

The operator needs to know whether a position's original deployed range would
remain productive after close, not simply whether its token price subsequently
rose. The required questions are:

1. What lower and upper range actually deployed after final parameter adjustment?
2. Did the same pool remain in range, move OOR above/below, or return to range?
3. Did meaningful trading continue, or was there one burst followed by inactivity?
4. Did activity involve bins funded by this position?
5. Would retaining the LP position plausibly outperform closing into SOL after
   inventory changes, fees, costs, and uncertainty?
6. Does the evidence support testing different trailing triggers or tier drops?

The current code has relevant foundations and specific gaps:

| Location | Existing behaviour or limitation |
|---|---|
| `trade-history.js`, `buildTradeHistoryRecord` | Persists deployment bins and bin step, but not a complete original price-range/per-bin ownership snapshot |
| `tools/dlmm.js`, deployment projection | Persists final bins; returned `price_range` is not a complete normalized historical price contract |
| `state.js`, `trackPosition` | Re-tracking can replace range metadata; latest tracked range is not necessarily original deployment evidence |
| `post-close-shadow-price.js`, `fetchOhlcv` | Collects same-pool five-minute OHLCV; does not ingest historical pool fees or swap flow |
| `post-close-lp-pipeline.js`, `buildShadowLpTarget` | Uses trigger geometry with a later execution-price anchor; passes candle close prices at candle-start timestamps |
| `post-close-lp-features.js` | Sample-based in-range fraction is not exact elapsed-time occupancy or proof of fee participation |
| `post-close-lp-backtest.js` | Uses a global basis calibration in historical folds; this must become chronological |
| `post-close-shadow-analysis.js`, `replayTrailingPolicy` | Ratchets the stop floor, unlike the current live floor recomputation |
| Dashboard model-trust panel | Older MAE-only validation can override the stricter final backtest verdict |

Comparing medians between two different cohorts is not proof of feature parity or
accuracy. Parity requires matching fixtures; accuracy requires held-out outcomes.

## DLMM Economic Contract

All calculations and labels must obey these rules:

1. Fees arise from executed swaps, not candle colour or price movement itself.
   Many swaps can execute at a fixed price inside the same bin.
2. Flat price with substantial verified volume is not inactivity. Large movement
   through thin liquidity is not proof of substantial fee income.
3. The position participates through its shares in the bins used by swaps.
   Pool-wide TVL share is not a substitute for per-bin ownership.
4. Pool fees are not position fees. Trades involving the same token elsewhere
   do not generate fees for this Meteora pool.
5. Use actual base/variable fees, protocol allocation, collection mode, fee-token
   units, and supported program version. Do not assume a universal fee percentage.
6. With verified X=base and Y=WSOL, downward traversal generally converts SOL to
   base inventory, and upward traversal converts available base back to SOL.
   Reverse orientation must be handled explicitly, not inferred from pair names.
7. OOR below and OOR above are different inventory exposures. Activity wholly
   outside funded bins does not produce new swap fees for the position.
8. Bid-Ask liquidity is nonuniform. Strategy name, amount, and bin endpoints do
   not prove actual per-bin shares after deployment or subsequent changes.
9. A closed position earns no subsequent fees. Continued LP earnings are always
   counterfactual, even when observed market inputs are exact.

Conceptual attribution for an actually open position:

```text
position fee for a swap
  = sum over participating bins of
      (fee allocated to MM LP liquidity in that bin
       * position liquidity shares / total MM liquidity shares in that bin)
```

This describes the economics, not program integer arithmetic. Implementations
must respect supported fee modes, liquidity-source splits, and rounding. Never
subtract protocol fees twice when an upstream field already excludes them.

## Goals And Non-Goals

Goals:

- Fix original-range provenance and clock alignment before deriving productivity.
- Separate observed range behaviour, actual pool activity, and position estimates.
- Compare continued LP exposure with a consistently valued close-to-SOL baseline.
- Validate against closed-trade history without forcing results toward its average.
- Surface uncertainty, missingness, and reasons in the dashboard.
- Support trailing experiments without changing live trading decisions.

Non-goals:

- Changing live trigger/drop values, tier boundaries, floor behaviour, stop-loss,
  sizing, entry filters, claim policy, or transaction authority.
- Automatically holding, closing, reopening, rebalancing, or tuning configuration.
- Raising the selected five-minute feature cadence or enabling LP estimates at
  1m, 5m, 4h, or 24h. Observed price collection keeps all existing horizons.
- Claiming five-minute OHLCV can reproduce second-level exit execution.
- Building a full market/portfolio simulator or predicting other LPs' reactions.
- Claiming exact hypothetical position fees from OHLCV or pool fee totals.
- Adding mandatory paid providers, new credentials, or a general-purpose indexer.
- Rewriting immutable trade records, realized PnL, lessons, or daily-cap accounting.
- Fixing unrelated lifecycle/authentication issues or redesigning the application.

## Scope And Dependency Gates

All six workstreams are implementation scope. Data-dependent gates control
whether an output is usable, not whether its unavailable-state handling is optional.

| ID | Workstream | Required deliverable |
|---|---|---|
| W1 | Range/time integrity | Versioned evidence, normalized prices, correct candle cutoffs |
| W2 | Range behaviour | In-range/OOR classification, observed re-entry and coverage |
| W3 | Activity/fees | Pool volume/fee history, persistence metrics, bounded event adapter |
| W4 | LP productivity | Historical calibration, hold-versus-SOL comparison and abstention |
| W5 | Dashboard | Synchronized range/activity panels and honest economic evidence |
| W6 | Trailing research | Baseline parity, explicit tier candidates and censored comparisons |

W1-W3 must pass before their features enter W4. W6 cannot rank hypothetical
profit from unsupported W4 outputs. W5 must still work when no model passes.

## W1: Original Range And Timing

### Identity And Capture

Range evidence is identified by pool, position, deployment attempt, and lifecycle
generation. Post-close research is identified by position plus `close_attempt_id`.
Never attach another attempt's job, anchor, or settlement using position alone.

Capture final actual endpoints after clamping, separate from requested ranges.
Record finalization evidence before labeling a range as confirmed. Required fields
are values with provenance or explicit missingness, not invented defaults:

| Group | Fields |
|---|---|
| Identity | Pool, position, base/quote and X/Y mints, deployment attempt, generation |
| Range | Final lower/upper bin, active bin at capture, bin step, original and last-active range IDs |
| Pricing | Decimals, raw-price convention, normalized SOL/base endpoints and reference price |
| Allocation | Strategy, per-bin position shares, pool share supply/balances when available |
| Provenance | Source, capture time, slot/commitment if available, transaction references, fingerprint |
| Fee state | Fee-token identities, collection mode, versioned fee parameters when available |

Deployment and pre-close states need separate timestamps. Reuse evidence already
read by transaction paths; do not add awaited upstream research requests before
deploy submission or close execution. Background recovery must not relabel a
later account read as a historical snapshot. Evidence persistence failures must
remain visible without blocking trading.

### Provenance And Range Changes

Use `verified_original`, `verified_last_active`, `reconstructed_original`,
`unavailable`, or `conflict`. Reconstruction must identify its sources and method.
Conflicting identities or endpoints must not be silently resolved by source order.

Check resizing, rebalances, and re-tracking. Never modify immutable trade records
to fill historical gaps. Show original and last-active ranges separately when they
differ. Original range answers the operator's deployment question; hypothetical
continuation uses proven last-active state, not an allocation that a real rebalance
already removed.

### Units And Orientation

For bin `b`, bin step `s`, and decimals `dX`, `dY`:

```text
raw Y/X price   = (1 + s / 10000)^b
human Y/X price = raw Y/X price * 10^(dX - dY)
SOL/base price  = human Y/X price, if X=base and Y=WSOL
SOL/base price  = 1 / human Y/X price, if X=WSOL and Y=base
```

Use supported SDK conversion/rounding for authoritative bin values. Normalize
endpoint order after inversion; reciprocal OHLC conversion swaps high and low.
Do not invert volume. Missing decimals/orientation blocks price-band classification.

Primary range bounds stay fixed in SOL/base. USD equivalents carry the SOL price
and valuation time; do not present fixed USD bounds as the invariant LP range.

### Observation Windows

1. Preserve trigger, verified close, first post-close sample, candle start/end,
   provider market timestamp, and receipt timestamp separately.
2. A five-minute candle covers `[start, end)`; its close is usable at `end`, not
   `start`. Confirm source timestamp semantics before normalization.
3. At horizon T use only candles completed by T. Never retain future OHLC data
   by merely clipping or moving its timestamp.
4. Candles straddling close or horizon boundaries are partial evidence; exclude
   their full volume/fees from exact-window totals and disclose uncovered time.
5. Keep delayed spot samples with their actual time/lag. They cannot silently
   become exact-horizon samples or replace a clipped continuous path.
6. Training tick downsampling and inference candles must use identical complete
   interval endpoints and cutoffs, not merely the same number of buckets.
7. Identical duplicates collapse; conflicting duplicates fail quality checks.
   Detect gaps, provider truncation, and invalid OHLC ordering.
8. Missing intervals are unknown, not zero activity or price. Do not interpolate
   across gaps to claim continuous range membership or earned fees.
9. Correct the current candle-close timestamp defect; re-derived artifacts need
   the new model/schema identity rather than reuse of old backtest results.

## W2: Range Behaviour

Distinguish `observed_bin` from `price_band_proxy` evidence. Observed-bin range
membership is inclusive: `lower_bin <= active_bin <= upper_bin`. Above/below
labels follow normalized price orientation. Price proxies compare normalized
endpoints, but do not establish swap participation or exact active-bin state.

Output `IN_RANGE`, `OOR_ABOVE`, `OOR_BELOW`, or `UNKNOWN`. Keep boundary/price
quantization ambiguity explicit; do not round uncertain evidence into certainty.
Being inside endpoints does not prove nonzero shares in the active bin.

Each horizon reports:

- Original and last-active range provenance, bounds, and identity.
- Terminal observed state/time; price distance to bounds and labeled exact or
  estimated bin distance.
- Candle classifications: wholly inside, wholly above, wholly below, overlapping
  one boundary, or spanning both boundaries, using full high/low rather than close.
- In/above/below sample counts and fractions, with denominators.
- Expected/complete interval counts, gaps, boundary exclusions, covered duration,
  and coverage ratios.
- Consecutive observed OOR runs and first observed re-entry brackets. Gaps break
  continuity; re-entry counts are observed transitions, not exact intrabar counts.
- Time-in-range bounds or an explicitly labeled approximation. Do not call the
  fraction of candle closes inside the range exact time occupancy.

A boundary-overlapping candle does not identify whether high preceded low or the
number of round trips. The chart's original reference band never follows price.

## W3: Activity And Fee Evidence

### Source Verification

| Source | Purpose | Limitation |
|---|---|---|
| Same-pool `/ohlcv` | Five-minute price path and reported volume | No buy/sell counts or per-bin fees |
| Same-pool `/volume/history` | Bucketed volume, fees, protocol fees | Units and gross/net semantics require verification |
| Pool account/SDK | Mints, decimals, bin and fee configuration | Current state is not historical state |
| Supported swap events | Direction, amounts, bin traversal, fee components | Version-dependent; start/end bins are not per-bin fills |

Document and fixture-test units, bucket semantics, missing/zero behaviour, fee
definitions, and pagination before enabling monetary activity calculations. The
public schema naming `volume`, `fees`, and `protocol_fees` does not establish
currency or whether protocol subtraction is appropriate.

Persist source contract version, raw values, verified units, and conversions.
Unknown-unit values may appear only as explicitly labeled raw evidence, not USD,
SOL, position fees, or inputs to a monetary hold decision.

### Bounded Swap-Event Adapter

Implement read-only, version-aware event ingestion through available RPC or
already configured supported infrastructure, without requiring new credentials.
Use `Swap` or `Swap2Evt` only after checking deployed program/decoder support.
Newer documentation alone does not prove the installed SDK supports that event.

The adapter must:

1. Report capability as `available`, `partial`, `unsupported`, or `unavailable`,
   with a reason and covered time/slot interval.
2. Persist cursors and deduplicate by signature plus instruction/event identity.
   Multiple swaps in one transaction must remain distinct. Compatible duplicate
   event formats must not double-count one swap.
3. Exclude failed/reverted transactions. Confirmed evidence is provisional until
   finalized; handle changes without silently treating it as immutable history.
4. Read buy/sell direction from swap direction plus mint orientation, never
   candle colour. Amounts use their actual token decimals and fee side.
5. Treat start/end bins as traversal evidence, not proof of exact per-bin volume
   or fees. Whole-pool fees cannot be assigned to every crossed bin.
6. Share collection by pool/window across jobs and avoid duplicated RPC work.

Operational bounds: maximum one in-flight request per pool and two across the
research collector, 10-second request timeout, initial request plus at most two
retries, maximum ten event pages per pool/pass, and a five-minute scheduled pass.
Provider-requested backoff may defer to the next pass. Reaching a page budget
saves the cursor and reports partial coverage, not success with a truncated result.
Record page size and all bounds in the collector manifest. HTTP history requests
remain bounded to at most 25 hours, split into provider-supported chunks.

### Sustained Activity Metrics

Use the same aligned five-minute windows as range analysis. Keep price and
transaction evidence separate:

| Metric | Definition |
|---|---|
| `active_interval_fraction` | Complete positive-volume intervals / complete volume intervals |
| `fee_active_interval_fraction` | Complete positive-fee intervals / complete fee intervals |
| `longest_zero_activity_run` | Consecutive complete zero-activity intervals; gaps interrupt the run |
| `volume_rate`, `fee_rate` | Verified amount per covered minute, with explicit unit |
| `activity_retention` | Last half-window rate / first half-window rate; null for zero/missing denominator |
| `largest_interval_volume_share` | Largest interval volume / complete-window volume |
| `net_log_move` | Absolute endpoint log-price change within a continuous segment |
| `path_log_variation` | Sum of absolute adjacent log-price changes within that segment |
| `oscillation_excess` | `max(0, path_log_variation - net_log_move)` on the same segment |
| `observed_reversals` | Direction changes above a manifest-declared bin-step-relative noise threshold |
| `buy_sell_flow` | Verified event-derived counts/amounts, unavailable without event coverage |
| `range_overlap_activity` | Proven bin-overlap evidence or explicitly labeled interval proxy |

Fix classification thresholds in the research manifest before viewing holdout
outcomes. Report sensitivity and coverage, not an uncalibrated activity score.
Unequal half-window coverage must not masquerade as declining volume. Normalize
by covered time and disclose excluded boundary intervals.

Do not count a gap's price jump as continuous variation. Candle-based variation
does not measure every intrabar reversal. A flat-price, high-volume interval is
active; a green/red alternating path with negligible volume is not necessarily
productive. Bidirectional flow may be useful, but is not a prerequisite for fees.

Keep volume from boundary-overlapping candles in an ambiguous-overlap bucket.
Even wholly inside price intervals remain pool/range proxies until liquidity
share and fill attribution are known.

Activity labels may include `in_range_with_sustained_activity`,
`in_range_low_activity`, `outside_above`, `outside_below`,
`intermittent_or_gapped`, and `activity_unverified`. They describe evidence, not
whether holding is profitable.

## Cohorts And Persistence

### Close Coverage

Preserve existing trailing-shadow eligibility and identities. Add an independent
productivity sidecar covering newly confirmed closes across trailing, low-yield,
OOR, stagnation, stop-loss, manual, and unknown/external outcomes. Keep outcomes
separate in reports rather than relabeling all observations as trailing evidence.

Record close reason, policy revision, range generation, confirmation source, and
settlement status. Confirmed closure can begin market observation while accounting
is pending; economic comparisons require authoritative settlement. An uncertain
external-close time receives a bracket/unknown anchor, not a guessed timestamp.

Jobs transition through `awaiting_close`, `collecting`, `complete`, `partial`,
`cancelled_not_closed`, or `blocked_identity`. Immutable identity is checked on
every transition. A failed close is not a successful post-close observation; an
ambiguous close waits for reconciliation. Replaying confirmation is idempotent.

Report all-outcome and trailing-only cohorts, collection start date, excluded jobs,
and maturation rules. Pre-instrumentation history is a separate historical cohort,
not missing prospective coverage. Mature price coverage, usable LP estimates, and
independent strategy samples each need their own denominator.

### Sidecar Layout

Add, without changing immutable accounting schemas:

```text
post-close-productivity/
  range-evidence/<deployment-or-generation-id>.json
  jobs/<position>-<close-attempt-id>.json
  observations/<pool>/<date>.jsonl
  summaries/<job-id>.json
  models/<model-version>/training.json
  models/<model-version>/backtest.json
  estimates/<job-id>.json
  reports/<manifest-id>.json
  collector-status.json
```

Artifacts contain schema/policy version, source fingerprints, generated time,
cutoff, and quality flags. Raw observations are separate from rebuildable summaries.
Reuse existing compatible shadow observations by identity/source contract; do not
refetch or copy identical pool candles per job.

Use atomic writes, restrictive permissions, path-safe identifiers, ownership-safe
locks, and idempotent event keys. Tolerate only an incomplete final JSONL line as a
torn append; malformed complete lines surface a quality failure. One bad job must
not invalidate unrelated jobs. Rebuilds produce deterministic financial/quality
outputs; generation timestamps need not be identical.

The research collector must not hold transaction execution locks during network
work, perform transaction-capable actions, or propagate failure into close
remediation. Additive hooks enqueue/reuse evidence and report losses; they never
change whether, when, or with what parameters a trade is submitted. Schedule heavy
backfill/training outside the trading event loop in a bounded worker/CLI process.

## W4: LP Productivity And Hold Assessment

### Evidence Separation

Keep these three classes explicit in every output:

1. `observed_market`: pool prices, volumes, pool fees, and verified swap events.
2. `estimated_position`: historical-analog continuation or a validated per-bin
   scenario, never authoritative post-close earnings.
3. `actual_settlement`: known closed-trade outcome, never overwritten by research.

Never invent separate fee/inventory estimates by splitting a total-PnL prediction
when the historical component labels are unavailable.

### Attribution Capability

Position fee attribution needs time-appropriate bin shares, pool share supply,
eligible fee increments/fills, fee modes, and claim history. Aggregate pool volume,
fee totals, or start/end swap bins alone do not meet this requirement.

Required model method is `historical_analog`, with comparable real closed trades,
clipped paths, and explicit uncertainty. Unsupported inputs yield `not_estimable`.
Per-bin share evidence and attribution-capability reporting are required, but a
mechanically reconstructed `per_bin_scenario` engine is a separately gated future
extension, not a required implementation of this PRD. This release must not pretend
an event adapter alone reconstructs exact hypothetical position fees.

Every model states that keeping liquidity in the pool could change depth, routes,
and subsequent fills. Observed-flow assumptions do not prove the same future market
would have occurred if the position had remained open.

### Consistent Comparison

Both alternatives are valued at horizon T in the same currency:

```text
hold_value(T)
  = value of hypothetical LP inventory at T
  + value of unclaimed fees not already included in inventory
  + value of claims retained during the continuation window
  - modeled exit/swap/network costs

close_value(T)
  = actual retained SOL proceeds * SOL price at T
  + value at T of explicitly retained non-SOL proceeds

delta_hold_vs_close(T) = hold_value(T) - close_value(T)
```

Treat rent, rewards, claims, execution costs, and the starting capital consistently
on both sides. Preserve token-unit balances and conversion timestamps. Never count
claims twice or subtract costs already reflected in net proceeds. SOL-price changes
must not benefit only the hypothetical LP alternative.

Authoritative LP settlement PnL alone does not prove actual net close-to-SOL proceeds
after auto-swap. Recover only identifiable proceeds and costs. Otherwise return
`close_baseline_unavailable`; a separately labeled gross-settlement comparison may
still be shown but cannot support a net hold-versus-SOL verdict.

Potential redeploy profit is a separate scenario, not a guessed deduction. Show
capital and slot occupancy duration even when opportunity cost cannot be monetized.

### Historical Calibration

Define the training target before fitting any model. For anchor A and horizon H,
the target endpoint is T = A + H. The starting value `C_A` is the proven position
inventory plus unclaimed fees at A, excluding fees already claimed before A.
Use one declared currency and time-consistent prices throughout each label:

```text
continuation_amount(A,T)
  = endpoint_value(T)
  + valued external withdrawals/claims during (A,T]
  - valued external additions during (A,T]
  - C_A

continuation_rate = continuation_amount(A,T) / C_A
```

Use the same cash-flow valuation convention on training labels and predictions;
store amounts, token identities, and valuation times. A claim moves value from
the position to the wallet; it is not both a fee expense and extra profit.
If interim flows or range changes cannot be reconciled, exclude the example.

`endpoint_value(T)` must be an authoritative endpoint inventory/fee valuation or
an identified settlement whose economic close time is T. Settlement publication
time is not necessarily close time. Do not use an eventual settlement occurring
after T as ground truth for T. Where endpoints cannot be aligned, report an
excluded or explicitly censored label, not an exact-horizon outcome. For
settlement-backed pseudo-close examples, define A = verified close time - H and
require time-aligned starting evidence; do not silently shorten H to the nearest
available sample. Any accepted observation tolerance is fixed in the manifest
before testing and reported with actual observation lag.

The default target is gross marked-to-market continuation with fee value included
once. Net execution is a separate, identified cost layer unless the label already
includes those costs. Never mix gross and net endpoint labels in one model.
The denominator for reported rate MAE is `C_A`; do not interchange it with initial
deployment capital. USD/SOL error denominators and currency conversions must be
explicit in the report.

A total-only historical-analog model predicts this aggregate continuation amount.
Map it to `hold_value(T)` through `C_A` and the declared cash-flow/cost convention;
do not fabricate inventory or fee components. Missing component evidence limits
the decomposition, even when the aggregate prediction is usable.

1. Use pseudo-close anchors during historical open-position lifetimes that lead
   to authoritative settlements. These are historical validation examples, not
   observed post-close LP earnings.
2. Match range generation, orientation, grid/cutoff, inventory mix, position age,
   allocation evidence, and available activity/fee inputs across training and
   inference. Never fabricate missing historical activity as zero.
3. Use all eligible outcomes, not only winners/trailing closes; report exclusions
   by close class, peak tier, mint, pool, and policy era.
4. Donors must close before the target anchor. Fit scaling, basis calibration,
   intervals, and support thresholds only on earlier data. A future/global basis
   calibration must not enter a historical fold.
5. Group overlapping windows by position and account for repeated mints/pools.
   Multiple horizons of one position are not independent trades.
6. Freeze an untouched chronological holdout before feature/threshold selection.
   Report equal-trade and equal-mint results and range-state strata.
7. Report MAE, signed bias, empirical interval coverage, sample support, and
   missingness in USD, SOL when supported, and clearly identified rate units.
8. Compare with zero continuation and, where data permit, fixed-inventory
   baselines. Report fee-component errors only for authoritative component labels.
9. Minimum technical gates remain at least 30 held-out estimated examples per
   horizon, lower rate MAE than zero continuation, and empirical 80% interval
   coverage in [0.70, 0.90]. Passing does not prove strategy profitability.
10. Enabled LP horizons remain 15m/30m/1h. Require at least two complete observations
    and 80% of expected complete intervals, without bridging gaps. Disclose omitted
    partial boundary duration separately from internal coverage.
11. Out-of-support targets abstain using a support rule fixed before holdout.
    Twenty distant neighbours are not adequate evidence merely because ESS passes.
12. Withhold 95% intervals below ESS 40. If K remains 20, state clearly that a 95%
    interval is unavailable by construction rather than implying more data alone
    will enable it under unchanged settings.
13. Fingerprint model, dataset, calibration, source contract, and analysis manifest.
    Reject mixed generations and mark old estimates as superseded, not validated.

Retrospective estimation conditions on a path already observed. It must not be
labeled a forecast that was available at the original close. A live predictor
would require a separate causal feature and validation contract.

### Assessment Output

Return separate `range`, `activity`, `estimated_economics`, and `quality` sections.
The economic verdict is one of:

- `insufficient_data`: identity, state, units, baseline, model validity, or coverage
  cannot support the requested comparison.
- `inconclusive`: usable evidence exists but the net delta interval spans zero or
  declared cost/inventory-risk sensitivities reverse the apparent advantage.
- `supports_hold`: the validated net delta interval lies above zero, required
  evidence is available, and declared sensitivities do not reverse it.
- `supports_close`: the corresponding validated interval lies below zero under
  those assumptions.

The last two are conditional retrospective evidence, not trading instructions.
Pool activity alone cannot produce either verdict. Return reasons and intervals,
not a fabricated profitability score. Authority is
`analysis_only_no_config_mutation` on all research assessments.

The default economic-verdict interval is the central 80% interval, matching the
validated coverage level. Persist `verdict_interval_level: 0.80` in the frozen
manifest and display it beside the verdict; it is not a confidence guarantee.
Changing this level requires corresponding held-out interval-coverage evidence.
If a manifest requires 95% but ESS or validation cannot support it, abstain rather
than silently fall back to 80%.

Apply this level to the final net delta, not only to a continuation rate. Propagate
known baseline/cost uncertainty without assuming unproven independence; otherwise
show bounded cost/baseline sensitivity scenarios. A directional verdict requires
that all declared plausible scenarios keep the full interval on the same side of
zero. An unavailable or unbounded required baseline/cost uncertainty produces
`insufficient_data`; a sign-changing sensitivity produces `inconclusive`.

## W5: Dashboard And API

### Additive Read Surface

Add these read-only endpoints using existing redaction, query validation, and
path-jail protections:

- `GET /api/post-close-productivity`: paginated jobs with pool/position, close
  class, range state, evidence quality, and assessment filters.
- `GET /api/post-close-productivity/coverage`: collection start date, cohort
  denominators, maturation, provider capability, missingness, and model status.
- `GET /api/post-close-productivity/:id`: bounded detail, chart series, source
  provenance, assessment, and horizon selection from the shared horizon contract.

Existing trade/shadow detail responses gain an additive productivity link. Resolve
the exact close attempt; if legacy joins are ambiguous, return candidate identities
and a conflict status instead of selecting the first match.

List limit is at most 200 with total/offset. Chart windows are at most 25 hours and
raw event details are paginated. Do not embed unbounded logs/events in list or detail
responses. Static coverage routing must not collide with the job-ID route.

Dashboard requests read prepared evidence. They do not trigger upstream collection,
train models, or invoke transaction-capable modules. Financial calculations live
in research/read-model modules, not browser formatting code.

### Operator View

Extend existing post-close and trade-detail navigation rather than add a separate
unrelated dashboard. Provide:

1. A fixed original-range band and separately styled last-active band when needed,
   with deploy/trigger/verified-close markers and normalized quote-per-base units.
2. Synchronized price candles, range-state strip, and volume/fee panels on the
   same time axis. Gaps must appear as missing data, not interpolated movement.
3. In-range/OOR-above/OOR-below status, distance to bounds, re-entry bracket, OOR
   observations, and confidence/coverage of each metric.
4. Activity persistence, quiet periods, retention and burst concentration; buy/sell
   flow only when event evidence exists. A flat but actively traded bin remains
   visibly active.
5. Separate actual settled PnL, observed pool fees, estimated position continuation,
   and net hold-versus-SOL delta. Do not present pool fee as missed personal income.
6. Final backtest verdict, sample/support information, uncertainty interval, cost
   assumptions, baseline quality, and reasons for withholding the assessment.
7. Cohort and peak-tier filters plus a direct link between the exact trade and job.

The final backtest verdict takes precedence over older MAE-only validation. A
missing value is unavailable, never zero through numeric coercion. Research-only
profit must not become a trusted headline merely because it carries a small badge.
Expose machine reasons as inspectable evidence and explain them in plain language.

Operator help should clearly explain: "range awal", "di atas range", "di bawah
range", "aktivitas pool", "perkiraan bagian posisi", and "belum cukup bukti".
Do not change the application's overall language/design system as an unrelated task.

Verify desktop and narrow mobile layouts, chart text alternatives, table keyboard
access, dialog focus, visible units, and row identity. Source-string assertions are
not a substitute for actual browser checks. Keep existing polling/SSE behaviour
unless a bounded adjustment is necessary for these new read views.

## W6: Trailing Research

### Faithful Baseline

Record the live-policy baseline explicitly in each research manifest:

```text
drop(peak) = configured base drop, if peak < 5
drop(peak) = 2.0 pp, if 5 <= peak < 10
drop(peak) = 2.5 pp, if peak >= 10
floor = confirmed peak - drop(peak)
```

The current live code recomputes this floor. It does not apply
`max(previous_floor, new_floor)`. Existing replay paths using that ratchet must be
corrected or explicitly renamed as alternative-policy scenarios. Do not change
live floor behaviour to make a replay test pass.

Baseline fixtures must preserve structural/valuation eligibility, signed trailing
authority, distinct observation confirmation, freshness, and close intent. Preserve
known competing exits; if their evidence is absent, report incomplete replay rather
than silently disable them. Signal time, submitted transaction time, and actual
settlement are separate quantities.

### Candidate Contract

Represent candidates explicitly:

```text
{ trigger_pct, sub5_drop_pp, mid_drop_pp, high_drop_pp, floor_mode }
```

These are research parameters, not new live config keys. Candidate sequence:

1. Vary trigger while drops/floor mode remain fixed.
2. Freeze the candidate trigger, then vary the sub-5% drop.
3. Study 5-10% and >=10% tiers separately after independent tier coverage permits.
4. Treat a monotonic ratchet as a separately named experiment, never an unnoticed
   change to the baseline.

Freeze the candidate manifest, selection objective, sensitivity cases, and final
holdout before comparison. No repeated search on the same holdout until a winning
configuration appears. At least 30 valid independent observations in a higher tier
are required before proposing a change to that tier, without waiving other gates.

Report signal timing, known/censored outcomes, range productivity, inventory risk,
modeled delta where supported, and capital held longer. For counterfactual exits
before historical close, signal PnL is not an executed settlement. After historical
close, five-minute prices cannot prove a two-tick/15-second exit; preserve that
censoring. A fixed +30m estimate is not an alternative trailing-policy settlement.

W6 delivers descriptive comparisons and validated sensitivity evidence, not a
mandatory optimizer or a claim that one parameter set is optimal. A report may
properly conclude that no candidate is supported.

### Distinct Decision Gates

Do not conflate these gates:

- Price collection: original 24h observed-price maturity/coverage rules continue
  to apply. Disabled 24h LP estimation does not make price evidence impossible.
- LP validity: actual usable estimates, chronological backtest, attribution/baseline
  quality, source units, calibration, and support per enabled horizon.
- Trailing evidence: baseline parity, independent cohort/tier sample size, known
  versus modeled/censored outcomes, holdout stability, and operator review.

Every coverage numerator must be a deduplicated subset of its denominator. A
non-null 1h price observation does not count as a valid 1h LP estimate. Ratios must
remain within [0, 1], including mixed immature/mature cohorts.

The strongest verdict is `EVIDENCE_READY_FOR_OPERATOR_REVIEW`, never automated
configuration approval. No analysis path writes live config or issues trades.

## Implementation Boundaries

The following map defines authorized integration areas for later implementation,
not permission to rewrite entire files. New helpers may be placed beside the named
modules when they share one responsibility. A new functional workstream requires
an explicit PRD amendment, not silent scope expansion.

| Area | Existing integration points | Bounded work |
|---|---|---|
| Range capture | `tools/dlmm.js`, `state.js` reads, deployment exposure evidence | Add research hooks reusing final range/state; no transaction logic changes |
| Close lifecycle | `tools/dlmm.js`, `index.js`, pending-close recovery hooks | Enqueue identified confirmed-close research; preserve original trailing jobs |
| Collector | `post-close-shadow-price.js`, `post-close-shadow-coordinator.js`, new productivity collector/store | Reuse compatible observations, add pool fees/events, bounded restartable collection |
| Range/activity calculation | New productivity analysis module(s) | Pure typed normalization, occupancy, activity, quality and assessment functions |
| LP models | `post-close-lp-features.js`, `post-close-lp-pipeline.js`, `post-close-lp-estimator.js`, `post-close-lp-backtest.js` | Fix time/anchor/calibration defects and add versioned productivity features with abstention |
| Trailing research | `post-close-shadow-analysis.js`, trailing simulation/report scripts | Baseline parity, explicit candidates, evidence joins and censored reports |
| Research CLI | `scripts/`, `package.json` | Isolated build/report entry points and verification scripts |
| Dashboard server | `app.ts`, shadow/read models, new productivity read model | Bounded additive endpoints and exact-attempt joins; no lifecycle changes |
| Dashboard client | `pages.tsx`, `components.tsx`, `api.ts`, `styles.css` | Range/activity panels, quality states, verdict corrections and direct navigation |
| Storage hygiene | `.gitignore`, research store utilities | Ignore runtime sidecars, atomic writes, safe locks and filenames |
| Verification | Root `test/`, dashboard server tests, temporary browser checks | Synthetic fixtures, import guards, regressions and rendered UX checks |
| Release | Six package/lock surfaces, version test, docs/changelog, rollout record | v2.5.0 metadata and measured acceptance evidence |

Do not change `getDynamicTrailingDrop`, live trailing floor calculation, risk
thresholds, entry sizing, signature/retry authority, claim rules, or accounting
records as part of W6. Tests may exercise those functions in isolated fixtures.

### CLI Contract

Provide explicit build/report commands, proposed as:

```text
npm run post-close-productivity:build -- --output-root <isolated-dir>
npm run report:post-close-productivity -- --manifest <manifest.json>
npm run report:trailing-productivity -- --manifest <manifest.json>
```

Default research execution must not overwrite production artifacts. Writing a
production sidecar requires an explicit write/publish option and validated target
path. A manifest specifies input snapshot IDs, cutoff, source-contract versions,
cohort, horizons, classification thresholds, model/calibration fingerprints,
candidate policies, holdout split, and cost sensitivities.

Imports of analysis/report modules must not load env files, wallet signing code,
the trading daemon, or Telegram clients. Read-only adapters receive sanitized
connection dependencies explicitly. Scripts must not echo credential-bearing URLs.

## Test Matrix

| Test | Required cases and assertions |
|---|---|
| T01 Range identity | Final versus requested bounds, re-track/resize, original versus last-active generation, conflicting attempts, missing legacy evidence |
| T02 Price units | X/Y decimals, negative bin IDs, reversed orientation/high-low inversion, exact endpoints, missing decimals, overflow/invalid numbers |
| T03 Clock boundaries | Nonaligned close, partial boundary candles, end-after-horizon exclusion, delayed spot, same-grid train/inference fixtures |
| T04 Range states | In/above/below, wholly inside versus wick crossing, both boundaries, re-entry bracket, gaps breaking OOR duration |
| T05 Source semantics | Verified versus unknown units, gross/net fee contract, missing versus explicit zero, no double protocol subtraction |
| T06 Economic behaviour | Flat-price high-volume active bin, large low-volume move, busy pool wholly outside range, price oscillation without substantial flow |
| T07 Swap evidence | Version capability, buy/sell inversion, two swaps in one transaction, duplicate event formats, failed/reverted transactions, partial pagination |
| T08 Activity math | Known rate/retention examples, zero denominator, unequal window coverage, single burst versus persistent activity, gap-safe variation |
| T09 Attribution | No pool-to-position fee substitution, zero-share bin, missing share supply, boundary-overlap ambiguity, explicit unsupported per-bin reconstruction |
| T10 Cohorts/store | All-close versus trailing cohorts, cancelled/ambiguous attempts, late settlement, external-close uncertainty, lock ownership and crash/rebuild idempotency |
| T11 Hold baseline | SOL repricing on both sides, retained base token, gross/net proceeds, claims/rent/cost consistency, unavailable auto-swap proceeds, net-delta sensitivity |
| T12 Calibration | Horizon-matched endpoint labels, no eventual-settlement substitution, explicit rate denominator, future donor/calibration exclusion, grouped holdout, support abstention |
| T13 Model gates | Sample/MAE/coverage failures, 95% ESS withholding, no silent verdict-interval fallback, incompatible fingerprints, research-only verdicts |
| T14 Replay parity | Peak 4.9 to 5 and 9.9 to 10 tier transitions, signed floor, duplicate/stale ticks, competing exit, baseline versus named ratchet |
| T15 Gate coverage | Immature jobs excluded consistently, repeated horizons not independent, price observation not LP estimate, ratios never above one |
| T16 API safety | Empty/corrupt sidecar, path traversal, pagination limits, exact-attempt joins, no request-triggered upstream work, stable old endpoints |
| T17 Browser UX | Desktop/mobile charts with fixed bands, gaps and units, direct trade link, keyboard focus, accessible summaries, final verdict overriding MAE-only status |
| T18 Isolation | Collector failure/backoff cannot block close/deploy; research imports cannot reach signing/config mutation; full regression checks |

Tests use synthetic or explicitly sanitized fixtures and isolated temporary paths.
Do not run existing tests blindly if they import env loaders, copy real credential
config, or mutate live state. Verify their isolation first; add a safe harness if
needed. Preserve required test commands in the rollout record and disclose any
command that could not safely run. Never report unexecuted checks as passing.

## Acceptance Criteria

| AC | Acceptance condition | Evidence |
|---|---|---|
| AC01 | Range evidence distinguishes final original, last-active, reconstructed, missing and conflicting sources | T01, inspected sidecar fixture |
| AC02 | Normalized prices and above/below labels handle decimals and both orientations correctly | T02 |
| AC03 | No candle end or delayed sample leaks beyond a requested cutoff; training/inference share interval semantics | T03 |
| AC04 | Original range remains fixed; status, wick overlap, re-entry and OOR runs preserve uncertainty | T04, browser capture |
| AC05 | Missing intervals never become zero activity; every metric exposes covered and expected denominators | T03-T05, T08 |
| AC06 | Pool volume/fees have verified unit and gross/net contracts or explicitly disabled monetary use | T05, source-contract record |
| AC07 | Active flat-price trading and large low-volume moves are distinguished; oscillation alone does not establish fee productivity | T06, T08 |
| AC08 | Buy/sell uses bounded version-aware event evidence with deduplication and explicit capability/missingness | T07, collector manifest |
| AC09 | Pool/range activity is never presented as the position's earned fee without supported attribution | T09 |
| AC10 | New confirmed-close outcomes are tracked independently without rewriting original trailing-shadow jobs | T10 |
| AC11 | Net hold-versus-SOL comparison uses same-time valuation and consistent fees/claims/costs; missing baseline abstains | T11 |
| AC12 | Historical calibration has horizon-matched labels, explicit denominators, no future evidence, matching production features and held-out errors | T12-T13 |
| AC13 | LP estimation remains 15m/30m/1h; insufficient support/coverage and incompatible generations withhold estimates | T13 |
| AC14 | Assessment uses the manifest's validated net-delta interval and sensitivities, with reasons and descriptive activity separate from the verdict | T06, T09, T11-T13 |
| AC15 | Research replay matches live baseline semantics and alternative tier/floor policies are explicit; live rules remain unchanged | T14, scoped diff review |
| AC16 | Candidate reports preserve signal/settlement distinctions, censoring, independent tier requirements and untouched holdout | T12, T14-T15 |
| AC17 | Price, LP, and policy gates remain distinct; no gate grants trading/config authority | T15, T18 |
| AC18 | Additive endpoints are bounded and exact-attempt aware; old endpoints/accounting schemas remain compatible | T16 |
| AC19 | Dashboard shows fixed range, activity/fees, baseline/uncertainty and final model verdict without fabricated zeros or profits | T17 |
| AC20 | Sidecar failures/restarts are isolated, observable, idempotent and do not delay transactions | T10, T18 |
| AC21 | Required tests, typechecks, builds, whitespace checks and browser checks are recorded with actual outcomes | Test logs and rollout record |
| AC22 | v2.5.0 release surfaces and new model/schema identities are consistent; source evidence remains preserved | Version tests and rollout manifest |

All acceptance criteria require implemented behaviour and test evidence. A tested,
honest `unavailable` capability is acceptable when the source genuinely cannot
provide the data; omitting the adapter, report, or UI state is not. A model failing
its quality gate is an honest research outcome, not permission to lower the gate.
Do not claim that model correctness proves a profitable trading strategy.

## Rollout And Rollback

1. Freeze the input/code/source-contract manifest and establish the safe test
   environment without reading credentials or touching live ledgers.
2. Implement and verify W1-W3 on fixtures, including unknown-unit and unavailable
   event paths. Validate provider semantics before publishing monetary activity.
3. Implement W4 with isolated versioned artifacts; run chronological backtests and
   record the actual pass/fail and coverage by horizon/cohort.
4. Implement W5 and W6, verify baseline replay parity, and keep unsupported
   counterfactual paths censored. No candidate parameter is applied live.
5. Run focused/root regression tests, dashboard typecheck/tests/build,
   `git diff --check`, and real desktop/mobile browser checks in isolation.
6. Publish new sidecars atomically after validation. Never let old and new model
   processes write the same artifact namespace. Preserve older source artifacts;
   label old derived estimates superseded rather than silently overwriting them.
7. Before any service restart, identify its owner and exact process, inspect
   non-secret position/in-flight status, and request operator approval. Confirm
   that only the intended service is restarted and that one trading daemon remains.
8. Verify source freshness, cursor recovery, job identity, units, API bounds, and
   graceful unavailable states on the deployed system without issuing a trade.
9. Write `prds/meridian-v2.5.0-rollout-record.md` with AC-to-test mapping, known data
   gaps, source capabilities, cohort coverage, model results, and process evidence.
10. On rollback, disable only the new collector/presentation and restore the prior
    supported application/model selection. Retain raw research evidence; never
    roll back real trade/accounting ledgers or re-label old predictions as current.

Production trailing adjustments remain a separate operator decision or PRD after
the research evidence is reviewed. This release must not choose live parameters.

## Open Source Questions

The following require measured answers during implementation, not invented values:

- What currency and fee-inclusion semantics do deployed historical-volume responses
  use, and what proves that contract for the pools under study?
- What finalized swap event versions and pagination depth can the available
  read infrastructure provide within the stated resource budget?
- Which legacy positions have provable original range, last-active state, claim
  amounts, and net auto-swap proceeds, rather than only aggregate settlement PnL?
- How many independent examples remain per horizon/range state/tier after those
  quality exclusions, and does the richer model actually beat its baselines?

Failure to resolve a source question must produce a named capability/quality block.
It must not authorize new credentials, speculative monetary conversions, or a
claim of 100% usable historical coverage.

## Source References

Official documentation consulted for the design; implementation must still verify
the installed SDK and deployed program versions:

- DLMM mechanics: https://docs.meteora.ag/core-products/dlmm/what-is-dlmm
- Bin prices, liquidity shares, fees: https://docs.meteora.ag/core-products/dlmm/formulas
- Fee collection modes: https://docs.meteora.ag/core-products/dlmm/collect-fee-mode
- OHLCV API: https://docs.meteora.ag/api-reference/dlmm/pools/ohlcv
- Volume/fee history: https://docs.meteora.ag/api-reference/dlmm/pools/historical-volume
- Program events: https://docs.meteora.ag/developer-guides/dlmm/program/events

## Penjelasan Singkat

Update ini menjawab apakah transaksi masih lewat di range tempat modal dipasang,
bukan hanya apakah harga naik setelah close. Grafik menunjukkan range awal yang
tetap, kondisi di dalam/di atas/di bawah range, serta volume dan fee pool yang
berjalan pada waktu yang sama.

Harga yang datar tetap bisa menghasilkan fee jika swap ramai di bin yang relevan.
Sebaliknya, candle yang bergerak besar belum tentu menghasilkan fee besar, dan
keramaian di luar range tidak otomatis menjadi pendapatan posisi kita.

Perkiraan hold dibandingkan dengan hasil close yang disimpan sebagai SOL pada
waktu penilaian yang sama. Bila range, aktivitas, biaya, atau data pembanding belum
cukup, sistem harus mengatakan "belum cukup bukti", bukan mengarang keuntungan.

Data ini membantu menguji trigger dan drop per tier secara bertahap. Update tidak
mengubah setting trailing atau mengambil keputusan transaksi secara otomatis.
