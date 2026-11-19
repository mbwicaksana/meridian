# Inventory guard and retired deterioration runtime

Continuing deterioration FAST/SUSTAINED and far-below evaluation are removed
from scheduled management and the PnL poller. Their config reload/reset hooks
are no longer invoked by these loops. The local legacy mode is off.
Historical evaluator/state compatibility and research artifacts are retained.

Inventory Guard accepts production raw valuation inputs as well as normalized
snapshot fields. Invalid numeric inputs remain invalid and reset evidence.
Live policy is 85% high-token inventory for two minutes, carried from
in-range into below-range, plus an independent 99.9% below-range two-minute
timer. Negative PnL and two distinct valid observations are required; below-range
execution requires current inventory at least 99.9%.
An independent one-minute shadow evaluator records `inventory_guard_comparison`
events with observation identity, PnL, live status, and hypothetical action.
The shadow result has no executable `action` field and never enters exit priority.
Both evaluators reset evidence on process restart. Comparison ends when the live
position closes; it does not estimate unobserved counterfactual outcomes.
