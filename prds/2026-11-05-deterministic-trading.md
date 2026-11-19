# PRD: Deterministic trading migration

Status: audited design, not enabled. Scope is a staged migration; this document
does not authorize a silent switch of the live execution path.

## Goal
Trading works without an LLM credential or inference request. Equal input
snapshots, policy version, configuration and state produce equal decisions.
External market data and transaction outcomes remain nondeterministic.

## Observed call sites
- `index.js` imports `agentLoop` at module scope. `agent.js` constructs OpenAI
  clients at module initialization: omitting calls alone does not establish
  credential-free startup. Lazy-load the optional chat implementation.
- Scheduled screening invokes agentLoop after shortlist/enrichment. Its execution
  context contains shortlist membership, generation validation, opportunity
  revalidation, GMGN admission and entry locking. Extract and reuse these checks;
  do not bypass the callback by directly calling deployPosition.
- Management invokes LLM for positions carrying natural-language instructions.
  Replace supported conditions with typed rules; do not silently translate legacy
  text. Unsupported text emits a visible migration warning, while normal hard SL
  and deterministic management remain active. Inventory legacy instructions
  before enabling live mode.
- Hourly health cron invokes agentLoop. Replace with read-only template reports.
- TTY numeric pool choice, auto, interactive commands and Telegram natural-language
  handling invoke agentLoop. Route numeric/auto through the same guarded service;
  natural-language trading is disabled in full deterministic mode with a command
  help response. Read-only optional chat is outside full-no-LLM mode.
- Briefing has no direct LLM invocation found in its module; audit its transitive
  dependencies and other startup/background tasks before claiming zero inference.

## Modes and rollout
`tradingDecisionMode`: llm (current), shadow, deterministic. Shadow runs a pure
selector on the exact available decision snapshot and records its recommendation;
only the existing live path executes. No second discovery call, no second order,
no state mutation by the shadow selector. Changing mode requires controlled
restart; capture mode/policy in each decision record.

Full deterministic mode disables LLM startup dependencies, health inference,
free-text trading and model-driven configuration mutation. Audit Darwin/evolution,
lessons, remote relay and manual entry routes: pin effective trading configuration
for the evaluation period, and forbid model-driven adjustments. Explicit operator
configuration changes remain supported and are revisioned.

## Selector v1
Use completed final eligible shortlist from the existing S1–S8 pipeline, plus
existing post-recon hard gates. Ranking: fee/active-TVL descending, pool window
volume descending, base organic descending, pool address ASCII ascending.
Require finite nonnegative ranking evidence and verified pool/base-mint identity;
missing evidence rejects the candidate with a named code. Consume normalized
organic from the existing ceil policy. Do not invent extra RSI, narrative, memory,
KOL or concentration gates beyond configured enforced checks. Optional unavailable
enrichment remains unavailable, not a clean audit result.

The upstream shortlist cap remains in force. The selector does not claim to rank
every market pool. Record shortlist truncation and source generation.

Opportunity mode preserves exact-candidate-first and existing fallback admission,
not unconditional reordering by generic rank. All entry routes use fresh context,
generation checks, entry lock and executor preflight before execution.

## Execution and fallback
One successful entry maximum per cycle; at most three distinct candidate attempts.
Use configured strategy and automatic range; omit model/user amount claims and
let trusted canonical sizing authorize amount. Preserve first <24h half sizing,
minimum/no-clamp, blackout, exposure reservations, cooldowns and duplicate checks.
Candidate-specific permanent failures can advance to the next ranked candidate.
Provider defer, incomplete wallet/position scan, lock conflict, stale generation,
global capacity or insufficient funds stops the cycle. Unclassified failures stop
fail-closed. Submitted, ambiguous, partial or pending transactions stop fallback
until reconciliation; never treat an uncertain submission as permission to retry.
All authority is rechecked under the existing execution guards; ranking is not
authorization. Existing explicit operator capabilities remain distinct.

## Reports
Template-only English dashboard and structured operational notifications. Record
policy/mode, config revision, generation timestamps, ranked evidence, chosen pool,
attempts, block codes and confirmed outcome. Separate unavailable/blocked/no
candidate/pending/success states. Never say deployed solely from selection intent.

## Acceptance tests
1. Permutation-invariant ranking, deterministic ties, missing/NaN evidence and
   boundary scores; policy/config revision recorded.
2. Shadow produces no transaction or balance/config mutation, even if live errors.
3. Actual orchestration tests for wrong pool, expired generation, provider defer,
   exact opportunity/fallback order, capacity, per-wallet locks and reservations.
4. Permanent failure falls through once; ambiguous submission never falls through;
   max attempts, one success and restart reconciliation are exercised.
5. Preserve hard SL, Recovery, trailing, stagnation and existing shadow guards.
   Inventory legacy text instructions; test typed rules and unsupported handling.
6. Isolated startup/scheduled/manual/health workflows without LLM keys; deny
   inference HTTP requests and assert zero requests. No live transactions in tests.
7. Bounded-memory sequential historical replay, clearly distinguishing ranking
   comparison and valuation proxies from executable returns. Report net/gross
   profit/loss, SL/non-SL, sacrificed winners, percent definitions and data gaps.

## Implementation stages
A. Extract shared guarded execution orchestration and implement pure selector,
   evidence telemetry and shadow comparison. Test without changing live decisions.
B. Replace management text conditions and health/manual flows; eliminate eager
   inference client dependency; run credential-free isolated integration checks.
C. Review shadow disagreements and evidence coverage. Operator-approved switch to
   deterministic mode only after no safety bypasses, duplicate writes or unknown
   order states in tests. Shadow does not prove profitability of alternative picks.
D. Commit, deploy/restart, verify one complete live cycle and monitoring. Rollback
   to llm mode only after all outstanding submissions are reconciled; never reset
   exposure or transaction ledgers to switch modes.

## Out of scope
Changing filter thresholds, sizing percentages, exit rules or claiming improved
profit from prompt removal. No full-live migration is performed by this PRD.
