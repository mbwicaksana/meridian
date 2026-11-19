# Meridian v2.3.2 Rollout Record

## Release

- Version: 2.3.2
- Date: 2026-08-28
- Change: signed trailing-floor execution after an authoritative trailing arm
- Config migration: none
- Persistent schema migration: none

## Incident Acceptance

The exact PINK-SOL incident passes:

```text
confirmed peak = +1.61%
persisted floor = +0.11%
first reliable breach = -0.11% -> pending 1/2
second reliable breach = -0.11% -> TRAILING_TP confirmed
```

A fabricated Jupiter price-failure tick with `pnl_pct=-100%`,
`pnl_pct_suspicious=true`, `price_missing=true`, and zero valuation remains
structurally blocked and cannot seed or confirm trailing.

## Historical Replay

Command:

```bash
npm run report:tiered-trailing-drop -- --signed --output /tmp/opencode/meridian-v232-signed-trailing-report.json
```

Coverage:

| Metric | Result |
|---|---:|
| Indexed closed trades | 302 |
| Joined observations | 273,404 |
| Trailing-eligible trades | 161 |
| Actual historical trailing closes | 150 |
| Malformed rows | 0 |

Policy effects:

| Metric | Result |
|---|---:|
| v2.3.1 signal paths | 15 |
| v2.3.2 signal paths | 21 |
| Signed-only candidates | 6 |
| Existing candidates moved earlier | 4 |
| Total changed paths | 10 |
| Changed paths triggering negative | 10 |
| Mean signed-only trigger PnL | -1.36% |
| Mean signed-only trigger USD | -$3.57 |
| Suspicious observations rejected | 20,533 |
| Divergence observations blocked | 811 |
| Peak decisions changed | 0 |
| Direct-TP decisions changed | 0 |

Of the six signed-only candidates, four later settled positive and two settled
negative under the historical policy. This is not a counterfactual comparison:
v2.3.2 would have closed earlier and changed those outcomes.

PINK-SOL is an explicit opportunity-cost example. v2.3.2 would signal at
`-0.11%`; historical v2.3.1 later observed a `+5.61%` peak and settled at
`+3.21%`. The operator explicitly chose deterministic trailing-floor execution
over allowing a breached floor to recover when the first reliable observation
arrives below zero.

## Safety Review

- Peak confirmation remains positive-only through `classifyCrossSource`.
- Direct take profit remains positive-only through `classifyCrossSource`.
- Only `evaluateTrailingExitV215` uses `classifyTrailingCrossSource`.
- Structural, authority, divergence, identity, freshness, and two-observation
  checks remain in force.
- Close-intent serialization remains unchanged.
- Stop loss remains independent.

## Verification

- `npm run test:v232`: passed.
- Exact PINK state-machine replay: passed.
- Jupiter fabricated `-100%` replay: passed with zero close intents.
- v2.1.15 and v2.1.20 regression tests: passed.
- `npm run test:syntax`: passed.
- Historical signed replay: deterministic and reviewed.
- `git diff --check`: passed.
- `npm run test:unit`: all v2.3.2 and release-relevant tests passed; the suite
  stopped at the final pre-existing fixture expectation that
  `user-config.example.json` ships `stagnationExitEnabled=false`, while the
  uncommitted operator template now intentionally mirrors live `true`.
- The remaining `test/test-price-failure-sl-suppression.js` was run directly and
  passed 11/11.

## Decision

Approved by the operator instruction to execute the v2.3.2 PRD. The release
accepts earlier negative trailing closes, including possible foregone rebounds,
in exchange for enforcing a previously armed trailing floor whenever reliable
signed valuation confirms the breach.
