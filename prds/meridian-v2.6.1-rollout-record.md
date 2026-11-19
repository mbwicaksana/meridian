# Meridian v2.6.1 Rollout Record

## Release

- Version: `2.6.1`
- Release type: defect fix (PATCH)
- Date: 2026-09-14
- Trigger: operator asked what `UNKNOWN` meant in the dashboard outcome
  distribution. Investigation found a real defect, not missing data.
- Agent trading behavior: unchanged
- Exit rules: unchanged
- Config migration: none
- Config value changes: none
- Persistent schema migration: none
- New HTTP endpoints: none
- Persisted data change: classification-only repair on 60 historical records

PATCH rather than MINOR: no public API, config key, persistent schema, or
transaction authority is added. The `close_class` tool parameter is optional and
additive to an existing tool, and the record repair changes classification
fields only.

## Problem

The dashboard reported 69 of 684 closes as `UNKNOWN`. Investigation traced this
to two independent defects that had to align for the value to be lost.

### Defect 1: the classification was discarded in transit

`buildTriggerSnapshot` (`index.js:843`) enumerates ~53 explicit fields. It wrote
`trigger_exit_action` and `trigger_branch`, but had no `close_class` or
`decision_code` key at all.

`buildCloseSettlementTelemetry` (`tools/dlmm.js:279,285`) reads exactly those two
unprefixed keys off the snapshot. The stagnation exit (`index.js:2678`) is the
only deterministic rule that carries `close_class` and it sets no `exit_action`,
so both telemetry lookups resolved to `null` and the record persisted nulls.

Verified against production records:

| Outcome | `close_class` | `decision_code` | `trigger_exit_action` | `trigger_rule` |
|---|---|---|---|---|
| `TRAILING_TP` | `TRAILING_TP` | `TRAILING_TP` | `TRAILING_TP` | `exit` |
| `STOP_LOSS` | `STOP_LOSS` | `STOP_LOSS` | `STOP_LOSS` | `exit` |
| `PUMPED_ABOVE_RANGE` | **null** | **null** | **null** | `3` |
| `LOW_YIELD` | **null** | **null** | **null** | `5` |
| `OUT_OF_RANGE` | **null** | **null** | **null** | `4` |
| `UNKNOWN` (stagnation) | **null** | **null** | **null** | `6` |

### Defect 2: even a surviving value would have been rejected

`normalizeOutcomeCode` (`filter-snapshot.js:221`) had no `STAGNATION` branch in
`classifyStructured`, and none of its eight text patterns matched
`"Stagnation exit: peak 0.54% < 1% for 105m (>= 105m)"`. It fell through to
`return "UNKNOWN"`.

Fixing only one defect would have left the outcome unchanged.

### Composition of the 69

| Actual cause | Count | Recoverable |
|---|---|---|
| Stagnation exit (rule 6) | 60 | yes, from `trigger_rule` plus reason text |
| Crash-recovery reconciliation | 7 | no, classification never captured |
| Chat-requested close | 2 | no, no structured parameter existed |

## Implemented Fixes

### A. The snapshot now carries the classification

`index.js:848-853` adds `close_class` and `decision_code`, sourced from the
action object, next to the existing `trigger_exit_action` and `trigger_branch`.
No exit rule, threshold, or decision was altered.

### B. `STAGNATION` is now classifiable

`filter-snapshot.js` adds a structured branch accepting `STAGNATION` and
`STAGNATION_CHECK`, and a `\bstagnation\b` text fallback. Structured
classification still outranks text, and every pre-existing mapping is unchanged.

### C. Operator and LLM closes can state their classification

`tools/definitions.js` adds an optional bounded `close_class` enum to
`close_position`: `MANUAL`, `LOW_YIELD`, `OUT_OF_RANGE`, `PUMPED_ABOVE_RANGE`,
`STOP_LOSS`, `TAKE_PROFIT`, `STAGNATION`.

`tools/dlmm.js:3882` accepts it and promotes it into the snapshot the telemetry
reads. A machine-supplied classification always wins; the parameter is optional,
so every existing caller is unaffected. A test asserts every enum member is
understood by the normalizer, so no dead value can be offered to the model.

### D. Historical repair

`scripts/repair-stagnation-outcomes.js` rewrites a record only when **both**
hold: `trigger_rule === 6`, an identifier no other rule uses, **and** the reason
text matches the stagnation shape. It changes only `outcome_code`,
`close_class`, `decision_code`, and adds an `outcome_repair` provenance marker.

Safety properties, each covered by a test: dry-run by default, refuses to
overwrite an existing non-null classification, backs up every file before
writing, writes atomically through a temporary file, and is idempotent.

## Measured Evidence

