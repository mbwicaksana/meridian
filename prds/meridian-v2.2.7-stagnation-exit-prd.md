# Meridian v2.2.7 Stagnation Exit PRD

## Status

- Owner: Meridian
- Target version: 2.2.7
- Created: 2026-08-17
- Status: draft — pending operator approval
- Scope: add a configurable stagnation exit rule that closes positions which
  remain flat (never reaching the trailing trigger) after a configurable hold
  duration

## Intent

Close positions that have gone nowhere. A position whose confirmed peak PnL
never reaches the trailing trigger and which survives every existing exit rule
for a long time is dead capital: it occupies one of the limited position slots,
generates negligible fees relative to its transaction cost, and — in the
reviewed era — has a demonstrated pattern of eventually dumping to stop loss
without ever offering a profitable exit.

The rule:

```text
if confirmed peak PnL < stagnationPeakPct
   and position age >= stagnationMinAgeMinutes
   and position age <= stagnationMaxAgeMinutes (when set)
then close the position with close_class STAGNATION
```

This is a deterministic JS rule. It does not consult the LLM. It runs after
priority exits (SL/TP/trailing), after the low-yield check, and after the OOR
check in both the scheduled management cycle and the fast PnL poller.

## Evidence Basis

The operator selected this rule after an in-sample replay of 174 settled trades
from the stop-loss `-20` era (12 August 2026 onward) with confirmed peak data.

### Trades caught by the default thresholds (peak < 1.5%, age >= 120m)

| Pair | Peak | Hold | Settled PnL | Outcome under rule |
|---|---:|---:|---:|---|
| K-HOME-SOL | 0.00% | 122m | `-$39.90` | SL avoided |
| KNEWIT-SOL | 1.28% | 398m | `-$33.49` | SL avoided |
| SISYPUSS-SOL | 0.42% 573m | `-$31.44` | SL avoided |
| MARIO64-SOL | 1.41% | 150m | `+$2.28` | profit cut early (pumped later) |
| LOOKSMAX-SOL | 1.49% | 317m | `+$2.19` | profit cut early (pumped later) |
| Qenis-SOL | 0.92% | 192m | `+$1.41` | profit cut early (pumped later) |
| WW-SOL | 0.99% | 263m | `+$1.32` | profit cut early (low yield later) |
| omo-SOL | 0.19% | 187m | `+$0.04` | profit cut early (low yield later) |

### Simulated net impact (conservative PnL at exit = 0%)

| Scenario | SL saved | FP profit lost | Net impact |
|---|---:|---:|---:|
| Conservative (exit @ 0%) | `+$104.83` | `-$7.24` | **`+$97.59`** |
| Pessimistic (exit @ -0.5%) | `+$102.15` | `-$11.50` | **`+$90.65`** |
| Moderate (exit @ peak×0.5) | `+$106.32` | `-$2.92` | **`+$103.39`** |

All three SL trades that this rule saves share one profile: the fee yield was
**high** (fee/TVL24h 7.8%–76%), so the low-yield exit never fired; the peak
never reached 1.5%, so trailing never armed; and the position sat flat for
122–573 minutes before the token dumped to the `-20` stop loss. No existing
exit rule covers this gap.

Caveats: this is in-sample evidence from one era, not a guarantee. The five
false-positive trades did eventually close profitable through "pumped far
above range" or low yield, so the rule trades five small profits
(`+$0.04` to `+$2.28`) for three large loss avoidances. Blocking these exits
also changes capital availability and later trade paths.

## Authoritative Configuration

All four knobs are operator-tunable flat keys in `user-config.json`. They are
excluded from the LLM `update_config` schema (safety-critical close policy, same
treatment as `trailingDropPct`) and must be edited in the file or via an
approved offline rollout.

```json
{
  "stagnationExitEnabled": true,
  "stagnationPeakPct": 1.5,
  "stagnationMinAgeMinutes": 120,
  "stagnationMaxAgeMinutes": null
}
```

