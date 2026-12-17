"""Read-only low-yield audit; writes results outside the runtime directory."""
import bisect
import datetime as dt
import json
import math
from pathlib import Path
import statistics

ROOT = Path(__file__).resolve().parents[1]
OUT = Path('/tmp/opencode/low-yield-audit.json')

def stamp(s):
    try:
        return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError, AttributeError):
        return None

def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

def median(values):
    values = [v for v in values if num(v)]
    return statistics.median(values) if values else None

trades = []
for p in ROOT.glob('trade-history/records/**/*.json'):
    r = json.loads(p.read_text())
    d, c = r.get('deploy', {}), r.get('close', {})
    s = c.get('settlement', {})
    opened, closed = stamp(d.get('deployed_at')), stamp(c.get('recorded_at'))
    if opened is None or closed is None:
        continue
    trades.append(dict(position=r['position'], pool=r['market'].get('pool'), pair=r['market'].get('pool_name'),
        opened=opened, closed=closed, low=c.get('outcome_code') == 'LOW_YIELD',
        authoritative=s.get('status') == 'authoritative', pnl=s.get('settled_pnl_usd'), fees=s.get('fees_earned_usd'),
        initial=s.get('initial_value_usd'), minutes=s.get('minutes_held'), range_efficiency=s.get('range_efficiency'),
        entry=d.get('filter_snapshot') or {}, close_yield=c.get('fee_per_tvl_24h'),
        trigger=c.get('trigger_snapshot') or {}, milestones={}, ticks=0, in_range_ticks=0,
        above_ticks=0, below_ticks=0))
by_position = {r['position']: r for r in trades}
pool_entries = {}
for r in trades:
    pool_entries.setdefault(r['pool'], []).append((r['opened'], r['position']))
for values in pool_entries.values():
    values.sort()

counts = {'snapshot_lines': 0, 'malformed': 0, 'pool_samples': 0}
pool_samples = {}
for p in sorted(ROOT.glob('logs/agent-*.log')):
    for line in p.open(errors='replace'):
        if 'GMGN_LOW_FEE_LOW_VOLUME_SHADOW' not in line:
            continue
        try:
            r = json.loads(line[line.index('{'):])
            t = stamp(line[1:25])
            if t is not None and r.get('pool'):
                pool_samples.setdefault(r['pool'], []).append((t, r.get('fee_active_tvl_ratio'), r.get('pool_volume_window_usd')))
                counts['pool_samples'] += 1
        except (ValueError, TypeError):
            counts['malformed'] += 1
for values in pool_samples.values():
    values.sort()

from snapshot_logs import snapshot_files, open_snapshot
for p in snapshot_files(ROOT/'logs'):
    for line in open_snapshot(p, errors='replace'):
        if '"pnl_tick"' not in line and '"yield_persistence_shadow"' not in line:
            continue
        counts['snapshot_lines'] += 1
        try:
            obs = json.loads(line)
        except ValueError:
            counts['malformed'] += 1
            continue
        r = by_position.get(obs.get('position'))
        if not r:
            continue
        t = stamp(obs.get('source_observed_at') or obs.get('timestamp'))
        if t is None or not r['opened'] <= t <= r['closed']:
            continue
        age = (t-r['opened'])/60
        if obs['type'] == 'pnl_tick':
            if obs.get('pnl_pct_suspicious') or obs.get('scan_complete') is False:
                continue
            r['ticks'] += 1
            if obs.get('in_range') is True:
                r['in_range_ticks'] += 1
            active, lower, upper = (obs.get(k) for k in ['active_bin', 'lower_bin', 'upper_bin'])
            if all(num(v) for v in [active, lower, upper]):
                r['above_ticks'] += active > upper
                r['below_ticks'] += active < lower
            continue
        value = obs.get('current_yield_pct')
        if not num(value):
            continue
        for target in [0, 10, 20, 40]:
            distance = abs(age-target)
            previous = r['milestones'].get(str(target))
            if distance <= 2 and (previous is None or distance < previous['distance_minutes']):
                r['milestones'][str(target)] = dict(yield_pct=value, age_minutes=age, distance_minutes=distance)

