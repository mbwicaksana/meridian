# Replay Evidence

`manifest.json` is the retained historical expected-output artifact. The original
authorized, sanitized lessons/settlement and age-evidence streams are not supplied
with this fixture. The manifest alone is not independent historical provenance.
No source rows are reconstructed from it, and the 196-position / 19-clamp result
has not been reverified against a historical source during the isolated audit.

The required `test/test-base-mint-age-sizing-replay.js` regression uses nine
deterministic invented positions, written only to its temporary test directory.
It tests all six age/exposure cohorts, ordering, flooring, clamps, PnL/capital and
drawdown aggregates, inclusion boundaries, malformed evidence, manifest drift,
and the CLI. Its settlement authority strings exercise parsing only; they do not
assert real provenance. Its expected counts are nine positions and three clamps,
not a synthetic imitation of the historical acceptance counts.

## Optional Historical Integration

`test/test-base-mint-age-sizing-historical.js` is deliberately not in `npm test`.
Only run it when an operator supplies and authorizes an independently exported,
sanitized source snapshot plus its independently supplied byte SHA-256. The
snapshot must preserve the original replay input fields; a projection of
`manifest.trades` is not acceptable. Hash verification proves byte integrity and
agreement with the retained cohort, not authenticity of upstream evidence.

Inside an approved isolated sandbox with that snapshot explicitly mounted:

```sh
node test/test-base-mint-age-sizing-historical.js --authorized-lessons /authorized/sanitized-snapshot.json --sha256 <sha256>
```

This integration fails on missing arguments, absent/changed bytes, empty or
ineligible source streams, cohort hash/identity drift, or any exact aggregate or
trade mismatch. It retains the original 196 positions, 19 clamps and exact PnL
assertions. It never defaults to live lessons, logs, configuration, environment
files or backups. No historical integration was run or claimed for the synthetic
release audit; the current source-only sandbox does not mount historical streams.
