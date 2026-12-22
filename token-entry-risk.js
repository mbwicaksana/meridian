// Shared by the shortlist and the last fresh check before signing.
export function tokenEntryBlock(policy, gmgn, ratio, risk) {
  const block = (block_code, reason) => ({ status: 'blocked', block_code, reason });
  if ([policy.okxFilterEnabled, policy.requireOkxRiskCheck, policy.blockOkxRugpull].some(v => v != null && typeof v !== 'boolean')) {
    return block('invalid_risk_policy', 'Invalid OKX risk policy');
  }
  if (policy.okxFilterEnabled !== false) {
    if (risk?.is_wash === true) return block('okx_wash', 'wash trading flagged');
    if (policy.blockOkxRugpull && risk?.is_rugpull === true) return block('okx_rugpull', 'liquidity removal flagged');
    if (policy.requireOkxRiskCheck && risk?.risk_checked !== true) return block('okx_unavailable', 'Required OKX risk check unavailable');
  }
  const limits = [policy.athFilterPct, policy.source === 'gmgn' ? gmgn?.athFilterPct : null].filter(n => n != null);
  if (limits.some(n => !Number.isFinite(n) || n < -100 || n > 0)) return block('invalid_ath_policy', 'Invalid ATH limit');
  if (limits.length) {
    if (!Number.isFinite(ratio) || ratio <= 0) return block('ath_unavailable', 'ATH evidence unavailable');
    const max = 100 + Math.min(...limits);
    if (ratio > max) return block('ath_exceeded', `price ${ratio.toFixed(3)}% of ATH > max ${max}%`);
  }
  return null;
}
