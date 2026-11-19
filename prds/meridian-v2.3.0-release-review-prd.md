# Meridian v2.3.0 Release Review PRD

## Status

- Owner: Meridian
- Target version: 2.3.0
- Created: 2026-08-24
- Status: approved for implementation and release verification
- Release type: additive minor release

## Intent

Release the current operator-approved screening, observability, dashboard, and
token-age authority improvements as one coherent minor version. The release
must improve entry quality and deployment evidence without changing the
existing exit threshold, persistent ledger schemas, or transaction authority.

## Scope

### 1. Entry quality floor

- Raise the installed and documented `minFeeActiveTvlRatio` policy from `0.3`
  to `0.5`.
- Preserve deploy-time revalidation against fresh pool detail.
- Do not change `minFeePerTvl24h=5` or `minAgeBeforeYieldCheck=45`.

### 2. Paired entry/yield evidence

- Persist entry `fee_tvl_ratio` and close-time actual
  `fee_per_tvl_24h` in the same immutable trade record.
- Add `actual_fee_per_tvl_24h` to trade-history index and CSV views.
- Keep legacy immutable records compatible when the new nullable field is
  absent.

### 3. Secondary token-age authority

- Keep fresh Meteora `token_x.created_at` as primary evidence.
- Add fresh GMGN `/v1/token/info` as a secondary source using the exact
  on-chain token-X mint.
- Require the GMGN response to repeat the exact mint and provide raw Unix
  seconds in `creation_timestamp`.
- Never authorize from rank-list or candidate `token_age_hours`.
- Prefer Meteora when both sources agree within 1,000 milliseconds.
- Use GMGN only when Meteora age evidence is unavailable.
- Fail closed with `base_mint_identity_mismatch` on an identity conflict and
  `token_age_source_conflict` on a timestamp conflict.
- Refresh and reconcile both sources before every transaction signature.

### 4. Live-position dashboard totals

- Add Total Unrealized P&L, Total Peak Unrealized P&L, and Total Lowest
  Unrealized P&L to `/positions`.
- Compute totals across all filtered open positions before pagination.
- Preserve responsive desktop/mobile rendering and five-second refresh.

### 5. Dashboard usability

- Add bounded hints to navigation, lifecycle controls, table headers, filters,
  and the CLI clear action.
- Do not change lifecycle authorization or trading behavior.

## Non-Goals

- No change to stop loss, trailing trigger/drop, low-yield exit, stagnation, or
  position sizing formulas.
- No use of GMGN rank-list age as deploy authority.
- No schema bump for exposure ledger, trade-history records, filter snapshots,
  portfolio snapshots, or positive-exit authority.
- No data migration and no backfill of close yield into immutable legacy
  records.
- No change from the existing tmux runtime owner in this release.

## Compatibility

This release is additive:

- Exposure ledger remains schema `1`.
- Entry provenance remains schema `2`.
- Trade-history record/index remain schema `1`; the close-yield field is
  nullable and legacy-compatible.
- Existing state, lessons, pool memory, and filter snapshots remain readable.
- Pool memory remains a projection and can be reconstructed from canonical
  settled performance with `npm run pool-memory:rebuild`; rebuild refuses to
  run while close accounting is pending.
- Existing Meteora-only deployments continue when GMGN is unavailable.
- GMGN fallback requires configured GMGN credentials; absence never fabricates
  evidence.

## Safety Invariants

1. The on-chain SDK pool token-X mint is the final base-mint identity.
2. Candidate arguments cannot redirect either age lookup.
3. A valid identity or timestamp conflict always blocks before signing.
4. Age evidence is at most 60 seconds old at policy authorization.
5. Final policy recomputes age from the raw creation timestamp.
6. No signature is journaled until the pre-sign evidence refresh succeeds.
7. Missing optional close-yield evidence never changes close accounting.
8. Entry floor changes do not alter the configured 5%/45-minute exit rule.

## Evidence And Review Notes

- Recent floor-0.5 trades showed a higher target-hit rate and median return than
  the preceding floor-0.3 cohort, while a higher floor would remove too many
  profitable opportunities. This supports retaining 0.5 rather than raising it
  further in this release.
- Dinger-SOL exposed the source gap: GMGN rank data reported an advisory age,
  while Meteora returned `token_x.created_at=0`. Exact-mint GMGN token-info
  returned a different raw creation timestamp and correctly classified that
  mint as older than the configured maximum. The release therefore treats
  token-info, not rank data, as secondary authority.
- Canary checks on MADE-SOL and cc-SOL produced identical Meteora and GMGN
  creation timestamps (`delta=0`).

## Acceptance Criteria

### Functional

- Production config and example use `minFeeActiveTvlRatio=0.5`.
- Close trigger snapshots expose `trigger_fee_per_tvl_24h`.
- New trade records expose `close.fee_per_tvl_24h`; index/CSV expose
  `actual_fee_per_tvl_24h`.
- `/api/positions` returns all three aggregate P&L totals.
- GMGN exact-mint fallback works when Meteora age is absent.
- GMGN rank/advisory evidence is rejected by final policy.
- Mint or timestamp conflict blocks before reservation/signing.
- Both sources are refreshed before every deploy signature.

### Verification

- Root syntax check passes.
- Full root `npm test` passes.
- Every additional tracked root test not included by `npm test` is executed or
  documented with a concrete fixture/environment blocker.
- Dashboard tests and typecheck pass.
- Dashboard production build passes.
- The historical age-sizing replay uses its tracked immutable manifest when the
  replaced active-wallet ledger contains no rows from that historical cohort;
  supplied cohort data remains hash-validated and fails on drift.
- `git diff --check` passes.
- Runtime restarts through the existing `tmux` session and reports v2.3.0.
- Startup reconciliation completes before entry-capable work resumes.

## Rollout

1. Verify no unresolved close-accounting or exposure reconciliation blocker.
2. Run complete release verification against the exact worktree.
3. Commit only reviewed source, tests, docs, and version metadata.
4. Restart `meridian:0.0` through `tmux respawn-pane -k` using `npm start`.
5. Verify one runtime process, v2.3.0 headers, position monitoring, and
   screening health.
6. Rebuild/restart the dashboard if the running process does not serve the new
   production assets.

## Rollback

- Stop the v2.3.0 runtime and start the previous verified commit.
- No persistent schema downgrade is required.
- New nullable close-yield fields remain readable by legacy projections or can
  be ignored.
- If GMGN causes availability pressure, rollback code rather than accepting
  rank-list age or disabling identity/conflict checks.

## Release Decision

Release as `2.3.0`, not `2.2.9`, because the exact-mint GMGN age adapter and
dashboard/API additions are new operator-visible capabilities. The release is
not `3.0.0` because it removes no supported interface and changes no persistent
schema contract.
