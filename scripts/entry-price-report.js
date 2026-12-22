import {createReadStream, readdirSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';

const pct = (n,total) => total ? Number((100*n/total).toFixed(2)) : null;

function counters() {
  return {evaluations:0,price_required:0,complete:0,cache_hits:0,first_requests:0,first_complete:0,
    retries:0,recovered:0,fallback_used:0,deferred:0,price_rejections:0,failures:Object.create(null)};
}

// A screening result, repeated pre-sign validation and a deploy are different
// units. Never count a cached observation as a successful provider request.
export async function priceCoverage(lines) {
  const stages = {}, windows = new Set(), comparisons = {};
  let malformed = 0;
  for await (const line of lines) {
    const match = /^\[[^\]]+\] \[(ENTRY_GUARD|ENTRY_PRICE_SHADOW)\] (.*)$/.exec(line);
    if (!match) continue;
    let row;
    try { row = JSON.parse(match[2]); } catch { malformed++; continue; }
    if (!['pool_selection','screening','deploy'].includes(row?.stage)) continue;
    if (match[1] === 'ENTRY_PRICE_SHADOW') {
      for (const key of ['meteora_pool_raw','gmgn_token']) {
        const value = row[key];
        if (!value || !row.shadow_only) continue;
        const stat = comparisons[key] ??= {observations:0,available:0,paired:0,disagreements:0,zeroes:0};
        stat.observations++;
        if (Number.isFinite(value.change_pct)) stat.available++;
        if (value.change_pct === 0) stat.zeroes++;
        if (typeof value.agrees === 'boolean') stat.paired++;
        if (value.agrees === false) stat.disagreements++;
      }
      continue;
    }
    // Legacy logs include ineligible pools and lack attempt counts.
    if (typeof row.guard_price_required !== 'boolean' || !['live','shadow'].includes(row.modes?.[0])) continue;
    const stat = stages[`${row.modes[0]}:${row.stage}`] ??= counters();
    stat.evaluations++;
    if (!row.guard_price_required) continue;
    stat.price_required++;
    windows.add(`${row.pool}:${row.mint}:${row.guard_candle_end}`);
    const complete = row.guard_candle_status === 'complete' && Number.isFinite(row.guard_price_change_30m_pct);
    if (complete) stat.complete++;
    else {
      const reason = row.guard_candle_failure ?? row.guard_candle_status;
      stat.failures[reason] = (stat.failures[reason] ?? 0)+1;
    }
    if (row.guard_candle_cached) stat.cache_hits++;
    if (row.guard_candle_attempts?.length) {
      stat.first_requests++;
      if (row.guard_candle_first_status === 'complete') stat.first_complete++;
      if (row.guard_candle_attempts.length > 1) {
        stat.retries++;
        if (complete) stat.recovered++;
      }
    }
    if (row.guard_candle_fallback_used) stat.fallback_used++;
    if (row.decision === 'defer') stat.deferred++;
    if (row.decision === 'entryRiskGuard' && row.guard_deterioration_hit === true) stat.price_rejections++;
  }
  for (const stat of Object.values(stages)) {
    stat.first_success_pct = pct(stat.first_complete,stat.first_requests);
    stat.retry_recovery_pct = pct(stat.recovered,stat.retries);
    stat.coverage_pct = pct(stat.complete,stat.price_required);
  }
  return {stages,distinct_pool_windows:windows.size,shadow_comparisons:comparisons,malformed};
}

async function* readLogs(paths) {
  for (const path of paths) yield* createInterface({input:createReadStream(path),crlfDelay:Infinity});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) files.push(...readdirSync('logs').filter(f=>/^agent-\d{4}-\d{2}-\d{2}\.log$/.test(f))
    .sort().slice(-2).map(f=>`logs/${f}`));
  console.log(JSON.stringify({files,...await priceCoverage(readLogs(files))},null,2));
}
