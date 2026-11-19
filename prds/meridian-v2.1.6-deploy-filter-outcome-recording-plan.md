# Meridian v2.1.6 Deploy Filter and Outcome Recording PRD

## Status

- Owner: Meridian
- Target version: 2.1.6
- Created: 2026-07-29
- Scope: deploy-time screening evidence linked to authoritative closed-trade outcomes

## Problem

Meridian evaluates rich pool and token data before deployment, but successful positions currently retain only a small subset: volatility, fee/TVL, organic score, bin step, range, and amount. Values such as TVL, volume, top-10 concentration, bot-degen, bundlers, token age, fees, market cap, holders, GMGN stage metrics, and the effective thresholds that admitted the candidate are not consistently attached to the deployed position.

The existing `signal-tracker.js` stages a limited signal set but the production deploy path does not consume it. Consequently `state.json` records `signal_snapshot: null`, and authoritative records in `lessons.json` cannot support reliable filter-to-outcome analysis.

The operator needs each successful screened deployment to retain the actual observed filter inputs and effective threshold configuration, then carry the same immutable snapshot into its final authoritative outcome: stop loss, take profit, trailing take profit, low yield, out of range, manual close, or another classified outcome.

## Goals

1. Capture a versioned deploy-time snapshot for every candidate staged by autonomous or deterministic screening.
2. Record observed pool, token, risk, GMGN, OKX, and contextual values without fabricating missing data.
3. Record the effective non-secret screening and GMGN thresholds used at that time.
4. Persist one immutable snapshot with the successful position in `state.json`.
5. Copy that exact snapshot into the authoritative `lessons.json` performance row when the position closes.
6. Copy position identity, snapshot, and canonical outcome into the pool-memory projection.
7. Preserve trigger classification separately from authoritative settled PnL.
8. Keep existing deploy, close, state, lessons, and pool-memory readers backward compatible.
9. Provide regression tests proving the complete staging-to-deploy-to-outcome data flow and secret redaction.

## Non-Goals

1. Reconstruct or rewrite historical deploy snapshots. Legacy rows remain explicitly missing.
2. Automatically tune production thresholds in this release.
3. Add a database or replace `state.json`, `lessons.json`, or `pool-memory.json`.
4. Build a transaction-level crash-recovery event ledger.
5. Change screening admission rules, close rules, position sizing, or on-chain transaction behavior.
6. Infer unavailable candidate values from current APIs after the trade.
7. Solve cross-process deploy serialization or unrelated state concurrency concerns.

## Definitions

- **Observed value**: a value present in the candidate/recon payload used by the screening cycle.
- **Threshold snapshot**: an allowlisted copy of selected `config.screening` and `config.gmgn` settings present at staging time. A configured value is not proof that its gate executed.
- **Filter snapshot**: the complete versioned object containing context, observed values, selected configuration, and the fact that the final candidate survived the covered screening path.
- **Canonical outcome**: a stable outcome code derived from structured close telemetry first and close-reason text second.
- **Authoritative outcome**: a performance row committed from authoritative settlement, not provisional cached PnL.

## Snapshot Schema

Each screened candidate must stage this shape:

```json
{
  "schema_version": 1,
  "captured_at": "2026-07-29T00:00:00.000Z",
  "source": "gmgn",
  "pool": "...",
  "base_mint": "...",
  "candidate_name": "TOKEN-SOL",
  "observed": {
    "tvl": 10000,
    "active_tvl": 8000,
    "pool_volume_window_usd": 5000,
    "pool_fee_window_usd": 100,
    "fee_active_tvl_ratio": 0.8,
    "volatility": 4.2,
    "volatility_timeframe": "30m",
    "bin_step": 100,
    "base_fee_pct": 1,
    "organic_score": 75,
    "quote_organic_score": null,
    "market_cap": 500000,
    "holders": 1000,
    "token_age_hours": 12,
    "jupiter_global_fees_sol": 20,
    "gmgn_total_fee_sol": 18,
    "gmgn_trade_fee_sol": 2,
    "jupiter_top10_holder_pct": 45,
    "jupiter_bot_holder_pct": 10,
    "gmgn_top10_holder_pct": 44,
    "gmgn_bot_degen_pct": 12,
    "gmgn_bot_degen_count": 3,
    "gmgn_bundler_trader_pct": 5,
    "gmgn_rat_trader_pct": 2,
    "gmgn_fresh_wallet_pct": 8,
    "gmgn_dev_team_hold_pct": 1,
    "gmgn_sniper_count": 1,
    "okx_bundle_holding_pct": 4,
    "okx_sniper_holding_pct": 3,
    "okx_risk_level": 1,
    "okx_is_rugpull": false,
    "okx_is_wash_trading": false,
    "launchpad": "pump.fun",
    "price_as_pct_of_ath": 80,
    "gmgn_kol_count": 1,
    "smart_wallets_present": true,
    "gmgn_score": 70,
    "indicator_status": "passed"
  },
  "thresholds": {
    "screening": {},
    "gmgn": {}
  },
  "filter_result": "passed"
}
```

