# Shadow retirement

Runtime cleanup removes inventory/comparison, breakdown, stale-loss, fast
deterioration and yield-persistence observers from the PnL poller. Their modules
and dedicated tests are removed. Deterministic selector comparison telemetry is
removed; live deterministic selection remains. First-exposure hypothetical
sizing/settlement production stops. GMGN low-fee/volume shadow producer is removed
and sniper-count shadow maps to off (live sniper filtering remains supported).

Root config drops inventory/breakdown/far-below/opportunity experiment settings.
Opportunity poll timer, runtime config object, score parser and score functions
are removed; executor cannot update opportunity enablement, interval or limit.
Historical provenance/reconciliation
code remains readable. Historical ledger and research files are not deleted.

The continuing-deterioration runtime coordinator and config validators are removed.
First-exposure hypothetical serialization, report command and dedicated module are
removed. Live-position output no longer appends inventory, breakdown or stale-loss
observer fields. Deterministic selection identifies its mode as live.

Remaining cleanup: legacy opportunity trigger/screening helpers, the standalone
continuing-deterioration evaluator, executor preflight and persisted watch-state
helpers, logger fields, recovery guard shadow mode, and the retired dashboard
component slot. This is not a claim that every legacy shadow symbol has been
removed. Archived audit recommendations precede retirement.

Validation: entry eligibility (5), automatic-bin offsets, signed trailing,
price-failure SL suppression (11), PnL engine (56), runtime import, dashboard build
and typecheck pass. The PnL test now verifies the existing environment-owned RPC
URL contract rather than expecting the retired JSON override to take effect.