| Key | Type | Default | Validation | Purpose |
|---|---|---|---|---|
| `stagnationExitEnabled` | boolean | `true` | boolean | Master switch |
| `stagnationPeakPct` | number | `1.5` | `> 0`, finite | Peak ceiling — rule applies only while the confirmed peak stayed below this. Must stay `<= trailingTriggerPct` when both are finite; a larger value fails closed and disables the rule with one config-error log line |
| `stagnationMinAgeMinutes` | integer | `120` | `>= 1` | Minimum position age before the rule may fire |
| `stagnationMaxAgeMinutes` | integer or null | `null` | null or integer `> stagnationMinAgeMinutes` | Optional hard age ceiling: at this age the rule fires even when the current PnL tick is missing/stale, as a last-resort cleanup |

Setting `stagnationExitEnabled: false` disables the rule entirely; no position
is closed by it and no telemetry beyond a startup log line is emitted.

## Rule Semantics

### Evaluation order

The rule is evaluated in the shared deterministic close-rule path after every
existing authority, so it can never preempt a profitable exit:

```text
1. Priority exits (SL / direct TP / trailing TP)     — unchanged
2. Low yield (fee/TVL24h < minFeePerTvl24h @ 45m+)   — unchanged
3. OOR-above distance / timeout                       — unchanged
4. STAGNATION EXIT                                     — new, last
```

Because evaluation happens last, a position that qualifies for any earlier
exit at the same tick closes through that earlier rule. The stagnation exit
only fires for positions that survived everything else.

### Firing conditions (all must hold)

1. `stagnationExitEnabled` is `true` and the config triple validates.
2. The position is tracked, open, and not already under `close_intent_active`.
3. Position age `>= stagnationMinAgeMinutes`.
4. The confirmed peak (`peak_pnl_pct` with v2.1.15 authority,
   `peak_authority_version` current) is finite and
   `peak_pnl_pct < stagnationPeakPct`.
5. Either:
   - the current observation is structurally eligible and finite (normal
     path), or
   - `stagnationMaxAgeMinutes` is set and age `>= stagnationMaxAgeMinutes`
     (last-resort path for positions whose PnL feed went dark).
6. Position age `<= stagnationMaxAgeMinutes` is not required on the normal
   path; `stagnationMaxAgeMinutes` only widens firing when set.

A position with no peak authority data (legacy or unconfirmed) never fires the
normal path; this mirrors the v2.1.15 principle that unverified peaks carry no
exit authority. The optional `stagnationMaxAgeMinutes` last-resort path is the
only way such a position can be closed by this rule.

### Close execution

- `close_class`: `STAGNATION`
- `decision_code`: `STAGNATION`
- close reason format:
  `Stagnation exit: peak {peak}% < {stagnationPeakPct}% for {age}m (>= {stagnationMinAgeMinutes}m)`
- Executes through the existing protected close path (`executeTool`
  `close_position`) with pending-marker accounting, preflight ownership check,
  settlement verification, and auto-swap — identical to low-yield closes.
- Trigger snapshot stores `stagnation_peak_pct`, `stagnation_threshold_pct`,
  and `stagnation_age_minutes` for audit.
- Cooldown attribution: class `OTHER` in `cooldown-policy.js` (no token/pool
  cooldown; a flat token is not evidence of a bad pool, and the evidence showed
  repeat-deploy pools later pumping).

### What the rule never does

- Never preempts SL, TP, trailing, OOR, or low yield at the same tick.
- Never fires for a position whose peak reached the trailing trigger — once
  trailing arms, this rule is permanently out of scope for that position.
- Never fires while a claim cooldown is active.
- Never bypasses pending close-accounting or reconciliation.
- Never introduces an LLM decision — the rule is pure JS.
- Never applies to positions deployed before the rollout with a peak that has
  already exceeded `stagnationPeakPct` (the `trailing_active` flag alone is
  not sufficient; the peak comparison itself is authoritative).

## Goals

1. Close flat positions after a configurable age, freeing position slots for
   new candidates.