Sandbox run (`/tmp/opencode/meridian-safe-harness.mjs`): unshared namespaces, no
network, no access to the real `.env`, live config, wallet backup, logs, or
process environment.

- Source fingerprint: `87500a02f9294e31c68ca5de59637ecc62adb51de69fb2eaffe0213723d794fe`
- Status: **PASS**, 5 of 5 commands
- `npm test`: **442 tests, 442 pass, 0 fail** (up from 431)
- Dashboard: **36 tests, 36 pass, 0 fail**
- Drift check: 269 files re-hashed against the working tree, **0 differences**

New suite `test/test-stagnation-outcome-classification.js`, 11 tests, wired into
`npm test`:

| Test | Covers |
|---|---|
| A1 | the snapshot writes both carriers, and the telemetry reads those exact keys |
| A2 | rule 6 still emits `STAGNATION`; rules 3, 4, 5 untouched |
| B1 | structured `STAGNATION` normalizes through all four slots |
| B2 | the real production reason strings no longer fall through |
| B3 | structured outranks text; all prior mappings preserved; unclassifiable stays `UNKNOWN` |
| C1 | `close_position` accepts and promotes `close_class`; machine value wins |
| C2 | the enum is bounded and every member is classifiable; stays optional |
| D1 | dry run reports the set and writes nothing |
| D2 | a write changes only classification; settlement byte-identical; backup exists |
| D3 | unrecoverable and already-classified records are never rewritten |
| D4 | the repair is idempotent |

## Production Repair Result

Full pre-repair copy taken to `/tmp/opencode/trade-history-pre-repair-backup`
(11MB) before any write. The script also wrote its own backup of the 60 touched
files to `trade-history/.backup-stagnation-repair-2026-09-14T09-01-51-923Z`.

Dry run first, then write. Both reported the same set: 60 repaired, 9 left.

| Outcome | Before | After |
|---|---|---|
| `TRAILING_TP` | 314 | 314 |
| `PUMPED_ABOVE_RANGE` | 159 | 159 |
| `LOW_YIELD` | 135 | 135 |
| **`STAGNATION`** | **0** | **60** |
| **`UNKNOWN`** | **69** | **9** |
| `STOP_LOSS` | 4 | 4 |
| `OUT_OF_RANGE` | 2 | 2 |
| `MANUAL` | 1 | 1 |

Independent verification against the pre-repair copy, comparing all 684 records
field by field:

- record count before and after: 684 / 684
- records changed: **60**
- of those, changed in classification fields only: **60**
- unexpected drift in any other field: **0**
- total `pnl_usd` before: `1226.3600`; after: `1226.3600`

The live dashboard now reports `STAGNATION: 60` and `UNKNOWN: 9`.

## Deployment

No rebuild or restart was required. `/api/performance` reads
`trade-history/index.json` through the read model, which the repair regenerated
via `rebuildTradeHistoryViews()`. The change was visible immediately.

The agent was not restarted and was not touched.

## Rollback

- **Records**: restore `/tmp/opencode/trade-history-pre-repair-backup` over
  `trade-history/`, or copy the 60 files from
  `trade-history/.backup-stagnation-repair-2026-09-14T09-01-51-923Z/` back into
  their `records/YYYY/MM/` paths and re-run `rebuildTradeHistoryViews()`.
- **Code**: the three source fixes are independent and individually revertible.
  Reverting them restores the prior behaviour of persisting nulls.

## Known Limitations

1. **296 records remain structurally fragile.** `PUMPED_ABOVE_RANGE` (159),
   `LOW_YIELD` (135) and `OUT_OF_RANGE` (2) still persist
   `close_class: null` and `decision_code: null`. They are labelled correctly
   only because their reason text happens to match a regex fallback. If that
   text is ever reworded they will become `UNKNOWN`, exactly as stagnation did.
   The operator deferred this; it is a known, deliberate gap.
2. **9 records stay `UNKNOWN` permanently.** 7 crash-recovery reconciliations
   hardcode `close_class: null` at `tools/dlmm.js:614-617` because the pending
   marker never stored the trigger classification, and 2 chat-requested closes
   predate fix C. Inferring either from reason text would be fabrication.
3. **Fix C depends on the model supplying the parameter.** The enum is offered
   and documented, but nothing forces the model to set it. A future chat close
   that omits it will still land as `UNKNOWN`.
4. **The repair marker is additive.** Repaired records now carry an
   `outcome_repair` object that consumers of the raw record shape will not have
   seen before. No current consumer reads unknown keys, but the shape did change.

## Not Done

- **Rules 3, 4 and 5 are not made structurally sound.** Deferred by the
  operator. They warrant the same `close_class` treatment rule 6 now has.
- **No PRD was written.** This was a scoped defect fix arising from an operator
  question, not a planned feature.
