import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TRADE_HISTORY_PATH } from '../trade-history.js';
import { VOLUME_METRICS, verdictKey } from '../volume-shadow.js';

// Analysis bands only. Nothing in the trading engine imports this report.
const bands = {
  token_volume_mcap_pct_5m: [0.5, 1, 2, 5, 10],
  token_volume_mcap_pct_30m: [1, 5, 10, 20, 50],
  pool_token_volume_share_pct_30m: [1, 5, 10, 25, 50],
};

const rounded = n => Number.isFinite(n) ? Number(n.toFixed(4)) : null;
function mean(rows, field) {
  const vals = rows.map(row => row[field]).filter(Number.isFinite);
  return rounded(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function stats(rows) {
  const count = code => rows.filter(x => x.outcome === code).length;
  const gains = rows.reduce((s, row) => s + Math.max(row.pnl, 0), 0);
  const losses = rows.reduce((s, row) => s + Math.max(-row.pnl, 0), 0);
  return {
    trades: rows.length, mints: new Set(rows.map(x => x.mint)).size,
    low_yield: count('LOW_YIELD'), low_yield_pct: rounded(count('LOW_YIELD') / rows.length * 100),
    stop_loss: count('STOP_LOSS'), stop_loss_pct: rounded(count('STOP_LOSS') / rows.length * 100),
    avg_pnl_pct: mean(rows, 'pnl'), profit_factor: rounded(gains / losses),
    avg_fee_tvl_24h_pct: mean(rows, 'fee'), avg_minutes: mean(rows, 'minutes'),
  };
}

export function volumeShadowReport(records) {
  const rows = [], statuses = {}, seen = new Set();
  let excluded = 0;
  for (const { position, market, deploy, close } of records) {
    const snap = deploy?.filter_snapshot;
    const o = snap?.observed;
    if (!o?.volume_shadow_status || !position || seen.has(position)) continue;
    seen.add(position);
    statuses[o.volume_shadow_status] = (statuses[o.volume_shadow_status] || 0) + 1;
    const result = close?.settlement;
    if (!market?.base_mint || snap.base_mint !== market.base_mint || snap.pool !== market.pool ||
        result?.status !== 'authoritative' || !Number.isFinite(result.settled_pnl_pct)) {
      excluded++;
      continue;
    }
    rows.push({ o, policy:snap.thresholds?.screening?.volumeRatioPolicy, mint: market.base_mint, outcome: close.outcome_code, pnl: result.settled_pnl_pct,
      minutes: result.minutes_held, fee: close.fee_per_tvl_24h });
  }
  const metrics = {};
  for (const [key, cuts] of Object.entries(bands)) {
    const name = Object.keys(VOLUME_METRICS).find(n => VOLUME_METRICS[n] === key);
    const enabled = rows.filter(row => row.policy?.[name]?.mode !== 'off');
    const valid = enabled.filter(({o}) => Number.isFinite(o[key]) && o[key] >= 0 &&
      (!key.endsWith('_30m') || o.token_volume_30m_candles === 30) &&
      (key !== 'pool_token_volume_share_pct_30m' || (o[key] <= 100 && o.pool_volume_timeframe === '30m')));
    const groups = new Map();
    for (const row of valid) {
      const rule = row.policy?.[name];
      const reject = row.o[verdictKey(name)];
      if (rule?.mode !== 'shadow' || typeof reject !== 'boolean') continue;
      const id = JSON.stringify([rule.minPct, rule.maxPct]);
      if (!groups.has(id)) groups.set(id, {rule, pass:[], reject:[]});
      groups.get(id)[reject ? 'reject' : 'pass'].push(row);
    }
    metrics[key] = { valid: valid.length, off:rows.length-enabled.length, missing_or_invalid: enabled.length - valid.length,
      shadow_comparisons: [...groups.values()].map(({rule, pass, reject}) => ({...rule, would_pass:stats(pass), would_reject:stats(reject)})),
      bands: [0, ...cuts].map((min, i) => {
        const max = cuts[i] ?? Infinity;
        const slice = valid.filter(({o}) => o[key] >= min && o[key] < max);
        return { range: Number.isFinite(max) ? `${min}–<${max}%` : `≥${min}%`, ...stats(slice) };
      }).filter(row => row.trades > 0) };
  }
  return { shadow_positions: seen.size, statuses, excluded, settled: stats(rows), metrics };
}

function* readRecords() {
  const read = file => JSON.parse(fs.readFileSync(path.join(TRADE_HISTORY_PATH, file), 'utf8'));
  for (const trade of read('index.json').trades) {
    const record = read(trade.json_file);
    if (record.position !== trade.position) throw Error('Trade history position mismatch');
    yield record;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = volumeShadowReport(readRecords());
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('Volume shadow | Closed positions:', result.shadow_positions, '| Excluded:', result.excluded, result.statuses);
    if (!result.shadow_positions) console.log('No closed positions with shadow data yet.');
    else {
      console.table([result.settled]);
      for (const [key, summary] of Object.entries(result.metrics)) {
        console.log(`${key} | valid: ${summary.valid} | off: ${summary.off} | missing or invalid: ${summary.missing_or_invalid}`);
        if (summary.valid) console.table(summary.bands);
        for (const group of summary.shadow_comparisons) {
          console.log(`Shadow min=${group.minPct ?? 'none'} max=${group.maxPct ?? 'none'} (%)`);
          console.table({would_pass:group.would_pass, would_reject:group.would_reject});
        }
      }
    }
  }
}