2. Eliminate the demonstrated slow-dump-to-SL pattern (flat 122–573 minutes,
   then `-17%` to `-22%`) that no existing rule covers.
3. Keep all thresholds operator-tunable in `user-config.json` for easy
   experimentation without code changes.
4. Preserve every existing exit authority and its evaluation order.
5. Emit one decision-log entry and one Telegram notification per stagnation
   close with bounded fields.
6. Record `close_class: STAGNATION` so downstream cooldown attribution,
   trade-history, and lessons can distinguish it from low yield and OOR.

## Non-Goals

1. Replacing or retiming low-yield, OOR, trailing, TP, or SL rules.
2. Predicting dumps — this rule cuts flat capital early; it does not detect
   the dump itself.
3. Any LLM involvement in the close decision.
4. Auto-tuning `stagnationPeakPct` or `stagnationMinAgeMinutes` from
   performance history (manual tuning only in this release).
5. Applying a token or pool cooldown on stagnation closes.
6. Changing deploy sizing, screening, or the daily cap.
7. Killing or restarting the process; the rule is a normal management action.

## Implementation Plan

### 1. `config.js`

- Add the four flat keys with defaults and validation in the screening/
  management loader:

```js
stagnationExitEnabled: u.stagnationExitEnabled ?? true,
stagnationPeakPct:     u.stagnationPeakPct     ?? 1.5,
stagnationMinAgeMinutes: Number(u.stagnationMinAgeMinutes ?? 120),
stagnationMaxAgeMinutes: u.stagnationMaxAgeMinutes ?? null,
```

- Validation (fail closed → rule disabled + one `config` log):
  - `stagnationPeakPct` finite `> 0`
  - `stagnationMinAgeMinutes` integer `>= 1`
  - `stagnationMaxAgeMinutes` null or integer `> stagnationMinAgeMinutes`
  - when `trailingTriggerPct` is finite:
    `stagnationPeakPct <= trailingTriggerPct`
- Include all four keys in `reloadManagementConfig()` so runtime edits apply
  on the next management/poller tick without a restart.

### 2. `state.js` — `getDeterministicCloseRule` / shared exit evaluator

Add the rule after the low-yield and OOR checks:

```js
// ── Stagnation exit (v2.2.7) — flat capital cleanup ─────────────
if (managementConfig.stagnationExitEnabled === true) {
  const stagnationPeak = Number(managementConfig.stagnationPeakPct);
  const stagnationMinAge = Number(managementConfig.stagnationMinAgeMinutes);
  const maxAge = managementConfig.stagnationMaxAgeMinutes;
  const ageMinutes = Number(positionData.age_minutes);
  const peakPct = positionData.peak_pnl_pct; // confirmed v2.1.15 peak

  const configValid = Number.isFinite(stagnationPeak) && stagnationPeak > 0
    && Number.isInteger(stagnationMinAge) && stagnationMinAge >= 1;

  const lastResort = maxAge != null && Number.isFinite(Number(maxAge))
    && Number(ageMinutes) >= Number(maxAge);

  if (configValid && Number.isFinite(ageMinutes) && ageMinutes >= stagnationMinAge) {
    if (lastResort) {
      return { action: "CLOSE", rule: "STAGNATION", ... };
    }
    if (positionData.trailing_active === true) return /* skip: trailing owns it */;
    if (Number.isFinite(Number(peakPct)) && Number(peakPct) < stagnationPeak) {
      return {
        action: "CLOSE",
        rule: "STAGNATION",
        reason: `Stagnation exit: peak ${peakPct}% < ${stagnationPeak}% for ${ageMinutes}m (>= ${stagnationMinAge}m)`,
      };
    }
  }
}
```

Mirror the same evaluation in the PnL-poller exit path
(`evaluatePnlPollPosition` / `getDeterministicCloseRule` caller in
`index.js`) so both callers share one contract.

### 3. `cooldown-policy.js`

- Add `STAGNATION` to the close-class vocabulary with cooldown class `OTHER`
  and no streak counting.

