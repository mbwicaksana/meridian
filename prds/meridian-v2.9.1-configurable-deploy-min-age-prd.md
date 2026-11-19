# Meridian v2.9.1 Configurable Deploy Minimum-Age PRD

## Status

- Owner: Meridian (operator-directed)
- Target version: 2.9.1
- Created: 2026-09-19
- Status: approved for implementation; local runtime rollout in scope
- Scope: make the deploy-time base-mint minimum age configurable and remove
  the fixed age-tier / multiplier sizing matrix

## SemVer Decision

This is a SemVer PATCH release, advancing from `2.9.0`.

It is a PATCH because it is a behavioral correction of a hidden, hard-coded
admission gate that contradicted the operator's already-configurable screening
age policy. It does not add new strategy surface area beyond one configuration
key, and existing config files, position records, and trade history remain
readable.

It is not a MINOR because the removed tier matrix was a strategy feature being
deliberately retired at the operator's request, and the retained "first vs
repeat" exposure ledger semantics are unchanged.

## Problem

The screening layer (`gmgn.js` `AGE_CHECK`) enforces `minTokenAgeHours`, which
the operator set to `2h`. However the deploy-time admission gate in
`deploy-sizing.js` independently enforced a **hard-coded `6h` floor**:

```js
if (tokenAgeHours < 6) return blocked("token_below_minimum_age");
```

Consequences observed in production (`logs/agent-2026-09-19.log`):

- `JEANPHIL-SOL` (age 3.30h) and `TIPPED-SOL` (age 5.38h) passed the GMGN
  `AGE_CHECK` (`PASS`, min=2h) but were both blocked at deploy with
  `block_code: "token_below_minimum_age"`.
- The two age policies were contradictory: the screener said "old enough",
  the deploy gate said "too young".
- The telemetry logged `token_age_hours: null` and `age_tier: null` because the
  gate rejected before the age tier was computed, which produced a misleading
  "neither token had confirmed age tier data" narrative.

Additionally, the age-aware sizing matrix attached a first/repeat multiplier by
age tier:

| Token age at deploy authorization | First exposure | Repeat exposure |
|---|---:|---:|
| `< 6h` | blocked | blocked |
| `>= 6h` and `< 12h` | 25% | 100% |
| `>= 12h` and `< 24h` | 25% | 50% |
| `>= 24h` | 100% | 100% |

The operator has requested the floor become configurable (default `6`, set to
`2`) and the entire tier/multiplier matrix be removed, so any token that passes
the (now configurable) minimum-age gate deploys at its full canonical size.

## Intent

1. Source the deploy-admission minimum age from the existing
   `gmgn-config.json` `minTokenAgeHours` (so screening and deploy share one
   floor; no new user-config key).
2. Replace the hard-coded `6` in `applyBaseMintAgeAwareSizing` with the
   configured value.
3. Remove the age-tier classification and the first/repeat multiplier matrix.
   Multiplier is always `1` (100% of canonical amount) for every admitted token.
4. Preserve all other admission guardrails unchanged: wallet-scoped exposure
   ledger, base-mint identity checks, age-evidence freshness, `maxTokenAgeHours`
   ceiling, and exact-cent/minimum clamping.

## Non-Goals

- Do not remove the `maxTokenAgeHours` maximum-age ceiling.
- Do not change the `first` vs `repeat` exposure classification
  (`exposure_classification`), which other subsystems consume.