Rules:

1. Missing observations must be `null`; they must not be replaced by threshold values or current API values.
2. Observed percentage fields use `0..100`; GMGN threshold keys retain their configured `0..1` ratio scale under their original names.
3. The snapshot must be JSON-serializable and deep-cloned before persistence.
4. The snapshot must never contain API keys, URLs containing credentials, wallet material, Telegram values, or other secrets.
5. Threshold collection must use an explicit allowlist. It must not serialize the entire runtime config object.
6. `filter_result="passed"` means the candidate survived the covered screening path that staged it. It does not claim every listed config value executed as a hard gate or every optional enrichment was available.
7. Deploys without a staged screening candidate must persist `filter_snapshot: null`; they must not consume or fabricate current screening evidence.

## Required Observed Fields

The snapshot builder must explicitly support these fields when available:

- Pool economics: TVL, active TVL, pool window volume, pool window fees, fee/active-TVL ratio, base fee, volatility and timeframe, bin step.
- Token quality: organic and quote organic score, market cap, holders, token age, provider-specific global/total/trade token fees, launchpad.
- Holder/security: provider-specific top-10, bot-holder, bot-degen percentage/count, bundler trader rate, bundle holdings, rat trader, fresh wallet, developer-team holdings, sniper count/holdings, rugpull/wash flags, and risk level.
- Momentum/context: current price as percent of ATH (`100` at ATH), GMGN score, KOL count, smart-wallet presence, and explicit indicator status when available.
- Identity: source, pool, base mint, candidate name, capture timestamp.

Field aliases from Meteora, Jupiter, OKX, and GMGN must be normalized in one snapshot builder. Source-specific values must not be presented as equivalent when their meanings differ. In particular, Jupiter bot-holder and GMGN bot-degen remain separate, GMGN bundler-trader and OKX bundle-holding remain separate, and provider fee metrics remain separate. Fields discarded before final candidate composition are `null`; this release does not add new upstream API calls or change screening gates merely to populate analytics.

### Alias Contract

- Pool: `tvl`, `active_tvl`, `volume_window`, `fee_window`, `fee_active_tvl_ratio`, `volatility`, `volatility_timeframe`, `bin_step`, `fee_pct`/`base_fee`.
- Quality: `organic_score`, `quote_organic_score` when retained, `mcap`, `holders`, `token_age_hours`, `launchpad`.
- Jupiter recon: `ti.global_fees_sol`, `ti.audit.top_holders_pct`, `ti.audit.bot_holders_pct`.
- GMGN: `gmgn_total_fee_sol`, `gmgn_trade_fee_sol`, `gmgn_token_info_top10_pct` then `gmgn_top10_holder_pct`, `gmgn_bot_degen_pct`, `gmgn_bot_degen_count`, `gmgn_token_info_bundler_pct` then `gmgn_bundler_pct`, `gmgn_token_info_insider_pct` then `gmgn_insider_pct`, `gmgn_fresh_wallet_pct`, `gmgn_dev_team_hold_pct`, `gmgn_sniper_count`, `gmgn_kol_wallets`, and `gmgn_score`.
- OKX: `bundle_pct`, `sniper_pct`, `risk_level`, `is_rugpull`, `is_wash`, and `price_vs_ath_pct` where the latter means price as a percentage of ATH.
- Boolean `false` and numeric zero are valid observations and must not be converted to `null`.

