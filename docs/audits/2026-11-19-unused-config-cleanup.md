# Unused configuration cleanup

Removed nine inactive LP study/data-relay fields from user-config.json and two
inactive single-candle volume-spike fields from gmgn-config.json. Removed the
three corresponding boolean whitelist entries from tools/executor.js. No runtime
readers existed for these settings. Archive references explicitly mark retirement.

The active lpAgentRelayEnabled path remains independent. Existing local strategy
settings are preserved. Validation: JSON parsing, executor syntax, entry eligibility
regressions and diff checks.
