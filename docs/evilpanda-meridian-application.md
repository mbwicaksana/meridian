# Evil Panda Analysis Applied to Meridian

This document maps `/home/ubuntu/evilpanda_tweets_lp_deep_analysis.md` to Meridian's current implementation.

## Applied Now

- GMGN candidates with unknown creation timestamps fail closed when an age gate is configured.
- The configured top-holder sniper-rate limit is now a real Stage 3 veto.
- Closed-position fee fallback preserves the accounting invariant `withdrawal + fees - initial`; trigger fees are counted once.
- Every fast PnL poll writes a structured per-position JSONL record to `logs/snapshots-YYYY-MM-DD.jsonl`.
- PnL tick records include prices, inventory amounts, values, fees, bins, range state, peak/trailing state, confirmation state, and suspicious-input flags.
- Each poll has a `tick_id`; a mechanical close trigger retains that ID for trigger-to-close correlation.

These changes improve safety and evidence quality without changing the live trading thesis.

## Already Present

- GMGN hard filters for market cap, volume, age, holders, top-10, dev team, bot, fresh wallet, bundler, insider, and token fees.
- Meteora TVL, fee/active-TVL, volatility, and bin-step checks, including fresh deploy-time revalidation.
- One-sided SOL enforcement and no duplicate pool/base-token exposure.
- Rapid deterministic PnL monitoring, confirmed peaks/exits, trailing TP, stop loss, OOR handling, close retries, and automatic token-to-SOL swap attempts.

## Strategy Decisions Not Changed Automatically

The live configuration uses single-sided SOL `bid_ask` with 40 bins below. The canonical Evil Panda core uses single-sided SOL `spot` with a much wider downside range. Switching shape or width changes inventory conversion, fee concentration, rent, hold time, and tail loss. It requires an explicit strategy decision and comparative data, so this analysis does not silently change it.

The installed atomic stop-loss pair is `stopLossPct=-30` and
`emergencyPriceDropPct=-30`. Automatic stop loss requires two distinct ordered
source observations and fresh authoritative executor preflight. This path remains
independent of v2.1.15 positive-exit authority. A tighter threshold cannot
guarantee execution during a rug and must be selected from executable evidence.

## Recommended Next Changes

1. Add immutable strategy books, starting with `sol_meme_fee_harvest`, so Spot/Bid-Ask and future Bonus/token-sided trades cannot share limits or performance statistics.
2. Compare Spot against Bid-Ask using the same screened candidates and realized downside coverage before changing the live strategy.
3. Replace fixed bin count with minimum/target/maximum realized downside coverage by bin step.
4. Add token inventory percentage and a confirmed maximum-conversion exit.
5. Split upside and downside OOR policies.
6. Persist fee and volume velocity, then add a confirmed decay/max-hold exit.
7. Add daily/weekly circuit breakers using realized plus marked open PnL.
8. Verify residual token balance and swap settlement after liquidity removal; closing liquidity is not a final SOL exit if the swap fails.
9. Report USD PnL, SOL PnL, and relative PnL versus holding the original SOL simultaneously.
10. Implement or remove misleading dead config: required OKX risk, OKX rug blocking, LPAgent screening, and single-volume-spike rejection.

## Config Interpretation

With `screeningSource="gmgn"`, GMGN thresholds come from `gmgn-config.json`. Similar fields in `user-config.json` do not necessarily control Stage 1/2. Operators should treat these as the effective live screening controls:

- `minTokenAgeHours`
- `maxTokenAgeHours`
- `minVolume`
- `minHolders`
- `minTotalFeeSol`
- `maxTop10HolderRate`
- `maxDevTeamHoldRate`
- `maxBotDegenRate`
- `maxFreshWalletRate`
- `maxBundlerRate`
- `maxRatTraderRate`
- `maxSniperHoldRate`

Thresholds should be changed only after the semantic gates are live and reject-rate/performance data are reviewed.