## Required Threshold Fields

### `config.screening`

- source
- excludeHighSupplyConcentration
- minFeeActiveTvlRatio / maxFeeActiveTvlRatio
- minTvl / maxTvl / minVolume
- minOrganic / minQuoteOrganic
- minHolders / minMcap / maxMcap
- minBinStep / maxBinStep
- minVolatility / maxVolatility
- timeframe / category
- minTokenFeesSol
- avoidPvpSymbols / blockPvpSymbols
- maxBundlePct / maxBotHoldersPct / maxTop10Pct
- allowedLaunchpads / blockedLaunchpads
- minTokenAgeHours / maxTokenAgeHours
- athFilterPct / loneCandidateMinDegen

### `config.gmgn`

- interval, filters, platforms
- minMcap / maxMcap / minTvl / minVolume / minHolders
- minTokenAgeHours / maxTokenAgeHours
- minSmartDegenCount / requireKol / minKolCount / minTotalFeeSol
- maxRugRatio / maxTop10HolderRate / maxBundlerRate
- maxRatTraderRate / maxFreshWalletRate / maxDevTeamHoldRate
- maxBotDegenRate / maxSniperCount / maxSniperHoldRate
- athFilterPct
- indicatorFilter / indicatorInterval / indicatorRules

API keys, base URLs, request controls, and preferred/dump wallet names are excluded because they are not admission thresholds needed for trade analysis or may be sensitive.

## Data Flow

### Screening

1. Build the final candidate and post-recon observations before the LLM or deterministic `/deploy` selection.
2. Create the filter snapshot using candidate, token audit, smart-wallet, and effective config data.
3. Stage by exact pool address with capture and expiry timestamps. Retrieval must reject and delete expired evidence, not merely clean stale records during a later insertion.
4. Staging occurs regardless of Darwin being enabled; audit persistence must not depend on the learning feature flag.

### Deploy

1. The deploy implementation peeks the staged snapshot for the exact pool, but consumes it only after on-chain liquidity deployment succeeds.
2. Standard deploy tracking receives the validated snapshot after success.
3. Wide-range phase-one tracking preserves position recoverability without consuming evidence. Final tracking after liquidity succeeds adds the structurally identical snapshot without resetting the original deployment timestamp or treating finalization as a rebalance.
4. Manual/CLI/direct deploys without staged evidence persist `filter_snapshot: null`.
5. Existing `signal_snapshot` remains supported for Darwin compatibility and is derived from the filter snapshot's relevant observed fields.

### State

1. Add `filter_snapshot` to new position records.
2. Deep-clone and validate serializability before state mutation.
3. Re-tracking an already-open position must preserve its original non-null filter snapshot when no new snapshot is supplied.
4. A non-null `filter_snapshot` is write-once for a position identity. Re-tracking cannot replace it. A genuine redeploy uses a new position identity.
5. Legacy state without the field must continue to load.

### Close and Lessons

1. Both relay and native authoritative performance call sites copy `tracked.filter_snapshot` and `tracked.signal_snapshot` into `recordPerformance()`.
2. `recordPerformance()` deep-clones and persists the snapshot in the authoritative performance row.
3. Add `outcome_code`, derived from structured `decision_code`/`close_class` first and normalized `close_reason` second.
4. Preserve raw `close_reason`, `decision_code`, `close_class`, trigger snapshot, trigger PnL, and settled PnL.
5. Existing idempotency by position and `close_attempt_id` remains unchanged.
6. Provisional or accounting-pending closes must not create final performance outcomes.
7. This release does not replace v2.1.5 close reconciliation. A pending close remains outside the closed-trade analytics dataset until the existing reconciliation path commits authoritative performance.

Delayed authoritative settlement reconciliation beyond the existing v2.1.5 path is a known operational dependency, not a v2.1.6 acceptance condition. v2.1.6 must never fabricate an outcome while that dependency remains pending.

### Pool Memory

Each closed deploy projection must include:

- position
- close attempt ID
- filter snapshot
- signal snapshot
- outcome code
- existing close classification and authoritative PnL fields

