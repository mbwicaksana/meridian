# Meridian v2.3.2 Signed Trailing-Floor Execution PRD

## Status

- Owner: Meridian
- Target version: 2.3.2
- Created: 2026-08-28
- Status: implemented and verified; rollout approved by operator command
- Release type: behavioral safety patch
- Scope: trailing-floor execution authority after trailing has activated

## Versioning Decision

The target is **v2.3.2**.

- v2.3.1 is the current package and runtime release.
- This change corrects one trailing-exit behavior introduced or exposed by the
  wider v2.3.1 trailing tiers.
- It adds no public API, config key, transaction type, or persistent schema.
- It is therefore a backward-compatible patch, not a v2.4.0 minor release.

## Incident

### PINK-SOL, 2026-08-28

Position:

```text
2bsrHPveiVSjVXr1idq8FoxBMp6pBnErokcp6fyRE22x
```

Observed sequence:

| Event | PnL |
|---|---:|
| Confirmed peak | `+1.61%` |
| v2.3.1 nominal trailing drop | `1.50 pp` |
| Persisted trailing floor | `+0.11%` |
| Last positive observations above floor | `+0.91%`, `+1.27%` |
| First reliable observation below floor | `-0.11%` |
| Next reliable observation | `-0.11%` |

The peak was correctly confirmed with v2.1.15 authority and trailing was active.
The floor was correctly calculated and persisted. The close did not begin
because the shared positive-exit cross-source gate requires both derived and
reported PnL to be positive. Once the market crossed from above the floor to a
negative PnL between polls, trailing could no longer confirm even though the
floor had been breached.

This is a trailing execution gap. A trailing floor is a previously authorized
exit boundary. Once active, crossing that boundary must remain actionable even
if the first reliable observation after the crossing is negative.

## Intent

After trailing has activated from an authoritative positive peak, execute the
trailing close when current PnL breaches the persisted floor, regardless of the
sign of current PnL, provided all valuation-integrity and confirmation checks
remain valid.

This release removes only the **positive-sign requirement** from trailing-drop
confirmation. It does not remove structural validation, cross-source sanity,
observation identity, freshness, or two-observation confirmation.

## Policy

### Existing behavior

Trailing-drop confirmation currently requires:

1. authoritative confirmed positive peak;
2. trailing active;
3. current PnL at or below the persisted trailing floor;
4. structurally complete, nonsuspicious valuation;
5. derived and reported PnL both finite and positive;
6. derived/reported difference within `pnlSanityMaxDiffPct`;
7. two distinct observations inside the confirmation window.

### v2.3.2 behavior

Trailing-drop confirmation requires:

1. authoritative confirmed positive peak;
2. trailing active;
3. current PnL at or below the persisted trailing floor;
4. structurally complete, nonsuspicious valuation;
5. derived and reported PnL both finite, regardless of sign;
6. reported-PnL authority valid;
7. derived/reported absolute difference within `pnlSanityMaxDiffPct`;
8. valid source observation identity;
9. two distinct observations inside the 15-second freshness window.

If these conditions hold, trailing may confirm at positive, zero, or negative
current PnL.

## Safety Invariants

The following invariants must not change:

1. `confirmPeakV215` remains positive-only.
2. `evaluateDirectTPV215` remains positive-only.
3. Trailing cannot activate before `trailingTriggerPct` is reached by a confirmed
   peak with v2.1.15 authority.
4. The persisted trailing floor remains monotonic and cannot decrease.
5. `pnl_pct_suspicious=true` blocks trailing confirmation.
6. `priceMissing=true`, `valuation_complete=false`, or incomplete valuation
   blocks trailing confirmation.
7. Missing or invalid deposits block trailing confirmation.
8. Missing reported PnL or invalid reported authority blocks trailing
   confirmation.
9. Cross-source divergence above `pnlSanityMaxDiffPct` blocks trailing
   confirmation.
10. Duplicate, unidentified, or stale observations cannot confirm trailing.
11. At least two distinct reliable observations are required.
12. Stop loss remains independent and unchanged.
13. Claim cooldown and close-intent serialization remain unchanged.
14. No config or persistent-state schema migration is permitted.

## Jupiter Price-Failure Boundary

A Jupiter price failure can fabricate:

```text
token_price_usd = 0
sol_price_usd = null
position_value_usd = 0
pnl_pct = -100%
pnl_pct_suspicious = true
price_missing = true
```

Such a tick must remain ineligible for trailing because structural eligibility
fails before signed cross-source comparison. v2.3.2 must not allow a fabricated
`-100%` tick to seed or confirm trailing.

The policy distinction is:

| Observation | Trailing eligibility |
|---|---|
| Reliable derived `-0.11%`, reliable reported `-0.15%`, small difference | eligible |
| Reliable derived `-3.20%`, reliable reported `-4.09%`, small difference | eligible |
| Derived negative, reported positive, but difference within limit | eligible; sign agreement is not required |
| Derived/reported difference exceeds limit | blocked |
| Reported PnL missing or authority invalid | blocked |
| Suspicious/price-missing fabricated `-100%` | blocked |

