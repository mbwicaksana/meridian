# Trailing Shadow

Forward-only observational simulation: activation +1% and +2%, both with a fixed
1 percentage-point drop. Each position has independent, durable first-exit records
in `trailing-shadow/`. No orders are generated. Only complete, fresh, positive-exit
eligible PnL observations with known USD PnL are accepted. Duplicate/out-of-order
observations are ignored; state survives restart. Existing open positions have
partial coverage starting at the first accepted observation.

Dashboard `/trailing-shadow` displays both estimates and authoritative actual
settlement from trade history side by side. Delta = shadow minus actual USD PnL.
Summary totals use only the common cohort with both exits and actual settlement.
Untriggered and unsettled values are not replaced with zero. Shadow does not model
execution latency/slippage/transaction costs and is not an authoritative settlement.
The shadow uses the first eligible threshold crossing, not actual close confirmation
or retry rules. Monitoring gaps remain gaps; no historical backfill is inferred.
