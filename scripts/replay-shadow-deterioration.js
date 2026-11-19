import fs from 'node:fs';
import vm from 'node:vm';
import * as guard from '../tools/continuing-deterioration.js';
import { FAR_BELOW_STATE_DEFAULTS } from '../state.js';
import { config } from '../config.js';
import { buildGuardEvaluation } from '../tools/guard-evaluation.js';

// Read-only production inputs. All coordinator persistence and logging are replaced.
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const coordinator = source.slice(source.indexOf('export function evaluateAndPersistGuard('), source.indexOf('function isTakeProfitSpikeBlocked'));
const rows = JSON.parse(fs.readFileSync('trade-history/index.json')).trades;
const records = new Map(rows.map(row => {
  const record = JSON.parse(fs.readFileSync(`trade-history/${row.json_file}`));
  return [record.position, { row, record, ticks: [] }];
}));
for (const file of fs.readdirSync('logs').filter(name => /^snapshots-.*\.jsonl$/.test(name)).sort()) {
  for (const line of fs.readFileSync(`logs/${file}`, 'utf8').split('\n')) {
    if (!line) continue;
    let tick; try { tick = JSON.parse(line); } catch { continue; }
    const item = records.get(tick.position);
    if (tick.type !== 'pnl_tick' || !item) continue;
    const at = Date.parse(tick.timestamp);
    if (at >= Date.parse(item.record.deploy.deployed_at) && at <= Date.parse(item.record.close.trigger_time || item.row.recorded_at)) item.ticks.push(tick);
  }
}
const results = [];
for (const [position, item] of records) {
  if (!item.ticks.length) continue;
  let state = { ...FAR_BELOW_STATE_DEFAULTS, position };
  let lastEvaluation;
  const context = vm.createContext({
    config: { ...config, continuingDeterioration: { ...config.continuingDeterioration, continuingDeteriorationMode: 'shadow', farBelowWatchMovePct: 3 }, management: { stopLossPct: -12 } },
    Date, Object, Number, Math, _guardRevisionActivatedAt: 0,
    getTrackedPosition: () => ({ ...state }),
    readValidatedFarBelowWatch: () => ({ status: 'valid', state: { ...state } }),
    mutateFarBelowWatch: (_p, patch) => { Object.assign(state, patch); return { status: 'persisted' }; },
    guardAdaptProductionObservation: guard.adaptProductionObservation,
    evaluateGuardDecision: guard.evaluateGuard,
    guardComputeObservationFingerprint: guard.computeObservationFingerprint,
    guardGetInitialWatchState: guard.getInitialWatchState,
    guardGenerateEpisodeId: () => 'replay-episode',
    guardComputeConfigRevision: () => 'replay-3pct-shadow',
    guardComputeRangeSignature: guard.computeRangeSignature,
    applyGuardTelemetry() {}, log() {}, writeGuardEvent: () => ({ status: 'persisted' }),
    buildTriggerSnapshot: () => ({}), buildGuardEvaluation,
    logSnapshot: value => { if (value.type === 'guard_evaluation') lastEvaluation = value; },
  });
  vm.runInContext(coordinator.replace('export function', 'function'), context);
  let sl = null, signal = null, priorSl = null, rejected = 0, previousRange = null;
  for (const tick of item.ticks.sort((a,b) => Date.parse(a.timestamp)-Date.parse(b.timestamp))) {
    const range = `${tick.lower_bin}:${tick.upper_bin}:${tick.bin_step}`;
    if (previousRange && previousRange !== range) state = { ...FAR_BELOW_STATE_DEFAULTS, position };
    previousRange = range;
    const p = { ...tick, total_value_true_usd: tick.position_value_usd,
      unclaimed_fees_true_usd: tick.unclaimed_fees_usd, fetched_at: tick.timestamp,
      pnl_inputs_raw: { x_human: tick.token_amount, y_human: tick.sol_amount,
        price_x_usd: tick.token_price_usd, sol_usd: tick.sol_price_usd } };
    context.evaluateAndPersistGuard({ productionPosition: p, caller: 'replay', evaluatedAt: Date.parse(tick.timestamp) });
    if (lastEvaluation.observation_status !== 'accepted') { rejected++; priorSl = null; continue; }
    if (tick.pnl_pct <= -12) {
      if (!sl && priorSl && tick.source_observation_id !== priorSl.source_observation_id && Date.parse(tick.source_observed_at) > Date.parse(priorSl.source_observed_at)) sl = tick.timestamp;
      priorSl = tick;
    } else priorSl = null;
    if (!signal && lastEvaluation.hypothetical_exit) signal = { at: tick.timestamp, pnl_pct: tick.pnl_pct, branch: lastEvaluation.branch };
  }
  results.push({ position, pair: item.row.pair, outcome: item.row.outcome_code,
    ticks: item.ticks.length, rejected, sl_two_observation_proxy_at: sl,
    signal, before_sl_proxy: signal ? !sl || Date.parse(signal.at) < Date.parse(sl) : null,
    settled_usd: Number(item.row.pnl_usd),
    mtm_proxy_usd: signal ? item.record.deploy.initial_value_usd * signal.pnl_pct / 100 : null });
}
const affected = results.filter(r => r.signal && r.before_sl_proxy);
const delta = affected.reduce((sum,r) => sum+r.mtm_proxy_usd-r.settled_usd,0);
console.log(JSON.stringify({ schema_version: 1, evidence: 'reconstructed_historical_snapshots',
  caveats: ['SL comparator is a two-distinct-source threshold proxy, not production SL execution replay.',
    'MTM is not an executable quote; no realized savings claim. Missing tick coverage is excluded.',
    'Fast/sustained branch thresholds retained; only watch threshold set to 3%.'],
  total_closed: rows.length, covered: results.length,
  signals: results.filter(r=>r.signal).length, before_sl_proxy: affected.length,
  affected_winner_profit: affected.filter(r=>r.settled_usd>0).reduce((s,r)=>s+r.settled_usd,0),
  mtm_delta_proxy: affected.length ? delta : null,
  cost_sensitivity_usd: affected.length ? [0,0.25,0.5,1].map(cost=>({ cost_per_exit:cost, delta:delta-cost*affected.length })) : [],
  results: results.filter(r=>r.signal || r.outcome==='STOP_LOSS') },null,2));
