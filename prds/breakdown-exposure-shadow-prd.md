# Breakdown exposure shadow

## In-range comparison
Run a second independent shadow evaluator with identical PnL/exposure/lookback
thresholds but requiring lower_bin <= active_bin <= upper_bin instead of the
below-range depth condition. Both use the same off/shadow configuration.
Events carry variant=in_range or below_range; episode IDs include the variant.
Each evaluator owns independent confirmations, episodes and followups. A position
can trigger both variants at different times; compare paired lifecycles and do not
sum their hypothetical profits. Below-range means >=2% below, not all out-of-range
states. Followups continue after the position changes range side. Historical events
without a variant belong to the original below-range implementation.

## Scope
Shadow-only PnL poller observer, with no executable action. Defaults are off;
live configuration selects shadow, 180s lookback (15s backward tolerance),
4pp PnL decline, 20% normalized token accumulation, PnL <= -3%, and price
>=2% below lower bin. Two distinct observations must satisfy all conditions.
Normalized accumulation values the increase in token quantity at the reference
price, divided by reference token-plus-SOL inventory value, excluding fees.
Pool/bin orientation follows the existing Inventory Guard valuation convention.

## Evidence
Require fresh complete coherent observations, reject missing/fallback/suspicious
valuations. Gap >15s, lifecycle/range/config change or transaction cooldown
invalidates the buffer. No downtime counts. Duplicates/out-of-order do not advance.
Current production uses the existing x-token/y-SOL mapping; additional pool
orientations require explicit validation before enabling this observer for them.

## Followups
Append signal and followup events to existing snapshot JSONL logs under
type breakdown_exposure_shadow. Each signal records config, lifecycle, source
and reference identities and raw valuation inputs. One signal per continuous
qualifying episode. Track +5/+10/+20/+30/+60s using the first valid source
observation at or after target within 15s. Missing targets are explicitly
missing_or_closed; do not assume zero return or a hypothetical fill.
The sweeper runs independently of positions, so absent positions still expire.
Followup data are valuation proxies, not executable quotes or settlement.

## Operational limitations
Buffers and pending followups are process-local. A restart loses pending targets;
analysis must left-join expected horizons from durable signal logs and mark
unmatched targets censored, never silently discard them. Closed versus missing
is deliberately unresolved in the event label; join position/lifecycle with
trade history for actual exit and settlement. Transaction invalidation currently
uses claim cooldown and close-in-flight; new liquidity mutation paths must
explicitly invalidate evidence before reusing this evaluator.

## Dashboard and rollout
Expose OFF, SHADOW: WARMING UP/INACTIVE/CONFIRMING/SIGNAL, UNAVAILABLE.
Typecheck/build and deterministic evaluator tests required. Roll back by setting
breakdownExposureGuardMode to off. Enforce is unsupported and resolves to off.
