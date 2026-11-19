# Deterministic selector: shadow rollout

> Historical rollout stage. Superseded for live operation by
> [DETERMINISTIC-LIVE.md](DETERMINISTIC-LIVE.md). Start at [README.md](README.md).

Implemented the first observation stage of the deterministic migration PRD.
`deterministic-selector.js` is pure: it ranks final passing candidates by fee/TVL,
pool volume, organic, then ASCII pool address. It rejects invalid evidence and
duplicate identities; opportunity recommendations require the exact pool/mint.
The live shortlist and normal executor checks are unchanged. No extra API call or
order is made. A configuration hash, policy ID and recommendation are logged as
DETERMINISTIC_ENTRY_RECOMMENDATION; each live deploy attempt produces a
DETERMINISTIC_ENTRY_COMPARISON. Comparison measures selection agreement, not
counterfactual profit. No claim is made that an alternative would execute.

Tests cover ranking/ties/permutation, invalid evidence, duplicate identity,
opportunity selection, immutability and revision hashing. Existing five entry
enforcement regressions passed, along with index syntax and whitespace checks.

This is not full deterministic execution: management text instructions, scheduled
health, manual natural-language trading, eager LLM initialization and live
screening still use the existing path. Shared execution extraction, modes,
credential-free startup tests and operator-approved live switching remain future
stages of the PRD. No trading filter or sizing changes are included.
