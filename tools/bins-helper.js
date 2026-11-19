const MIN_TARGET_COVERAGE_PCT = 30;
const MAX_TARGET_COVERAGE_PCT = 50;

export function computeBinsBelow(volatility, binStep, minBins, maxBins, minVolatility, maxVolatility, extraBinsByStep = {}) {
  if (!extraBinsByStep || typeof extraBinsByStep !== "object" || Array.isArray(extraBinsByStep)
    || Object.entries(extraBinsByStep).some(([key, value]) => !/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key)) || !Number.isSafeInteger(value) || value < 0)) {
    throw new Error("autoBinsExtraBelowByStep must map positive integer bin steps to nonnegative integer offsets.");
  }
  const values = [volatility, binStep, minBins, maxBins, minVolatility, maxVolatility].map(Number);
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error("Auto bins require finite volatility, bin step, and configured bounds.");
  }

  const [v, step, min, max, minVol, maxVol] = values;
  if (v <= 0 || step <= 0 || min <= 0 || max < min || minVol <= 0 || maxVol <= minVol) {
    throw new Error("Auto bins require positive, ordered volatility and bin bounds.");
  }

  const normalizedVolatility = Math.min(1, Math.max(0, (v - minVol) / (maxVol - minVol)));
  const targetCoveragePct = MIN_TARGET_COVERAGE_PCT
    + normalizedVolatility * (MAX_TARGET_COVERAGE_PCT - MIN_TARGET_COVERAGE_PCT);
  const requiredBins = Math.ceil(
    -Math.log1p(-targetCoveragePct / 100) / Math.log1p(step / 10_000),
  );

  const result = Math.min(max, Math.max(min, requiredBins)) + (extraBinsByStep[String(step)] ?? 0);
  if (!Number.isSafeInteger(result)) throw new Error("Automatic bin range exceeds safe integer bounds.");
  return result;
}