Pool-memory writing is an idempotent upsert keyed by `(position, close_attempt_id)`. This removes ambiguous same-pool joins while keeping pool memory a best-effort projection rather than the authoritative ledger. `lessons.json` remains authoritative if projection repair fails.

## Canonical Outcome Codes

The normalizer must support:

- `STOP_LOSS`
- `TAKE_PROFIT`
- `TRAILING_TP`
- `LOW_YIELD`
- `OUT_OF_RANGE`
- `PUMPED_ABOVE_RANGE`
- `CONTINUING_DETERIORATION`
- `MANUAL`
- `UNKNOWN`

Outcome code describes why close was initiated, not whether settled PnL was positive or negative and not how the close was discovered. Structured priority is `decision_code`, then `close_class`, then `trigger_snapshot.trigger_exit_action`, then `close_trigger`, then normalized reason text. Recognized aliases collapse as follows:

- `STOP_LOSS`: `STOP_LOSS`, or text containing `stop loss`/`stop_loss`.
- `TAKE_PROFIT`: `TAKE_PROFIT`, or text containing `take profit`.
- `TRAILING_TP`: `TRAILING_TP`, or text containing `trailing tp`, `trailing take profit`, or `trailing stop`.
- `LOW_YIELD`: `LOW_YIELD`, `LOW_YIELD_CHECK`, or text containing `low yield`.
- `OUT_OF_RANGE`: `OUT_OF_RANGE`, `OOR`, or text containing `out of range`/`OOR`.
- `PUMPED_ABOVE_RANGE`: `PUMPED_ABOVE_RANGE`, or text containing `pumped above`/`far above range`.
- `CONTINUING_DETERIORATION`: values beginning `CONTINUING_DETERIORATION`, or text containing `continuing deterioration`.
- `MANUAL`: `MANUAL`, or text containing `manual`/`instruction` when no preceding category matched.
- `UNKNOWN`: no recognized structured or textual category.

Unrecognized structured values do not suppress text fallback. Case matching is insensitive and categories are evaluated in the order above so trailing TP is not collapsed into generic take profit.

## Backward Compatibility

1. New fields are optional and additive.
2. No historical state, lessons, or pool-memory record is rewritten.
3. Legacy records without snapshots remain valid and analytically distinguishable by a missing/null field.
4. Existing deploy tool arguments remain unchanged.
5. Existing signal snapshot consumers remain operational.
6. Existing free-text close reasons remain present.

## Security and Privacy

1. Snapshot threshold and observed keys are allowlisted; candidate/recon objects are never spread into output.
2. Redaction tests must prove GMGN API key, RPC URL, wallet key, LLM keys, HiveMind keys, and Telegram credentials cannot appear.
3. Candidate narrative and arbitrary untrusted text are not persisted. Allowed identity strings are trimmed, stripped of control characters, and bounded to 160 characters.
4. Named smart-wallet lists and preferred/dump KOL names are not persisted; only bounded counts/booleans required for analysis are allowed.

## Analytics Contract

After rollout, one performance row must be sufficient to answer:

- What pool/token observations passed screening at entry?
- What effective thresholds were active?
- Which source produced the candidate?
- Why was the position closed?
- What were trigger and authoritative settled PnL?
- How long was it held and in range?

No join to transient screening logs should be required for new trades.

## Acceptance Criteria

