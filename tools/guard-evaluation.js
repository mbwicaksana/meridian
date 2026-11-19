import { computeBelowMovePct, computeTokenInventoryPct, isReliableObservation } from "./continuing-deterioration.js";

export function buildGuardEvaluation({ position, adapted, before, after, outcome, guardConfig, stopLossPct, caller, evaluatedAt }) {
  const observation = adapted?.ok ? adapted.observation : null;
  const reliable = !!observation && isReliableObservation(observation, {
    requireSourceIdentity: true, tickId: observation.source_observation_id,
    observationTs: observation.source_observed_at, now: evaluatedAt, maxAgeMs: 15000,
  });
  const keys = ["continuingDeteriorationMode", "farBelowWatchMovePct", "farBelowMinTokenInventoryPct",
    "farBelowConfirmTicks", "farBelowFastWindowMinutes", "farBelowFastAdditionalMovePctPoints",
    "farBelowFastPnlDropPctPoints", "farBelowSustainedWindowMinutes", "farBelowSustainedAdditionalMovePctPoints",
    "farBelowSustainedPnlDropPctPoints", "farBelowMeaningfulRecoveryPctPoints"];
  const effective = Object.fromEntries(keys.map(key => [key, guardConfig?.[key] ?? null]));
  return {
    type: "guard_evaluation", schema_version: 1, shadow_only: true,
    evaluated_at: new Date(evaluatedAt).toISOString(), position: position.position,
    caller, config: effective, config_revision: JSON.stringify(effective),
    observation_status: !adapted?.ok ? "rejected" : reliable ? "accepted" : "rejected",
    invalid_fields: adapted?.missing_or_invalid_fields || [],
    reason: outcome?.reason || outcome?.block_code || (!adapted?.ok ? "invalid_production_observation"
      : !reliable ? "unreliable_or_stale_observation" : "no_watch_or_exit_condition"),
    block_code: outcome?.block_code ?? null, reset_reason: outcome?.reset_reason ?? null,
    source_observation_id: observation?.source_observation_id ?? null,
    source_observed_at: observation?.source_observed_at ?? null,
    scan_id: observation?.scan_id ?? null,
    observation_age_ms: observation ? evaluatedAt - Date.parse(observation.source_observed_at) : null,
    below_move_pct: observation ? computeBelowMovePct(observation.active_bin, observation.lower_bin, observation.bin_step) : null,
    token_inventory_pct: observation ? computeTokenInventoryPct(observation) : null,
    watch_before: before?.far_below_state ?? null, watch_after: after?.far_below_state ?? null,
    confirmation_count: after?.far_below_boundary_confirm_count ?? null,
    branch_confirmation_count: after?.far_below_baseline_adverse_update_count ?? null,
    decision: outcome?.decision ?? null,
    hypothetical_exit: !!outcome?.hypothetical_action,
    branch: outcome?.hypothetical_action?.branch ?? null,
    stop_loss_pct: stopLossPct,
    sl_threshold_met: reliable ? observation.pnl_pct <= stopLossPct : null,
    sl_confirmation: "not_evaluated_by_shadow_telemetry",
    pnl_pct: observation?.pnl_pct ?? null,
    state_result: outcome?.state_result ?? "exception",
  };
}
