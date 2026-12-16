# Deterministic live runtime

Main index now imports deterministic-runtime instead of agent.js. No OpenAI client
is initialized by this runtime. Scheduled screening ranks the existing passing
shortlist and executes through the existing toolExecutionContext, executor and
tool-finish hooks. All generation, opportunity, lock and preflight guards remain.
Canonical sizing is used; no explicit amount is supplied. One attempt per cycle
is the conservative limit: blocked/pending/ambiguous results do not trigger a
fallback order. This intentionally defers the PRD's optional three-attempt fallback.

## Optional pool entry policy

Set these booleans in the server's local `user-config.json` to enable the
rules independently. Omitted switches default to `false`.

```json
{
  "matureTokenRiskGuardEnabled": true,
  "highBaseFeeGuardEnabled": true,
  "feeActiveTvlPriorityEnabled": true,
  "minFeeActiveTvlRatio": 0.4,
  "maxFeeActiveTvlRatio": 8
}
```

With either guard on, the ratio is **30-minute Meteora pool volume / active
TVL × 100**. Do not substitute token volume or total TVL. Use unrounded inputs.

* **R** rejects tokens at least 168 hours old when the ratio is **≥50%**.
* **B** rejects pools with base fee **≥5%** when the ratio is **<50%**.

The GMGN shortlist uses rank token age. The executor checks the fresh pool;
the deploy path checks the reconciled age and refreshed pool before signing,
including replacement entries. Missing required evidence defers entry. The
checks do not interrupt remaining chunks after the first confirmed liquidity leg.

Among eligible pools, give **1% ≤ fee/active TVL < 2%** first priority during
same-mint selection, before shortlist truncation, and during final ranking.
The existing min/max are inclusive and independent of priority. If the band
is empty, use the usual ranking. Exact opportunity requests stay bound to
their pool and mint and cannot override a rejection. Inspect `[SCREENING]`
for `mature_token_risk`, `high_base_fee` and `POOL_ENTRY_SELECTION`.

Legacy free-text tool calls (Telegram chat, TTY numeric/auto via agent and learn)
now return a disabled/help response, without inference or writes. Structured
commands continue their existing handlers. Scheduled screening remains automatic.
Legacy position text instructions are explicitly unsupported; standard exit
guards remain active. Health performs a fresh position scan and logs its status.
Old model fields and prompt construction remain compatibility scaffolding and
do not select a provider. The old agent module remains on disk for rollback/tests.

Verification: runtime imports/tests with LLM environment keys removed, injected
executor single-attempt behavior, pending results, guard failure, natural-language
disable response, selector tests and five actual entry callback/preflight tests
passed. This is not a full-process credential-free startup test or evidence of a
completed live deployment cycle. No profitability improvement is claimed.

Rollback requires reverting this release and restarting only after reconciliation
of any pending transaction. Preserve all exposure and transaction ledgers.
