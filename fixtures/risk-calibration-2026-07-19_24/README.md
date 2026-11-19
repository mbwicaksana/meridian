# Historical Replay Evidence

`manifest.json` retains the original input byte hashes, position coverage and
historical expectations: 100505 observations, 27 positions, seven catastrophic
confirmations and zero confirmations among 17 settled winners. The manifest is
not independent provenance, and these results have not been reverified during
the source-only audit. The approved sandbox does not mount the historical JSONL
streams. Do not recover them from live logs, ledgers, environment files or backups,
or manufacture replacement history from the manifest.

## Default Regression

`test/test-risk-calibration-report.js` remains in `npm test`. Its historical-mode
tests generate six synthetic snapshot inputs, one synthetic lessons input and a
checksummed manifest in temporary storage. They call the actual
`historical_retrospective` implementation and CLI, without mocks. The invented
11 rows / four positions test deterministic replay, catastrophic versus winner
classification, bin-step distance thresholds, two-distinct-observation
confirmation, duplicate rejection, reliable reset, checksum drift and partial
or entirely missing winner coverage. Synthetic settlement fields test parsing,
not historical settlement authority. Existing forward-mode and runtime import
guard tests remain required.

These synthetic counts deliberately do not imitate the historical acceptance
counts. No fixture snapshots or retained manifest hashes are rewritten.

## Optional Integration

`test/test-risk-calibration-historical.js` is deliberately outside `npm test`.
It retains all original assertions, including exact deepest-winner identity and
distance, deterministic replay and the missing-coverage rejection. It requires
an operator-authorized, sanitized export of all six original snapshot files and
`lessons.json`, with the filenames listed in the retained manifest. Their bytes
must match the retained SHA-256 values; hashes establish byte integrity, not
independent authenticity of upstream evidence.

Only inside an approved isolated sandbox with those inputs explicitly mounted:

```sh
node test/test-risk-calibration-historical.js --authorized-fixtures /authorized/risk-calibration
```

There is no default input directory or environment-variable opt-in. Missing
arguments, unavailable files, hash drift and assertion failures exit nonzero;
they are not reported as skips or passes. `source_file` paths in the manifest are
provenance metadata only, never fallback inputs. The source-only audit exercises
the refusal paths, not the original historical acceptance result. All audit test
commands use `node /tmp/opencode/meridian-audit-sandbox.cjs ...`; this sandbox must
not be broadened to mount live configuration, logs, ledgers, environment or backups.
