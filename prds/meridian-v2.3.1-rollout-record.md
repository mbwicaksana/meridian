# Meridian v2.3.1 Rollout Record

## Release

- Version: 2.3.1
- Date: 2026-08-28
- Change: wider tiered trailing drop after confirmed `+1%` peak
- Schema migration: none
- Config migration: none

## Replay Evidence

Command:

```bash
npm run report:tiered-trailing-drop -- --output /tmp/opencode/meridian-v231-tiered-trailing-report.json
```

Coverage and fidelity:

| Metric | Result |
|---|---:|
| Indexed closed trades | 297 |
| Joined PnL observations | 268,008 |
| Trailing-eligible positions | 158 |
| Actual trailing closes | 148 |
| Exact v2.3.0 baseline trigger matches | 143/148 (96.62%) |
| Malformed snapshot rows | 0 |

Policy comparison:

| Result | Count |
|---|---:|
| v2.3.0-only signal, v2.3.1 hold/censored | 134 |
| Same signal | 13 |
| Neither signals | 11 |
| v2.3.1 nonpositive signal | 0 |

Initial v2.3.1 floors:

| Sign | Count |
|---|---:|
| Negative | 113 |
| Positive | 45 |
| Zero | 0 |

The negative floor distribution is expected when the first confirmed activating
peak is above exactly `1.00%`. Positive-exit authority still requires both
derived and reported PnL to be positive before a trailing signal can confirm.

The 134 v2.3.1 holds are censored at the historical close. They are evidence
that the new policy gives substantially more room, not evidence of guaranteed
higher settlement.

## Verification

- `npm run test:v231`: passed.
- `npm run test:syntax`: passed.
- Deterministic replay gates: passed.
- `npm run test:unit`: all tests passed through v2.3.1, guard, PnL, executor,
  and reliability coverage; stopped later at a pre-existing
  `user-config.example.json` fixture assumption in
  `test/test-v212-stop-loss-config.js`.
- All tests after that fixture boundary were run directly and passed.
- `git diff --check`: passed.

## Review Decision

Approved for rollout by the operator's explicit instruction to execute the PRD.
The release accepts wider hold behavior and negative initial floors while
preserving positive-exit authority, stop loss, and the persisted-floor ratchet.
