---
description: Full screening cycle — find best pool and deploy if wallet has funds
---
Run a full screening cycle. Use the Bash tool for all commands sequentially (never background, never parallel).

**Step 1 — Read config context:**
```
cat user-config.json
```
Do not calculate deploy authority solely as `deployAmountSol + gasReserve`.
The protected deploy path requires a valid wallet identity, finite fresh balance,
complete active-wallet position scan, active-position-tier sizing, reserve, and every
entry guard. A wallet lookup error is unavailable evidence, not a zero balance.

**Step 2 — Wallet balance:**
```
node cli.js balance
```
If the command returns an error, missing identity, or non-finite balance, stop
fail-closed. Otherwise let the protected deploy path make the final funding and
sizing decision.

**Step 2b — Read memory:**
```
node cli.js lessons
node cli.js blacklist list
```
Note any rules that apply to this cycle. Never deploy to blacklisted tokens.

**Step 3 — Fetch candidates:**
```
node cli.js candidates --limit 5
```

**Step 4 — OKX smart money signals:**
```
onchainos signal list --chain solana --wallet-type 1
```

**Step 5 — Deep research on top 2 candidates:**

For each of the top 2 candidates by fee_active_tvl_ratio, run all of the following:

```
node cli.js token-info --query <mint>
node cli.js token-holders --mint <mint>
node cli.js token-narrative --mint <mint>
node cli.js pool-detail --pool <pool_address>
node cli.js active-bin --pool <pool_address>
node cli.js study --pool <pool_address>
node cli.js pool-memory --pool <pool_address>
```
If pool-memory shows previous deploys with poor range efficiency or repeated OOR closes, penalise this candidate heavily.

**Step 6 — Analyse and decide:**

Rank only candidates returned by the current protected screener. Do not hard-code
screening thresholds here; read effective source-specific configuration for bot,
top-10, organic, fee/active-TVL, TVL, market cap, holders, volatility, bin step,
launchpad, and GMGN gates.

Rank candidates using all gathered data:
- Score by: smart money signal > fee_active_tvl_ratio > organic_score > top LPer win rate > low bundlers_pct
- Check study output: if top LPers have <50% win rate on this pool, reduce confidence
- Check active bin: confirm pool is active and price is stable
- Cross-reference mints against OKX smart money signals

Pick the best candidate and deploy:
```
node cli.js deploy --pool <pool_address>
```

Omit explicit amount unless the operator deliberately requests an override. Let
`resolveDeploySizing()` select the divisor from the fresh active-position tier.
Always explain reasoning before executing a deploy.

**Execution rules:** Run all commands sequentially via Bash, wait for each to complete. Never background. Never parallel.
