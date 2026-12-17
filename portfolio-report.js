const SNAPSHOT_SCHEMA_VERSION = 1;
const MAX_POSITION_SCAN_AGE_MS = 5 * 60_000;

function finiteNonNegative(value, field) {
  if (value == null || value === "" || typeof value === "boolean") {
    throw new Error(`${field} must be a finite non-negative number`);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${field} must be a finite non-negative number`);
  }
  return number;
}

function round(value, decimals = 6) {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function assertCompletePositionScan(scan, wallet, capturedAtMs, { requireExposureIdentity = false } = {}) {
  if (!scan || scan.error || scan.scan_error || scan.complete !== true ||
      scan.partial !== false || scan.scan_complete !== true ||
      scan._wideRangeIncomplete === true) {
    throw new Error("Open-position scan is incomplete");
  }
  if (scan.wallet !== wallet) throw new Error("Position scan wallet does not match active wallet");
  if (!Array.isArray(scan.positions) || !Number.isSafeInteger(scan.total_positions) ||
      scan.total_positions !== scan.positions.length) {
    throw new Error("Open-position scan is malformed");
  }
  const observedAt = Date.parse(scan.source_observed_at ?? scan.observed_at);
  if (!Number.isFinite(observedAt) || observedAt > capturedAtMs + 5_000 || capturedAtMs - observedAt > MAX_POSITION_SCAN_AGE_MS) {
    throw new Error("Open-position scan is stale");
  }

  const positionIds = new Set();
  for (const position of scan.positions) {
    const positionId = typeof position?.position === "string" ? position.position.trim() : "";
    if (!positionId || positionIds.has(positionId)) {
      throw new Error("Open-position scan contains missing or duplicate position identity");
    }
    if (requireExposureIdentity && (
      typeof position?.pool !== "string" || !position.pool.trim() ||
      typeof position?.base_mint !== "string" || !position.base_mint.trim()
    )) {
      throw new Error("Open-position scan contains missing exposure identity");
    }
    positionIds.add(positionId);
  }
}

export function buildPortfolioValuation(walletBalance, positionScan, capturedAt = new Date().toISOString()) {
  const wallet = typeof walletBalance?.wallet === "string" ? walletBalance.wallet.trim() : "";
  if (!wallet || walletBalance?.error) throw new Error(walletBalance?.error || "Wallet balance is unavailable");

  const solPriceUsd = finiteNonNegative(walletBalance.sol_price, "SOL price");
  if (solPriceUsd <= 0) throw new Error("SOL price must be positive");
  const freeSol = finiteNonNegative(walletBalance.sol, "Free SOL");
  const freeWalletUsd = finiteNonNegative(walletBalance.total_usd, "Free wallet USD value");

  if (!Array.isArray(walletBalance.tokens)) throw new Error("Wallet token balances are malformed");
  for (const token of walletBalance.tokens) {
    const balance = finiteNonNegative(token?.balance, `Token ${token?.symbol || token?.mint || "unknown"} balance`);
    if (balance > 0) finiteNonNegative(token?.usd, `Token ${token?.symbol || token?.mint || "unknown"} USD value`);
  }

  const capturedTime = new Date(capturedAt);
  if (!Number.isFinite(capturedTime.getTime())) throw new Error("Snapshot timestamp is invalid");
  assertCompletePositionScan(positionScan, wallet, capturedTime.getTime());

  let positionValueUsd = 0;
  let unclaimedFeesUsd = 0;
  for (const position of positionScan.positions) {
    const positionId = typeof position?.position === "string" ? position.position.trim() : "";
    if (position?.valuation_complete !== true) {
      throw new Error(`Position ${positionId} valuation is incomplete`);
    }
    if (position?.price_missing_raw === true || position?.pnl_inputs_raw?.price_missing === true) {
      throw new Error(`Position ${position?.position || "unknown"} is missing a required token price`);
    }
    positionValueUsd += finiteNonNegative(position?.total_value_true_usd, `Position ${position?.position || "unknown"} value`);
    unclaimedFeesUsd += finiteNonNegative(position?.unclaimed_fees_true_usd, `Position ${position?.position || "unknown"} fees`);
  }

  positionValueUsd = finiteNonNegative(positionValueUsd, "Total position value");
  unclaimedFeesUsd = finiteNonNegative(unclaimedFeesUsd, "Total unclaimed fees");
  const usedValueUsd = finiteNonNegative(positionValueUsd + unclaimedFeesUsd, "Used value");
  const totalValueUsd = finiteNonNegative(freeWalletUsd + usedValueUsd, "Total portfolio value");

  return {
    wallet,
    captured_at: capturedTime.toISOString(),
    sol_price_usd: solPriceUsd,
    free_sol: freeSol,
    free_wallet_usd: freeWalletUsd,
    position_value_usd: positionValueUsd,
    unclaimed_fees_usd: unclaimedFeesUsd,
    used_value_usd: usedValueUsd,
    total_value_usd: totalValueUsd,
    free_sol_equivalent: freeWalletUsd / solPriceUsd,
    used_sol_equivalent: usedValueUsd / solPriceUsd,
    total_sol_equivalent: totalValueUsd / solPriceUsd,
    open_positions: positionScan.positions.length,
  };
}

export function buildPortfolioSnapshot(walletBalance, positionScan, capturedAt = new Date().toISOString()) {
  const valuation = buildPortfolioValuation(walletBalance, positionScan, capturedAt);

  return validatePortfolioSnapshot({
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    ...valuation,
    sol_price_usd: round(valuation.sol_price_usd),
    free_sol: round(valuation.free_sol, 9),
    free_wallet_usd: round(valuation.free_wallet_usd),
    position_value_usd: round(valuation.position_value_usd),
    unclaimed_fees_usd: round(valuation.unclaimed_fees_usd),
    used_value_usd: round(valuation.used_value_usd),
    total_value_usd: round(valuation.total_value_usd),
    free_sol_equivalent: round(valuation.free_sol_equivalent, 9),
    used_sol_equivalent: round(valuation.used_sol_equivalent, 9),
    total_sol_equivalent: round(valuation.total_sol_equivalent, 9),
  });
}

// For reporting only. Never feed a subtotal back into wallet valuation, sizing,
// daily limits or the last complete comparison baseline.
export function partialPortfolioReport(balance, scan, capturedAt = Date.now()) {
  const wallet = balance?.wallet?.trim();
  if (!wallet || balance.error || !Array.isArray(balance.tokens)) throw Error('Wallet balance unavailable');
  assertCompletePositionScan(scan, wallet, capturedAt);
  const sol = finiteNonNegative(balance.sol, 'Free SOL');
  const priced = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const solPriced = priced(balance.sol_price) && balance.sol_price > 0;
  let missingTokens = 0, missingPositions = 0, known = 0;
  // getWalletBalances includes the free SOL row in tokens.
  for (const token of balance.tokens) {
    const held = finiteNonNegative(token.balance, 'Token balance') > 0 || /^[1-9]\d*$/.test(token.raw_amount);
    if (!held) continue;
    if (!priced(token.usd)) missingTokens++;
    else known += token.usd;
  }
  for (const p of scan.positions) {
    if (p.valuation_complete !== true || p.price_missing_raw || p.pnl_inputs_raw?.price_missing ||
        !priced(p.total_value_true_usd) || !priced(p.unclaimed_fees_true_usd)) missingPositions++;
    else known += p.total_value_true_usd + p.unclaimed_fees_true_usd;
  }
  if (!missingTokens && !missingPositions && solPriced) return null;
  return [
    '<b>Daily Wallet Report — PARTIAL VALUATION</b>',
    `Liquid SOL: ${sol.toFixed(6)} SOL`,
    `SOL price: ${solPriced ? '$' + balance.sol_price.toFixed(2) : 'unavailable'}`,
    `Open positions: ${scan.positions.length}`,
    `Priced balances and LP fees only: $${finiteNonNegative(known, 'Subtotal').toFixed(2)}`,
    `Excluded: ${missingTokens} unpriced wallet balances and ${missingPositions} unpriced positions.`,
    'Portfolio total and change unavailable. Last complete baseline retained.',
  ].join('\n');
}

export function validatePortfolioSnapshot(snapshot) {
  if (!snapshot || snapshot.schema_version !== SNAPSHOT_SCHEMA_VERSION) return null;
  const wallet = typeof snapshot.wallet === "string" ? snapshot.wallet.trim() : "";
  const capturedAt = new Date(snapshot.captured_at);
  if (!wallet || !Number.isFinite(capturedAt.getTime()) || !Number.isSafeInteger(snapshot.open_positions) || snapshot.open_positions < 0) return null;

  const numericFields = [
    "sol_price_usd", "free_sol", "free_wallet_usd", "position_value_usd",
    "unclaimed_fees_usd", "used_value_usd", "total_value_usd",
    "free_sol_equivalent", "used_sol_equivalent", "total_sol_equivalent",
  ];
  for (const field of numericFields) {
    if (snapshot[field] == null || typeof snapshot[field] === "boolean" ||
        !Number.isFinite(Number(snapshot[field])) || Number(snapshot[field]) < 0) return null;
  }
  if (Number(snapshot.sol_price_usd) <= 0) return null;

  const approximatelyEqual = (left, right) => Math.abs(left - right) <= 0.00001;
  const positionValue = Number(snapshot.position_value_usd);
  const unclaimedFees = Number(snapshot.unclaimed_fees_usd);
  const freeValue = Number(snapshot.free_wallet_usd);
  const usedValue = Number(snapshot.used_value_usd);
  const totalValue = Number(snapshot.total_value_usd);
  const solPrice = Number(snapshot.sol_price_usd);
  if (!approximatelyEqual(usedValue, positionValue + unclaimedFees) ||
      !approximatelyEqual(totalValue, freeValue + usedValue) ||
      !approximatelyEqual(Number(snapshot.free_sol_equivalent), freeValue / solPrice) ||
      !approximatelyEqual(Number(snapshot.used_sol_equivalent), usedValue / solPrice) ||
      !approximatelyEqual(Number(snapshot.total_sol_equivalent), totalValue / solPrice)) return null;

  return {
    ...snapshot,
    wallet,
    captured_at: capturedAt.toISOString(),
    ...Object.fromEntries(numericFields.map((field) => [field, Number(snapshot[field])])),
  };
}

export function calculatePortfolioDelta(current, previous) {
  const validCurrent = validatePortfolioSnapshot(current);
  const validPrevious = validatePortfolioSnapshot(previous);
  if (!validCurrent || !validPrevious || validPrevious.wallet !== validCurrent.wallet) return null;
  const previousTime = new Date(validPrevious.captured_at).getTime();
  const currentTime = new Date(validCurrent.captured_at).getTime();
  if (!Number.isFinite(previousTime) || !Number.isFinite(currentTime) || currentTime <= previousTime) return null;

  const calculate = (currentValue, previousValue) => {
    const absolute = currentValue - previousValue;
    return {
      absolute: round(absolute, 9),
      percent: previousValue > 0 ? round((absolute / previousValue) * 100, 4) : null,
    };
  };

  return {
    usd: calculate(validCurrent.total_value_usd, validPrevious.total_value_usd),
    sol: calculate(validCurrent.total_sol_equivalent, validPrevious.total_sol_equivalent),
    sol_price: calculate(validCurrent.sol_price_usd, validPrevious.sol_price_usd),
    elapsed_ms: currentTime - previousTime,
  };
}

function signed(value, decimals, suffix = "") {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(decimals)}${suffix}`;
}

function percent(value) {
  return value == null ? "N/A" : signed(value, 2, "%");
}

function elapsed(ms) {
  const hours = ms / 3_600_000;
  return hours < 48 ? `${hours.toFixed(1)}h` : `${(hours / 24).toFixed(1)}d`;
}

export function formatPortfolioReport(snapshot, previous = null) {
  snapshot = validatePortfolioSnapshot(snapshot);
  if (!snapshot) throw new Error("Current portfolio snapshot is invalid");
  const delta = calculatePortfolioDelta(snapshot, previous);
  const timestamp = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(snapshot.captured_at));
  const wallet = `${snapshot.wallet.slice(0, 6)}...${snapshot.wallet.slice(-6)}`;
  const lines = [
    "<b>Daily Wallet Report</b>",
    `${timestamp} GMT+7`,
    `<code>${wallet}</code>`,
    "",
    "<b>Balance</b>",
    `Free wallet: <b>$${snapshot.free_wallet_usd.toFixed(2)}</b> (${snapshot.free_sol_equivalent.toFixed(4)} SOL-eq)`,
    `Liquid SOL: ${snapshot.free_sol.toFixed(6)} SOL`,
    `LP balances: $${snapshot.position_value_usd.toFixed(2)} (${(snapshot.position_value_usd / snapshot.sol_price_usd).toFixed(4)} SOL-eq)`,
    `Unclaimed fees: $${snapshot.unclaimed_fees_usd.toFixed(2)} (${(snapshot.unclaimed_fees_usd / snapshot.sol_price_usd).toFixed(4)} SOL-eq)`,
    `Used in LP: <b>$${snapshot.used_value_usd.toFixed(2)}</b> (${snapshot.used_sol_equivalent.toFixed(4)} SOL-eq)`,
    `Estimated total: <b>$${snapshot.total_value_usd.toFixed(2)}</b> (${snapshot.total_sol_equivalent.toFixed(4)} SOL-eq)`,
    `Open positions: ${snapshot.open_positions}`,
    "",
    "<b>Since Previous Report</b>",
  ];

  if (delta) {
    lines.push(
      `Portfolio USD: <b>${signed(delta.usd.absolute, 2, " USD")}</b> (${percent(delta.usd.percent)})`,
      `Portfolio SOL-eq: <b>${signed(delta.sol.absolute, 4, " SOL")}</b> (${percent(delta.sol.percent)})`,
      `SOL price: $${snapshot.sol_price_usd.toFixed(2)} (${signed(delta.sol_price.absolute, 2, " USD")}, ${percent(delta.sol_price.percent)})`,
      `Comparison period: ${elapsed(delta.elapsed_ms)}`,
    );
  } else {
    lines.push(
      "Baseline created; no previous report is available for this wallet.",
      `SOL price: $${snapshot.sol_price_usd.toFixed(2)}`,
    );
  }

  lines.push("", "<i>Portfolio change includes wallet deposits and withdrawals; it is not trading-only realized PnL.</i>");
  return lines.join("\n");
}
