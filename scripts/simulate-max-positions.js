#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_INDEX = path.join(ROOT, "trade-history/index.json");
const INITIAL_CAPITAL_USD = 1_000;

function finite(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, digits = 4) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function summarize(rows) {
  const pnl = rows.map((row) => row.pnlUsd).filter(Number.isFinite);
  return {
    trades: rows.length,
    total_pnl_usd: round(pnl.reduce((sum, value) => sum + value, 0)),
    mean_pnl_usd: round(pnl.length ? pnl.reduce((sum, value) => sum + value, 0) / pnl.length : null),
    win_rate_pct: round(pnl.length ? pnl.filter((value) => value > 0).length / pnl.length * 100 : null, 2),
  };
}

export function loadTradeOpportunities(indexPath = DEFAULT_INDEX) {
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const historyRoot = path.dirname(indexPath);
  return index.trades.map((entry) => {
    const record = JSON.parse(fs.readFileSync(path.join(historyRoot, entry.json_file), "utf8"));
    return {
      position: entry.position,
      pair: entry.pair,
      start: Date.parse(record.deploy?.deployed_at),
      end: Date.parse(record.close?.recorded_at),
      pnlUsd: finite(record.close?.settlement?.settled_pnl_usd),
      pnlPct: finite(record.close?.settlement?.settled_pnl_pct),
      initialValueUsd: finite(record.close?.settlement?.initial_value_usd),
      amountSol: finite(record.deploy?.amount_sol),
      feeActiveTvlRatio: finite(record.deploy?.fee_tvl_ratio),
      volatility: finite(record.deploy?.volatility),
      outcome: entry.outcome_code,
    };
  }).filter((row) => Number.isFinite(row.start) && Number.isFinite(row.end) && row.end >= row.start && row.pnlPct != null)
    .sort((a, b) => a.start - b.start || a.end - b.end || a.position.localeCompare(b.position));
}

function releaseClosed(active, at) {
  const closed = [];
  const remaining = [];
  for (const position of active) (position.end <= at ? closed : remaining).push(position);
  closed.sort((a, b) => a.end - b.end || a.position.localeCompare(b.position));
  return { closed, remaining };
}

export function simulateCapacity(rows, maxPositions) {
  let active = [];
  const accepted = [];
  const skipped = [];
  const acceptedActiveCounts = {};
  for (const row of rows) {
    active = releaseClosed(active, row.start).remaining;
    if (active.length >= maxPositions) {
      skipped.push({ ...row, blockedAtActiveCount: active.length });
      continue;
    }
    acceptedActiveCounts[active.length] = (acceptedActiveCounts[active.length] ?? 0) + 1;
    accepted.push(row);
    active.push(row);
  }
  return {
    max_positions: maxPositions,
    accepted: summarize(accepted),
    skipped: summarize(skipped),
    accepted_active_count_distribution: acceptedActiveCounts,
    acceptedRows: accepted,
    skippedRows: skipped,
  };
}

export function simulateEqualAllocation(rows, maxPositions, initialCapitalUsd = INITIAL_CAPITAL_USD) {
  let cash = initialCapitalUsd;
  let active = [];
  let realizedEquity = initialCapitalUsd;
  let peakRealizedEquity = initialCapitalUsd;
  let maxRealizedDrawdownUsd = 0;
  let maxRealizedDrawdownPct = 0;
  const accepted = [];
  const skipped = [];
  const release = (at) => {
    const result = releaseClosed(active, at);
    active = result.remaining;
    for (const position of result.closed) {
      const returned = position.allocatedUsd * (1 + position.pnlPct / 100);
      cash += returned;
      position.realizedPnlUsd = returned - position.allocatedUsd;
      realizedEquity += position.realizedPnlUsd;
      peakRealizedEquity = Math.max(peakRealizedEquity, realizedEquity);
      const drawdownUsd = peakRealizedEquity - realizedEquity;
      const drawdownPct = peakRealizedEquity > 0 ? drawdownUsd / peakRealizedEquity * 100 : 0;
      maxRealizedDrawdownUsd = Math.max(maxRealizedDrawdownUsd, drawdownUsd);
      maxRealizedDrawdownPct = Math.max(maxRealizedDrawdownPct, drawdownPct);
    }
  };
  for (const row of rows) {
    release(row.start);
    if (active.length >= maxPositions) {
      skipped.push(row);
      continue;
    }
    const remainingSlots = maxPositions - active.length;
    const allocatedUsd = cash / remainingSlots;
    if (!(allocatedUsd > 0)) {
      skipped.push(row);
      continue;
    }
    cash -= allocatedUsd;
    const position = { ...row, allocatedUsd, realizedPnlUsd: null };
    accepted.push(position);
    active.push(position);
  }
  release(Infinity);
  const finalCapitalUsd = cash;
  return {
    max_positions: maxPositions,
    initial_capital_usd: initialCapitalUsd,
    final_capital_usd: round(finalCapitalUsd),
    profit_usd: round(finalCapitalUsd - initialCapitalUsd),
    return_pct: round((finalCapitalUsd / initialCapitalUsd - 1) * 100),
    accepted_trades: accepted.length,
    skipped_trades: skipped.length,
    simulated_win_rate_pct: round(accepted.length ? accepted.filter((row) => row.realizedPnlUsd > 0).length / accepted.length * 100 : null, 2),
    largest_simulated_win_usd: round(Math.max(...accepted.map((row) => row.realizedPnlUsd), 0)),
    largest_simulated_loss_usd: round(Math.min(...accepted.map((row) => row.realizedPnlUsd), 0)),
    max_realized_drawdown_usd: round(maxRealizedDrawdownUsd),
    max_realized_drawdown_pct: round(maxRealizedDrawdownPct),
    acceptedRows: accepted,
    skippedRows: skipped,
  };
}

