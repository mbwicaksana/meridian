export const DEPLOY_FAILURE_CLASSES = Object.freeze({
  NONE: "none",
  LOCAL_CORRECTABLE: "local_correctable",
  CONFIRMATION_PENDING: "confirmation_pending",
  PERMANENT: "permanent",
  TRANSIENT: "transient",
});

const TRANSIENT_BLOCK_CODES = new Set([
  "entry_lock_busy",
  "exposure_reconciliation_required",
  "position_scan_incomplete",
  "wallet_balance_invalid",
]);

export function classifyDeployResult(result, success = false) {
  if (success && result?.success !== false && !result?.error && !result?.blocked) {
    return {
      class: DEPLOY_FAILURE_CLASSES.NONE,
      same_pool_retry_allowed: false,
      next_candidate_allowed: false,
      stop_deploy_session: false,
    };
  }
  if (result?.retryable_same_pool === true) {
    return {
      class: DEPLOY_FAILURE_CLASSES.LOCAL_CORRECTABLE,
      same_pool_retry_allowed: true,
      next_candidate_allowed: false,
      stop_deploy_session: false,
    };
  }
  if (result?.ambiguous === true || result?.partial === true || result?.block_code === "finalized_position_pending") {
    return {
      class: DEPLOY_FAILURE_CLASSES.CONFIRMATION_PENDING,
      same_pool_retry_allowed: false,
      next_candidate_allowed: false,
      stop_deploy_session: true,
    };
  }
  const blockCode = typeof result?.block_code === "string" ? result.block_code : null;
  const transient = result?.transient === true || (blockCode && TRANSIENT_BLOCK_CODES.has(blockCode));
  return {
    class: result?.blocked === true && !transient ? DEPLOY_FAILURE_CLASSES.PERMANENT : DEPLOY_FAILURE_CLASSES.TRANSIENT,
    same_pool_retry_allowed: false,
    next_candidate_allowed: true,
    stop_deploy_session: false,
  };
}

export function applyDeploySessionResult(state, result, success = false) {
  const classification = classifyDeployResult(result, success);
  return {
    classification,
    deploy_attempt_count: Number(state?.deploy_attempt_count || 0) + (classification.same_pool_retry_allowed ? 0 : 1),
    deploy_session_stopped: state?.deploy_session_stopped === true || classification.stop_deploy_session,
    lock_pool: !classification.same_pool_retry_allowed,
  };
}
