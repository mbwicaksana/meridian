function finiteNumber(value) {
  try {
    if (value == null || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    return null;
  }
}

function safeInteger(value) {
  const number = finiteNumber(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function computeRangeSignature(pos) {
  const lower = safeInteger(pos?.lower_bin);
  const upper = safeInteger(pos?.upper_bin);
  const step = finiteNumber(pos?.bin_step);
  if (lower == null || upper == null || lower > upper || step == null || step <= 0) return null;
  return `${lower}:${upper}:${step}`;
}

export function computeObservationFingerprint(pos) {
  try {
    const values = [
      safeInteger(pos?.active_bin),
      safeInteger(pos?.lower_bin),
      safeInteger(pos?.upper_bin),
      finiteNumber(pos?.bin_step),
      finiteNumber(pos?.token_price_usd ?? pos?.price_x_usd_raw ?? pos?.pnl_inputs_raw?.price_x_usd),
      finiteNumber(pos?.sol_price_usd ?? pos?.sol_usd_raw ?? pos?.pnl_inputs_raw?.sol_usd),
      finiteNumber(pos?.token_amount ?? pos?.pnl_inputs_raw?.x_human),
      finiteNumber(pos?.sol_amount ?? pos?.pnl_inputs_raw?.y_human),
      finiteNumber(pos?.pnl_pct),
      finiteNumber(pos?.pnl_usd ?? pos?.pnl_true_usd),
      pos?.pnl_pct_suspicious,
      pos?.price_missing ?? pos?.price_missing_raw,
      pos?.deposits_missing ?? pos?.deposits_missing_raw,
    ];
    if (values.slice(0, 9).some((value) => value == null)) return null;
    if (values.slice(10).some((value) => typeof value !== "boolean")) return null;
    return JSON.stringify(values);
  } catch {
    return null;
  }
}
