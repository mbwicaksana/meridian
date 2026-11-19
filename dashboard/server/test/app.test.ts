import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { LifecycleController } from "../src/lifecycle.js";
import type { RuntimeStatus } from "../src/status.js";

test("dashboard API exposes indexed data and keeps lifecycle disabled", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-dashboard-api-"));
  fs.mkdirSync(path.join(root, "trade-history/records"), { recursive: true });
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "dashboard"), { recursive: true });
  // v2.6.0: the shadow sidecar fixture is deliberately retained. Its presence
  // proves the removal happened at the HTTP layer and that persisted v2.3.7
  // evidence is untouched, not deleted.
  fs.mkdirSync(path.join(root, "post-close-shadow/jobs"), { recursive: true });
  fs.mkdirSync(path.join(root, "post-close-shadow/summaries"), { recursive: true });
  fs.mkdirSync(path.join(root, "post-close-shadow/observations"), { recursive: true });
  fs.mkdirSync(path.join(root, "post-close-shadow/lp-estimator/estimates"), { recursive: true });
  const position = "A".repeat(32);
  const summary = { position, pair: "ALPHA-SOL", pool: "pool-a", recorded_at: "2026-01-01T00:00:00Z", outcome_code: "WIN", initial_value_usd: 50, pnl_pct: 2, pnl_usd: 1, peak_pnl_pct: 4, peak_pnl_usd: 2, lowest_pnl_pct: -1, lowest_pnl_usd: -0.5, snapshot_status: "available", json_file: `records/${position}.json` };
  fs.writeFileSync(path.join(root, "trade-history/index.json"), JSON.stringify({ generated_at: "now", trades: [summary] }));
  fs.writeFileSync(path.join(root, "trade-history", summary.json_file), JSON.stringify({ position, deploy: { filter_snapshot: { filter_result: "passed" } }, close: { settlement: { status: "authoritative" } } }));
  const shadowId = "postclose:12345678-1234-1234-1234-123456789abc";
  const shadowFile = `${position}-12345678-1234-1234-1234-123456789abc.json`;
  fs.writeFileSync(path.join(root, "post-close-shadow/jobs", shadowFile), JSON.stringify({ shadow_job_id: shadowId, position, pool: "pool-a", base_mint: "mint-a", status: "active", completed_horizons: ["1m"] }));
  fs.writeFileSync(path.join(root, "post-close-shadow/summaries", shadowFile), JSON.stringify({ shadow_job_id: shadowId, position, pool: "pool-a", base_mint: "mint-a", status: "active", execution_anchor: { observed_at: "2026-01-01T00:00:00Z", price: 1 }, horizons: { "1m": { return_pct: -2 }, "24h": null }, mfe_pct: 3, mae_pct: -4, classification: "INSUFFICIENT_DATA" }));
  fs.writeFileSync(path.join(root, "post-close-shadow/observations/2026-01-01.jsonl"), `${JSON.stringify({ shadow_job_id: shadowId, target_horizon: "1m", status: "ok", source: "meteora", market_observed_at: "2026-01-01T00:01:00Z", prices: { quote_per_base: 0.98 }, raw_candles: [{ close: 1 }, { close: 0.98 }] })}\n${JSON.stringify({ shadow_job_id: "postclose:other-job", target_horizon: "1m", status: "ok" })}\n`);
  // v2.3.7-shaped LP estimate artifact, so the v2.4.0 pass-through contract is exercised.
  fs.writeFileSync(path.join(root, "post-close-shadow/lp-estimator/estimates", shadowFile), JSON.stringify({
    schema_version: 2, model_version: "post-close-lp-knn-v2", feature_grid_ms: 300000,
    authority: "statistical_estimate_only", status: "experimental_estimate",
    generated_at: "2026-01-01T00:05:00Z",
    enabled_horizons: ["15m", "30m", "1h"], coverage_only_horizons: ["1m", "5m", "4h", "24h"],
    actual_close_settled_pnl_usd: 1, actual_close_settled_pnl_pct: 2,
    lp_state_anchor: "trigger_observation", price_path_anchor: "execution_anchor", anchor_gap_ms: 40232,
    basis_calibration: { status: "calibrated", sample_count: 627, std_rate: 0.0065 },
    validation: { "30m": { passed: true, model_mae_rate: 0.0095, zero_continuation_mae_rate: 0.0104, mae_improvement_pct: 8.8, holdout_examples: 123 } },
    backtest: { "15m": false, "30m": true, "1h": false },
    horizons: {
      "1m": { status: "insufficient_training_coverage", reasons: ["insufficient_path_resolution"], estimate: null },
      "5m": { status: "insufficient_training_coverage", reasons: ["insufficient_path_resolution"], estimate: null },
      "15m": { status: "insufficient_training_coverage", reasons: ["effective_sample_size_below_10"], estimate: null },
      "30m": {
        status: "ok", presentation: "presentable", basis_calibration_status: "calibrated", backtest_passed: true,
        anchor_gap_ms: 40232, feature_grid_ms: 300000,
        coverage: { selected_donors: 20, effective_sample_size: 19.9, unique_mints: 58, minimums: { effective_sample_size: 10 } },
        analog_evidence: [{ position: "donor", distance: 0.1, normalized_weight: 0.05, continuation_rate: 0.01 }],
        estimate: {
          estimated_continuation_rate: 0.009, estimated_hold_pnl_usd: 5,
          estimated_delta_vs_actual_close_usd: 4, estimated_delta_vs_actual_close_pct_points: 0.5,
          prediction_intervals: { p10_p90: { estimated_hold_pnl_usd: [2, 8], estimated_delta_vs_actual_close_usd: [1, 7] }, p2_5_p97_5: null, p2_5_p97_5_status: "insufficient_effective_sample" },
        },
      },
      "1h": { status: "not_due_or_missing_path", estimate: null },
      "4h": { status: "insufficient_training_coverage", reasons: ["horizon_not_enabled_for_estimation"], estimate: null },
      "24h": { status: "insufficient_training_coverage", reasons: ["horizon_not_enabled_for_estimation"], estimate: null },
    },
  }));
  fs.writeFileSync(path.join(root, "post-close-shadow/lp-estimator/backtest.json"), JSON.stringify({
    schema_version: 1, authority: "analysis_only_no_config_mutation", model_version: "post-close-lp-knn-v2",
    basis_calibration: { status: "calibrated", sample_count: 627, std_rate: 0.0065 },
    horizons: { "15m": { passed: false, interval_coverage_within_tolerance: false }, "30m": { passed: true, interval_coverage_within_tolerance: true }, "1h": { passed: false, interval_coverage_within_tolerance: false } },
    passed_horizons: ["30m"],
  }));
  fs.writeFileSync(path.join(root, "post-close-shadow/lp-estimator/refresh-status.json"), JSON.stringify({ ok: true, jobs: 1, model_version: "post-close-lp-knn-v2", error: null }));
  for (const [name, value] of Object.entries({
    "state.json": { positions: { open: { position: "open", closed: false, amount_sol: 0.5, initial_value_usd: 100, peak_pnl_pct: 8.5, lowest_pnl_pct: -3.25 }, legacy: { position: "legacy", closed: false }, closed: { position: "closed", closed: true } } },
    "live-positions.json": { captured_at: "2026-01-01T00:01:00Z", positions: [{ position: "open", total_value_usd: 105, pnl_true_usd: 5, pnl_pct: 5, unclaimed_fees_true_usd: 2, fee_per_tvl_24h: 0.25 }] },
    "user-config.json": { dryRun: false }, "gmgn-config.json": {}, "signal-weights.json": {},
    "smart-wallet-refresh-history.json": { runs: [] }, "decision-log.json": { decisions: [{ actor: "SCREENER", type: "no_deploy", reason: "x".repeat(500) }] },
    "package.json": { version: "2.2.0" }, "dashboard/package.json": { version: "2.2.0" },
  })) fs.writeFileSync(path.join(root, name), JSON.stringify(value));

  const runtime: RuntimeStatus = { running: false, pid: null, source: "pm2", state: "missing", managed: false,
    restarts: null, started_at: null, warning: null };
  const app = buildApp({
    config: {
      host: "127.0.0.1", port: 0, meridianRoot: root, databasePath: path.join(root, "dashboard.sqlite"),
      lifecycleEnabled: false, pm2Bin: "/nonexistent/pm2", clientDistPath: path.join(root, "missing-client"),
    },
    lifecycle: new LifecycleController(false, root, "/nonexistent/pm2", async (action) => {
      assert.equal(action, "status", "disabled controls must not invoke mutations");
      return runtime;
    }),
  });
  try {
    const status = await app.inject({ method: "GET", url: "/api/status" });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().status, "stopped");
    assert.deepEqual(status.json().runtime, runtime);
    assert.equal(status.json().controls.restart.enabled, false);
    assert.deepEqual(status.json().mandate, { mode: "LIVE", lifecycle_provider: "pm2", runtime_owner: "pm2" });
    const meta = await app.inject({ method: "GET", url: "/api/meta" });
    assert.deepEqual(meta.json(), { meridianVersion: "2.2.0", dashboardVersion: "2.2.0" });
    const trades = await app.inject({ method: "GET", url: "/api/trades?limit=1" });
    assert.equal(trades.json().total, 1);
    assert.equal(trades.json().items[0].peak_pnl_usd, 2);
    // v2.6.0: the superseded shadow badge is gone from the trade list payload.
    assert.equal("shadow" in trades.json().items[0], false, "the shadow badge must be removed");
    const tradeJson = JSON.stringify(trades.json());
    for (const forbidden of ["shadow_job_id", "analog_evidence", "prediction_intervals", "observations", "feature_scaling"]) {
      assert.equal(tradeJson.includes(forbidden), false, `${forbidden} must not appear in the trade list payload`);
    }
    // v2.4.0: `to` is an inclusive day bound.
    const sameDay = await app.inject({ method: "GET", url: "/api/trades?from=2026-01-01&to=2026-01-01" });
    assert.equal(sameDay.json().total, 1, "a trade recorded on the selected day must be included");
    const openPositions = await app.inject({ method: "GET", url: "/api/positions?open=true" });
    assert.deepEqual(openPositions.json().items.map((item: { position: string }) => item.position), ["open", "legacy"]);
    assert.deepEqual(openPositions.json().items[0], { position: "open", closed: false, amount_sol: 0.5, initial_value_usd: 100, peak_pnl_pct: 8.5, peak_pnl_usd: 8.5, lowest_pnl_pct: -3.25, lowest_pnl_usd: -3.25, total_value_usd: 105, pnl_true_usd: 5, pnl_pct: 5, unclaimed_fees_true_usd: 2, fee_per_tvl_24h: 0.25, live_captured_at: "2026-01-01T00:01:00Z" });
    assert.equal(openPositions.json().items[1].lowest_pnl_pct, 0);
    assert.deepEqual(openPositions.json().summary, {
      total_unrealized_pnl_usd: 5,
      total_peak_unrealized_pnl_usd: 8.5,
      total_lowest_unrealized_pnl_usd: -3.25,
    });
    const screening = await app.inject({ method: "GET", url: "/api/screening" });
    assert.equal(screening.json().items[0].reason_truncated_at_source, true);
    assert.equal(screening.json().items[0].reason_length, 500);
    const detail = await app.inject({ method: "GET", url: `/api/trades/${position}` });
    assert.equal(detail.json().record.close.settlement.status, "authoritative");
    assert.equal(detail.json().productivity, undefined, "retired research join is absent");
    // v2.6.0: the four superseded v2.3.7 shadow endpoints are removed.
    for (const route of [
      "/api/trailing-shadow",
      "/api/insights/summary",
      "/api/insights/trades",
      "/api/post-close-productivity",
      "/api/post-close-productivity/coverage",
      "/api/post-close-shadow",
      "/api/post-close-shadow/coverage",
      `/api/post-close-shadow/${shadowId}`,
      `/api/trades/${position}/shadow`,
    ]) {
      const removed = await app.inject({ method: "GET", url: route });
      assert.equal(removed.statusCode, 404, `${route} should be removed, got ${removed.statusCode}`);
    }
    for (const route of ["/api/pool-memory", "/api/pools", "/api/lessons", "/api/smart-wallets", "/api/wallets", "/api/smart-wallets/refreshes", "/api/reports", "/api/strategies"]) {
      const removed = await app.inject({ method: "GET", url: route });
      assert.equal(removed.statusCode, 404, `${route} should be removed`);
    }
    // The persisted v2.3.7 sidecar must remain readable on disk after removal.
    assert.ok(fs.existsSync(path.join(root, "post-close-shadow/lp-estimator/backtest.json")), "shadow evidence must not be deleted");
    const lifecycle = await app.inject({ method: "POST", url: "/api/lifecycle/restart" });
    assert.equal(lifecycle.statusCode, 403);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