export function generateMaxPositionsReport({ indexPath = DEFAULT_INDEX } = {}) {
  const rows = loadTradeOpportunities(indexPath);
  const cohorts = {
    all_history: rows,
    current_entry_proxy: rows.filter((row) => row.feeActiveTvlRatio != null && row.feeActiveTvlRatio >= 0.4 && row.volatility != null && row.volatility >= 2),
  };
  const output = {};
  for (const [name, cohort] of Object.entries(cohorts)) {
    const capacity2 = simulateCapacity(cohort, 2);
    const capacity3 = simulateCapacity(cohort, 3);
    const capacity4 = simulateCapacity(cohort, 4);
    const allocation2 = simulateEqualAllocation(cohort, 2);
    const allocation3 = simulateEqualAllocation(cohort, 3);
    const allocation4 = simulateEqualAllocation(cohort, 4);
    const max2Accepted = new Set(capacity2.acceptedRows.map((entry) => entry.position));
    const marginalThirdSlot = capacity3.acceptedRows.filter((row) => !max2Accepted.has(row.position));
    const marginalFourthSlot = capacity4.acceptedRows.filter((row) => !new Set(capacity3.acceptedRows.map((entry) => entry.position)).has(row.position));
    output[name] = {
      opportunities: cohort.length,
      coverage: {
        first_deploy_at: cohort[0] ? new Date(cohort[0].start).toISOString() : null,
        last_close_at: cohort.length ? new Date(Math.max(...cohort.map((row) => row.end))).toISOString() : null,
      },
      capacity_only: {
        max_2: { ...capacity2, acceptedRows: undefined, skippedRows: undefined },
        max_3: { ...capacity3, acceptedRows: undefined, skippedRows: undefined },
        max_4: { ...capacity4, acceptedRows: undefined, skippedRows: undefined },
        marginal_third_slot: summarize(marginalThirdSlot),
        marginal_third_slot_trades: marginalThirdSlot.map((row) => ({ pair: row.pair, pnl_usd: round(row.pnlUsd), pnl_pct: round(row.pnlPct), outcome: row.outcome })),
        marginal_fourth_slot: summarize(marginalFourthSlot),
        marginal_fourth_slot_trades: marginalFourthSlot.map((row) => ({ pair: row.pair, pnl_usd: round(row.pnlUsd), pnl_pct: round(row.pnlPct), outcome: row.outcome })),
      },
      equal_allocation_per_1000_usd: {
        max_2: { ...allocation2, acceptedRows: undefined, skippedRows: undefined },
        max_3: { ...allocation3, acceptedRows: undefined, skippedRows: undefined },
        max_4: { ...allocation4, acceptedRows: undefined, skippedRows: undefined },
        max_2_minus_max_3_profit_usd: round(allocation2.profit_usd - allocation3.profit_usd),
        max_4_minus_max_3_profit_usd: round(allocation4.profit_usd - allocation3.profit_usd),
      },
    };
  }
  return {
    schema_version: "max-positions-comparison-v1",
    generated_at: new Date().toISOString(),
    methodology: {
      capacity_only: "Replay historical deploy/close intervals and reject an opportunity when active accepted positions equal the configured maximum; preserve historical settlement dollars.",
      equal_allocation: "Start each policy with $1,000 cash; at each accepted deploy allocate cash divided by remaining slots, then return allocated capital plus historical settled PnL percentage at the historical close.",
      limitations: [
        "Skipped positions do not create replacement opportunities.",
        "Historical entry/exit paths and PnL percentages are held fixed after policy divergence.",
        "Fees, slippage, SOL/USD conversion, and cent-floor sizing are represented only through historical settled PnL percentages.",
        "The current_entry_proxy applies only fee/active-TVL >=0.4 and volatility >=2 because those fields are consistently available in trade records.",
      ],
    },
    cohorts: output,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(JSON.stringify(generateMaxPositionsReport(), null, 2));
}