Sign agreement is intentionally not required. The existing authority contract
uses absolute cross-source difference as the sanity boundary. Requiring equal
signs would reintroduce a zero-crossing gap near breakeven.

## Design

### Trailing-specific cross-source classifier

Add a trailing-specific classifier in `positive-exit-authority.js`, for example:

```js
classifyTrailingCrossSource(position, sanityMaxDiffPct)
```

It must return the same audit shape as `classifyCrossSource`, including:

- `eligible`;
- `block_code`;
- `reason`;
- `derived_pnl_pct`;
- `reported_pnl_pct`;
- `diff_pct_points`;
- `sanity_max_diff_pct`;
- source availability and authority fields.

The classifier differs only in sign handling:

- finite signed PnL is comparable;
- positivity is not an eligibility requirement;
- missing data, invalid authority, invalid threshold, and divergence remain
  blocked.

Recommended block codes:

| Condition | Block code |
|---|---|
| Invalid sanity configuration | `invalid_trailing_exit_config` |
| Reported PnL missing/invalid authority | `reported_pnl_unavailable` |
| Derived PnL missing/nonfinite | `cross_source_not_comparable` |
| Difference above configured limit | `cross_source_divergence` |

Do not weaken or alter `classifyCrossSource`; peak confirmation and direct TP
must continue using its positive-only semantics.

### Trailing evaluator

Update only `evaluateTrailingExitV215` to use the trailing-specific classifier.

Evaluation order remains:

1. load open tracked position;
2. reject active close intent;
3. require authoritative confirmed peak;
4. activate trailing if trigger reached;
5. update monotonic floor;
6. require structural eligibility;
7. require signed trailing cross-source eligibility;
8. require current PnL at or below floor;
9. require distinct observation identity;
10. seed or increment trailing confirmation;
11. emit close intent after required confirmations.

### Naming and telemetry

Existing public action names remain unchanged:

- `TRAILING_TP` remains the internal exit action for compatibility;
- historical records and cooldown attribution remain readable;
- reason text continues reporting peak, current PnL, drop, and threshold.

Telemetry must make signed execution explicit. Add or preserve an audit field
that identifies the authority mode, for example:

```text
trailing_cross_source_mode = signed
```

Do not relabel a negative trailing close as stop loss. Its authority originates
from the previously armed trailing floor.

## PINK-SOL Acceptance Replay

The exact incident must be represented by a deterministic replay or integration
test.

Initial tracked state:

```text
peak_pnl_pct = 1.61
peak_authority_version = 2.1.15
trailing_active = true
trailing_stop_floor_pct = 0.11
close_intent_active = false
```

Observations:

```text
obs-1:
  pnl_pct = -0.11
  derived_pnl_pct = -0.1142
  reported_pnl_pct = 0.0622
  valuation complete, nonsuspicious

obs-2:
  pnl_pct = -0.11
  derived_pnl_pct = -0.1142
  reported_pnl_pct = 0.1755
  valuation complete, nonsuspicious
```

Expected result:

```text
obs-1 -> TRAILING_TP pending confirmation 1/2
obs-2 -> TRAILING_TP confirmed, needs_confirmation=false
close_intent_active -> true
```

The derived/reported signs may differ near zero because their absolute
differences remain well inside the configured 5 pp sanity limit.

## Required Tests

### Classifier tests

1. Both sources positive and close: eligible.
2. Both sources negative and close: eligible.
3. Derived negative and reported positive near zero: eligible.
4. Derived positive and reported negative near zero: eligible.
5. Signed sources divergent beyond threshold: blocked.
6. Missing derived PnL: blocked.
7. Missing reported PnL: blocked.
8. Invalid reported authority: blocked.
9. Invalid sanity threshold: blocked.

### Structural tests

1. `pnl_pct_suspicious=true`: blocked.
2. `price_missing=true`: blocked.
3. `valuation_complete=false`: blocked.
4. Position value unavailable/invalid: blocked.
5. Deposits missing: blocked.
6. Fabricated Jupiter `-100%` incident: zero trailing close intents.

### State-machine tests

1. PINK replay confirms on two signed observations below floor.
2. One signed observation remains pending.
3. Duplicate observation cannot increment confirmation.
4. Observation after freshness expiry starts a new confirmation sequence.
5. Recovery above floor clears pending trailing evidence.
6. Existing close intent blocks duplicate execution.
7. Peak confirmation remains positive-only.
8. Direct TP remains positive-only.
9. Persisted floor remains monotonic across signed trailing observations.

### Caller tests

1. Scheduled management accepts confirmed signed trailing action.
2. Fast PnL poller accepts confirmed signed trailing action.
3. Both callers preserve `exit_action: TRAILING_TP`.
4. Trigger snapshot records signed current PnL and cross-source audit.
5. Executor does not reinterpret signed trailing as stop loss.