- **AC-01** A pure snapshot builder emits schema version 1 and all required keys with null for unavailable observations.
- **AC-02** Threshold snapshots use explicit allowlists and contain no secret/config transport fields.
- **AC-03** GMGN top-10, bot-degen, bundler, fresh-wallet, developer, rat-trader, sniper, fee, score, KOL, and indicator fields are captured when retained in the final candidate.
- **AC-04** Jupiter bot-holder/top-10 and OKX risk/bundle/wash/rug fields are captured separately when present.
- **AC-05** TVL, active TVL, pool-window volume/fees, fee/active-TVL, volatility, bin step, organic, market cap, holders, age, launchpad, and provider-specific fee metrics are captured when present.
- **AC-06** Final passing candidates are staged regardless of `darwinEnabled`.
- **AC-07** A successful screened deploy stores `filter_snapshot` in `state.json`.
- **AC-08** An unscreened deploy with no unexpired staged evidence stores no fabricated filter snapshot; pool-key staging ownership remains a documented process-local limitation.
- **AC-09** Wide-range final tracking adds the staged snapshot without resetting `deployed_at`, incrementing rebalance count, or replacing an existing non-null snapshot.
- **AC-10** Re-tracking with no new snapshot does not erase an existing snapshot.
- **AC-11** `signal_snapshot` remains populated from the same screening evidence for Darwin consumers.
- **AC-12** Native close performance records contain a structurally equal deep clone of the validated deploy snapshot.
- **AC-13** Relay close performance records contain a structurally equal deep clone of the validated deploy snapshot.
- **AC-14** Performance records include deterministic `outcome_code` while preserving raw close fields.
- **AC-15** TP, SL, trailing TP, low yield, OOR, pumped-above, continuing deterioration, manual, and unknown mappings are tested against the documented precedence.
- **AC-16** Pool-memory rows include position, close attempt ID, snapshot, and outcome code and upsert idempotently by position/attempt.
- **AC-17** Trigger outcome remains separate from settled PnL and settlement authority behavior is unchanged.
- **AC-18** Legacy records without snapshots continue to load and close normally.
- **AC-19** Snapshot objects are deep-cloned so later candidate/config mutation cannot alter persisted evidence.
- **AC-20** Invalid optional snapshots degrade to `null` with a warning and never prevent tracking an on-chain position or committing authoritative performance.
- **AC-21** Existing deployment and close accounting idempotency remains unchanged.
- **AC-22** New behavioral tests are included in the default `npm test` chain.
- **AC-23** Full syntax and unit test suites pass.
- **AC-24** Documentation describes the new closed-trade analytics fields and limitations for legacy trades.

## Verification Plan

1. Unit-test snapshot normalization for Meteora/Jupiter/OKX and GMGN candidates.
2. Unit-test threshold allowlisting and secret absence.
3. Unit-test peek/consume TTL behavior, expired retrieval deletion, and deep-clone isolation.
4. Behaviorally test `trackPosition()` persistence and re-track preservation in an isolated state file.
5. Behaviorally test standard and wide-range tracking semantics and verify both authoritative close branches pass persisted snapshots.
6. Behaviorally test `recordPerformance()` snapshot and outcome persistence using an isolated lessons ledger and matching pending marker.
7. Behaviorally test pool-memory idempotent projection identity and snapshot fields using an injectable isolated pool-memory path.
8. Run targeted tests, `npm test`, syntax checks, and scoped `git diff --check`.
9. Review implementation against every acceptance criterion.
10. Restart the tmux-managed Meridian runtime gracefully as a rollout operation, then verify exactly one LIVE process and healthy poller/cycle logs.

## Rollout and Monitoring

1. Deploy additively; do not backfill legacy trades.
2. Confirm the next successful deployment has non-null `filter_snapshot` with no secrets.
3. Confirm its eventual performance row and pool-memory row preserve the same snapshot and outcome code.
4. Track snapshot coverage by new closed trades; legacy missingness must be excluded from filter-effectiveness denominators.
5. Do not enable automatic config tuning from the expanded snapshot in this release.
6. Restart by sending one graceful interrupt to `meridian:0.0`, wait for the old `node index.js` process to exit, start `npm start` once in the same pane, and verify one process chain plus startup and PnL-poller health events. Roll back by stopping the new runtime and restarting the committed predecessor if startup or polling fails.

## Risks

- Candidate data can be cached; `captured_at` records snapshot time but this release does not add per-field cache age.
- Pool-keyed in-memory staging can be lost on restart or be consumed by another same-pool deploy in the same process. TTL validation limits but does not eliminate this ownership risk; a future screening-cycle ID can close it. A missing snapshot remains null rather than fabricated.
- Manual deploys may not have screening evidence and are explicitly null.
- Different providers expose related but non-identical metrics; normalized fields keep bot-holder and bot-degen separate.
- Historical records remain incomplete and must not be mixed with complete post-rollout records without coverage controls.