### 4. `tools/executor.js`

- Add the four keys to `BLOCKED_CONFIG_KEYS` so LLM `update_config` cannot
  touch them (operator file edits only, matching `trailingDropPct` policy).
- `CONFIG_MAP` entries for the keys so future approved tooling can address
  them explicitly.

### 5. `tools/definitions.js`

- No new tool. `update_config` description gains the four key names in the
  blocked list only if the existing pattern requires listing them; otherwise
  no schema change.

### 6. `prompt.js`

- Add one line to the MANAGER prompt close-rule summary so the LLM can explain
  the class when a user asks why a position closed: `STAGNATION — closed
  because it stayed flat below the trailing trigger for over
  {stagnationMinAgeMinutes} minutes`.

### 7. Telemetry

- `appendDecision` entry: `type: "close"`, `rule: "STAGNATION"`, with peak,
  threshold, and age.
- Telegram close notification reuses the standard close template with the
  stagnation reason line.
- `logs/actions-*.jsonl` records the action as usual through the executor.

### 8. `user-config.json` / `user-config.example.json`

- Add the four keys with defaults to the example file.
- Operator adds them to the live file during the approved rollout.

### 9. Tests

New file `test/test-stagnation-exit.js`:

1. Fires only when `age >= stagnationMinAgeMinutes` and
   `peak < stagnationPeakPct`.
2. Does not fire when `peak >= stagnationPeakPct`.
3. Does not fire when `trailing_active` is true.
4. Does not fire when `stagnationExitEnabled` is false.
5. Invalid config (peak `<= 0`, non-integer age, `stagnationPeakPct >
   trailingTriggerPct`) disables the rule and logs once.
6. `stagnationMaxAgeMinutes` last-resort path fires even without finite peak
   data; normal path does not.
7. Rule is evaluated after low yield and OOR in `getDeterministicCloseRule`
   ordering.
8. PnL poller and management cycle share the same firing contract.
9. Close executes through the protected path with `close_class STAGNATION`
   and pending-marker accounting.
10. Claim cooldown suppresses the rule.
11. Replay: the eight reviewed trades produce the simulated outcomes from the
    evidence table (3 SL avoided, 5 early closes).

### 10. Documentation

- `docs/CHANGELOG.md`: v2.2.7 entry.
- `docs/meridian-docs.md`: close-rule table gains the STAGNATION row with
  `stagnationExitEnabled` marked operator-owned.
- `CLAUDE.md`: config table gains the four keys.
- This PRD remains the authoritative contract.

## Rollout

1. Merge the implementation with `stagnationExitEnabled: false` as the
   compiled default in `config.js` (safe shipping posture).
2. Operator sets the four keys in `user-config.json` (enabled `true`) during
   the approved rollout window.
3. Restart via tmux; verify with the startup log line
   `[CONFIG] stagnation exit: enabled peak<1.5% age>=120m (max none)`.
4. Observe the first stagnation closes; tune `stagnationMinAgeMinutes`
   (candidates: 90 / 120 / 180) and `stagnationPeakPct` (candidates: 1.0 /
   1.5) using the decision log.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Cuts a trade that would have pumped later | Bounded by evidence: 5 historical FPs totaling `-$7.24` vs `+$104.83` saved; operator can raise `stagnationMinAgeMinutes` or lower `stagnationPeakPct` |
| Duplicates low-yield closes | Evaluation order places stagnation last; a position already closed by low yield at 45m+ never reaches it |
| Interacts with claim cooldown | Rule suppressed during claim cooldown, same as other non-SL exits |
| Config typo disables silently | Fail-closed validation emits exactly one `config` log line |
| In-sample overfit | All thresholds user-tunable; the rule ships disabled and is enabled by explicit operator action |

## Success Metrics

- At least one slow-dump SL pattern avoided per 100 closed trades, or
- Measurable slot-time reclaimed (position-hours freed by STAGNATION closes),
  without an increase in overall SL rate.
