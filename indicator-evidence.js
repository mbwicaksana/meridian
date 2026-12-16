export function indicatorNumber(value) {
  return (typeof value === "number" || typeof value === "string" && value.trim() !== "") && Number.isFinite(Number(value)) ? Number(value) : null;
}
export function validateIndicatorEvidence(payload) {
  const x = payload?.latest;
  const close = indicatorNumber(x?.candle?.close), rsi = indicatorNumber(x?.rsi?.value);
  const lower = indicatorNumber(x?.bollinger?.lower), middle = indicatorNumber(x?.bollinger?.middle), upper = indicatorNumber(x?.bollinger?.upper);
  const st = indicatorNumber(x?.supertrend?.value);
  const fields = [
    ["candle.close", x?.candle?.close, close, close > 0],
    ["rsi.value", x?.rsi?.value, rsi, rsi >= 0 && rsi <= 100],
    ["bollinger.lower", x?.bollinger?.lower, lower, true],
    ["bollinger.middle", x?.bollinger?.middle, middle, true],
    ["bollinger.upper", x?.bollinger?.upper, upper, true],
    ["supertrend.value", x?.supertrend?.value, st, st > 0],
  ];
  for (const [field, raw, value, valid] of fields) {
    if (value === null || !valid) {
      const missing = raw == null || typeof raw === "string" && raw.trim() === "";
      const error = new Error(`Indicator ${missing ? "missing" : "invalid"} field: ${field}`);
      error.code = missing ? "INDICATOR_FIELD_MISSING" : "INDICATOR_FIELD_INVALID";
      throw error;
    }
  }
  // Bands are statistical bounds, not traded prices; negative lower bands are valid.
  const invalid = lower > middle || middle > upper ? "bollinger.order"
    : !["bullish", "bearish"].includes(x?.supertrend?.direction) ? "supertrend.direction"
      : [x?.states?.supertrendBreakUp, x?.states?.supertrendBreakDown].some(v => v != null && typeof v !== "boolean") ? "states.supertrendBreak" : null;
  if (invalid) {
    const error = new Error(`Indicator invalid field: ${invalid}`);
    error.code = "INDICATOR_FIELD_INVALID";
    throw error;
  }
  return payload;
}

export function indicatorFailureReason(error) {
  if (error?.code === 'INDICATOR_CONFIG_INVALID') return 'Invalid Bollinger configuration';
  if (error?.code === 'INDICATOR_HISTORY_SHORT' && Number.isInteger(error.available) && Number.isInteger(error.required)) {
    return `Insufficient contiguous closed candles: ${error.available}/${error.required}`;
  }
  if (["INDICATOR_FIELD_MISSING", "INDICATOR_FIELD_INVALID"].includes(error?.code)) return error.message;
  if (error?.name === "TimeoutError") return "Indicator request timed out";
  if (error?.name === "AbortError") return "Indicator request cancelled";
  if (error?.code === "INDICATOR_HTTP_ERROR") return `Indicator API HTTP ${error.status}`;
  if (error?.code === "INDICATOR_RESPONSE_INVALID") return "Indicator API returned invalid JSON";
  return "Indicator request failed";
}
