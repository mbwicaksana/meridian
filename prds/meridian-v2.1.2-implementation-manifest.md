# Meridian v2.1.2 Implementation Change Manifest

Approved scope for the v2.1.2 risk-calibration implementation:

- `config.js`
- `index.js`
- `logger.js`
- `setup.js`
- `state.js`
- `tools/definitions.js`
- `tools/continuing-deterioration.js`
- `tools/dlmm.js`
- `tools/executor.js`
- `tools/observation-identity.js`
- `tools/risk-calibration-report.js`
- `utils/atomic-write.js`
- `user-config.example.json`
- `user-config.json` only during the separately approved live rollout
- `package.json`
- `package-lock.json`
- `fixtures/risk-calibration-2026-07-19_24/*`
- focused `test/test-v212-*.js` and `test/test-risk-calibration-report.js`
- `test/risk-calibration-import-guard-loader.js`
- existing tests whose assertions must adopt the structured v2.1.2 SL contract
- pre-existing deterministic test fixtures corrected during full-suite verification
- `docs/CHANGELOG.md`
- `prds/meridian-v2.1.2-risk-calibration-plan.md`
- this manifest
- `prds/meridian-v2.1.2-rollout-record.md`

Existing unrelated edits in `docs/meridian-docs.md` and
`docs/meridian-docs-human.md` are outside this implementation and must not be
overwritten.