## Historical Replay

Replay all available position snapshots using:

- v2.3.1 positive-only trailing confirmation; and
- v2.3.2 signed trailing confirmation.

The replay must preserve the same:

- confirmed peak sequence;
- tiered floor calculation;
- structural eligibility;
- cross-source sanity threshold;
- observation identity;
- freshness window; and
- confirmation count.

Report:

1. additional signed trailing candidates;
2. candidates grouped by trigger PnL sign and range;
3. trigger PnL percent and USD;
4. actual later settlement when available;
5. lead time versus historical close;
6. number of fabricated/suspicious ticks rejected;
7. number of divergence blocks;
8. number of direct-TP and peak decisions changed, which must be zero;
9. exact PINK incident result; and
10. baseline fidelity for v2.3.1 behavior.

Replay trigger marks are not guaranteed settlement. Earlier close execution
changes inventory, fills, capital availability, and later trade selection.

## Release Gate

Release requires:

1. PINK replay passes exactly.
2. Fabricated Jupiter `-100%` replay produces zero trailing close intents.
3. Signed cross-source divergence remains blocked.
4. Peak and direct-TP decisions are unchanged.
5. Duplicate and stale observations cannot confirm.
6. Both production callers use the signed trailing evaluator.
7. Focused, syntax, and full unit tests pass.
8. Historical replay is deterministic and reviewed by the operator.
9. All package/runtime version surfaces identify v2.3.2.
10. No config or schema migration is introduced.

## Rollout

1. Implement classifier and focused tests.
2. Implement trailing evaluator integration.
3. Run exact PINK and Jupiter-failure replays.
4. Run full historical comparison.
5. Review all new negative trailing candidates.
6. Update package, dashboard, lockfiles, current-version tests, changelog, and
   operator documentation to v2.3.2.
7. Run focused, syntax, and full test suites.
8. Commit only reviewed v2.3.2 changes.
9. Restart through the existing tmux runtime owner.
10. Verify one Meridian process, v2.3.2 runtime headers, PnL polling, position
    monitoring, and Telegram polling.
11. Monitor the first signed trailing close and compare trigger audit with the
    persisted floor.

## Rollback

If signed trailing produces an invalid close:

1. stop the v2.3.2 runtime;
2. restart the previous verified v2.3.1 commit;
3. preserve state, logs, trigger snapshot, and settlement evidence;
4. do not lower or rewrite persisted floors;
5. analyze whether the failure came from structural valuation, cross-source
   sanity, observation identity, or close execution.

No data migration rollback is required.

## Risks

| Risk | Mitigation |
|---|---|
| Trailing closes below breakeven | Intended once an authoritative trailing floor was breached; require signed cross-source sanity and two observations |
| Jupiter outage fabricates a negative close | Structural eligibility continues blocking suspicious/price-missing ticks |
| One source crosses zero before the other | Allow sign mismatch when absolute difference remains within configured sanity limit |
| Stale reported PnL confirms a signed close | Preserve reported authority, freshness/cache provenance, and configured divergence limit |
| Behavior accidentally weakens peak or direct TP | Keep existing positive classifier unchanged and add zero-change regression tests |
| Duplicate close execution | Preserve close-intent serialization and observation deduplication |

## Out Of Scope

- Changing trailing trigger or tier values.
- Changing `trailingDropPct` configuration.
- Adding a minimum positive floor.
- Changing stop-loss threshold or confirmation.
- Fixing Jupiter rate limiting or price caching.
- Enabling continuing-deterioration live authority.
- Changing direct take profit.
- Changing peak confirmation.
- Renaming historical `TRAILING_TP` records.
- Config or persistent-state schema migration.

## Acceptance Criteria

1. An authoritative active trailing position closes after two reliable signed
   observations at or below its persisted floor.
2. Current PnL sign alone never blocks trailing confirmation.
3. PINK-SOL `+1.61% -> -0.11%` replay confirms trailing close.
4. Fabricated price-missing `-100%` observations remain blocked.
5. Missing, stale, unidentified, or divergent evidence remains blocked.
6. Peak confirmation and direct TP remain positive-only.
7. Persisted floor never decreases.
8. Scheduled management and PnL poller behave identically.
9. Historical replay and all tests pass.
10. Runtime and package surfaces consistently report v2.3.2.
11. No config key or persistent schema changes.

## Implementation Review

Implementation and replay review completed on 2026-08-28. The exact PINK and
Jupiter-failure acceptance cases pass. Historical replay changes ten signal
paths, all to earlier negative triggers; six are signed-only and four move an
existing signal earlier. The operator accepts this opportunity cost as the
intended consequence of enforcing an armed trailing floor regardless of current
PnL sign. Detailed evidence is recorded in
`prds/meridian-v2.3.2-rollout-record.md`.