- Do not change the screening-layer `minTokenAgeHours` / `gmgnMinTokenAgeHours`
  keys or their 6-hour runtime guard (those remain the screener's own policy).
- Do not weaken the exact-cent arithmetic, minimum deploy clamp, or lamport
  emission.
- Do not alter the two-position/remaining-slots divisor allocation logic.

## Design

### Configuration

No new user-config key. The deploy-admission minimum base-mint age is sourced
from the **same `gmgn-config.json` `minTokenAgeHours`** that the GMGN screener
already uses, so the screening floor and the deploy floor cannot disagree.

- Loaded in `config.js` as
  `risk.minDeployTokenAgeHours: gmgnValue("minTokenAgeHours", "gmgnMinTokenAgeHours", 2)`.
- Exposed to the sizing layer via `sizingConfigFrom(config)`.
- Read-only at runtime: `update_config`/`/setcfg` do not expose it (it is
  derived, not a standalone key). Operators change it by editing
  `gmgn-config.json`.
- The existing "mandatory 6 hour minimum" runtime guard continues to protect the
  screening keys (`minTokenAgeHours` / `gmgnMinTokenAgeHours`); it is unchanged.
  The file value (currently `2`) is what drives both floors.

### Pure policy (`deploy-sizing.js`)

`applyBaseMintAgeAwareSizing` gains an option `minDeployTokenAgeHours = 6`.

- Gate becomes `if (tokenAgeHours < minDeployTokenAgeHours) return blocked("token_below_minimum_age")`.
- The `maxTokenAgeHours < 6` config-validation line is relaxed to
  `maxTokenAgeHours < minDeployTokenAgeHours` so the ceiling may not sit below
  the floor.
- The tier block (`age_tier`, `multiplierNumerator` matrix) is removed.
  `age_tier` is emitted as `null`; `multiplier`/`multiplier_numerator` are
  always `1` / `100`.
- `exposure_classification` (`first`/`repeat`) is retained.
- The `ageAwareSizingEnabled === false` passthrough path is unchanged; the
  `true` path now also yields full canonical size (no age-based reduction).

### Wiring

- `dlmm.js` passes `minDeployTokenAgeHours: sizingConfig.minDeployTokenAgeHours`
  at the `recomputeFinalBaseMintAgePolicy` call site(s).
- `executor.js` does **not** add a standalone `update_config` mapping: the key is
  derived from `gmgn-config.json`, so there is nothing to tune at runtime. The
  existing "mandatory 6 hour minimum" guard still targets the screening keys only.

## Compatibility & Safety

- Default is `6`, preserving the previous fail-safe behavior unless the
  operator explicitly lowers it.
- Removing the matrix simplifies the amount to the canonical divisor result;
  this matches the operator's existing `activePositionTierSizingEnabled: false`
  divisor mode, where the matrix already collapsed to full size.
- All non-age admission guardrails remain.

## Telemetry Changes

`BASE_MINT_AGE_SIZING_DECISION` / `BASE_MINT_EXPOSURE_BLOCKED` continue to emit
`age_tier: null` and `multiplier: 1` after the matrix removal. No field is
dropped from the allowlist, so downstream parsers (`base-mint-exposures.js`,
`state.js`, `trade-history.js`) remain compatible.

## Test Impact

- `test-base-mint-age-sizing.js`: boundary test changes from a fixed 6h to the
  configured floor; tier/multiplier matrix tests are removed or rewritten to
  assert full-size output.
- `test-v220-final-deploy-integration.js`: assertions about `age_tier` and
  tier multipliers are updated.
- `test-v220-executor-provenance.js`: the "mandatory 6 hour minimum" guard
  test is retained for screening keys and a new assertion verifies the deploy
  floor equals `config.gmgn.minTokenAgeHours` while a standalone
  `minDeployTokenAgeHours` key is rejected as unknown.
- `test/v290-candidate-fixture.js`, `test-filter-outcome-recording.js`: fixture
  expectations updated if they depend on tier values.

## Rollout

1. Land code (no new user-config key).
2. Ensure `gmgn-config.json` `minTokenAgeHours` is `2`.
3. `pm2 restart meridian`.
4. Verify runtime config via `/api/config`.
5. Confirm a token younger than 6h (but >= 2h) now passes the deploy gate.
6. Record in `CHANGES.md`.

## Open Questions

- Whether to remove the `age_tier`/`multiplier` telemetry fields entirely in a
  later release once no consumer reads them. Deferred; kept as neutral values
  now for backward compatibility.
