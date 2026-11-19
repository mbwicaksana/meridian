# Configurable auto-range experiment

`user-config.json`:

```json
"minBinsBelow": 35,
"maxBinsBelow": 50,
"autoBinsExtraBelowByStep": { "80": 10, "100": 10 }
```

Fresh executor validation calculates the existing volatility-based base range,
clamps it to min/max, then adds the offset for the verified pool bin step.
80/100 therefore target 45–60 below; other steps remain 35–50. Bins above,
capital, SL and trailing are unaffected. Explicit bins/percent ranges bypass
this automatic policy. Existing downstream coverage and transaction safety
checks still apply and may clamp/reject the resulting range.

Tune values to nonnegative JSON integers. Zero disables a step; `{}` or removing
the key disables all offsets. Malformed maps reject automatic entry instead of
silently falling back. Existing config reload picks up edits on subsequent
validation; already-open positions are not resized. Logs include `extra_below`.
The maxBinsBelow value bounds the BASE calculation, not the post-offset result.

This implements the +10 experiment from [range-width audit](audits/2026-11-15-range-width.md), not a
claim of improved returns. Compare future net, fees per capital-hour, SL losses
and LOW_YIELD outcomes. Do not infer SL avoidance from remaining in range.

Verification: `node test/test-auto-bins-offset.js`, existing bin/safety tests,
dashboard build/typecheck and diff checks; restart managed runtime on deployment.