for r in trades:
    values = pool_entries[r['pool']]
    i = bisect.bisect_right(values, (r['closed'], '\uffff'))
    r['reentry_minutes'] = (values[i][0]-r['closed'])/60 if i < len(values) else None
    r['next_position'] = values[i][1] if i < len(values) else None
    samples = pool_samples.get(r['pool'], [])
    times = [s[0] for s in samples]
    recent = samples[bisect.bisect_left(times, r['opened']-900):bisect.bisect_left(times, r['opened'])]
    thresholds = r['entry'].get('thresholds', {}).get('screening', {})
    fee_min, vol_min = thresholds.get('minFeeActiveTvlRatio'), thresholds.get('minPoolVolume')
    # One observation per five-minute bucket avoids counting a discovery retry as persistence.
    buckets = {int(t//300): (t, fee, vol) for t, fee, vol in recent if num(fee) and num(vol)}
    valid = sorted(buckets.values())
    evaluable = num(fee_min) and num(vol_min) and len(valid) >= 2 and valid[-1][0]-valid[0][0] >= 300
    r['persistence'] = dict(samples=len(valid), evaluable=evaluable, passed=(all(f >= fee_min and v >= vol_min for _, f, v in valid) if evaluable else None))

def summary(rows):
    auth = [r for r in rows if r['authoritative'] and num(r['pnl'])]
    return dict(count=len(rows), authoritative=len(auth), settled_pnl_usd=sum(r['pnl'] for r in auth),
        winners=sum(r['pnl'] > 0 for r in auth), fees_usd=sum(r['fees'] for r in auth if num(r['fees'])),
        fees_known=sum(num(r['fees']) for r in auth), median_minutes=median([r['minutes'] for r in rows]),
        reentry_10m=sum(num(r['reentry_minutes']) and r['reentry_minutes']<=10 for r in rows),
        reentry_30m=sum(num(r['reentry_minutes']) and r['reentry_minutes']<=30 for r in rows),
        reentry_60m=sum(num(r['reentry_minutes']) and r['reentry_minutes']<=60 for r in rows),
        milestones={str(m):dict(n=sum(str(m) in r['milestones'] for r in rows), median_yield=median([r['milestones'].get(str(m),{}).get('yield_pct') for r in rows])) for m in [0,10,20,40]},
        majority_above_range=sum(r['ticks']>0 and r['above_ticks']/r['ticks']>0.5 for r in rows),
        majority_below_range=sum(r['ticks']>0 and r['below_ticks']/r['ticks']>0.5 for r in rows),
        range_observed=sum(r['ticks']>0 for r in rows))

low = [r for r in trades if r['low']]
cutoff = stamp('2026-11-05T06:00:00Z')
report = dict(generated_at=dt.datetime.now(dt.timezone.utc).isoformat(), counts=counts,
    all=summary(trades), low_yield=summary(low), recent_low_yield=summary([r for r in low if r['opened']>=cutoff]),
    persistence={label:summary([r for r in trades if r['persistence']['evaluable'] and r['persistence']['passed'] == passed]) for label,passed in [('pass',True),('fail',False)]},
    trades=trades,
    limitations=['Settled position PnL is not wallet net after transaction fees, rent and swaps.',
        'Pool fee/active-TVL at entry and position feePerTvl24h are different metrics; no direct ratio.',
        'Historical yield samples are sparse and end when the retired observer stopped; missing is unknown.',
        'Milestones use nearest sample within two minutes; closed positions are censored.',
        'Range percentages count observed ticks, not duration-weighted time.',
        'Pre-entry observations are retained discovery telemetry, not guaranteed independent fresh provider responses.',
        'Persistence filtering is an association on actual entries, not an executable backtest; missing history is unknown.'])
OUT.write_text(json.dumps(report, indent=2))
print(json.dumps({k:v for k,v in report.items() if k!='trades'}, indent=2))
