"""Historical fixed-outcome replay, not an executable portfolio backtest."""
import datetime as dt
import heapq
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

def timestamp(value):
    return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()

trades = []
missing = 0
for path in ROOT.glob('trade-history/records/**/*.json'):
    r = json.loads(path.read_text())
    d, c = r.get('deploy', {}), r.get('close', {})
    s = c.get('settlement', {})
    try:
        opened, closed = timestamp(d['deployed_at']), timestamp(c['recorded_at'])
        pnl = s['settled_pnl_usd']
        assert isinstance(pnl, (int, float)) and s['status'] == 'authoritative'
        mint = r['market']['base_mint']
        assert mint and closed >= opened
    except (KeyError, TypeError, ValueError, AssertionError):
        missing += 1
        continue
    trades.append(dict(position=r['position'], mint=mint, pool=r['market'].get('pool'),
        pair=r['market'].get('pool_name'), opened=opened, closed=closed, pnl=pnl,
        fees=s.get('fees_earned_usd'), low=c.get('outcome_code') == 'LOW_YIELD',
        outcome=c.get('outcome_code')))
trades.sort(key=lambda r: (r['opened'], r['position']))

def replay(minutes, scope='mint', static=False):
    pending, expiry, skipped = [], {}, []
    for i, r in enumerate(trades):
        while pending and pending[0][0] <= r['opened']:
            closed, j = heapq.heappop(pending)
            previous = trades[j]
            key = previous[scope]
            if closed + minutes*60 > expiry.get(key, (0, None))[0]:
                expiry[key] = (closed + minutes*60, previous)
        until, previous = expiry.get(r[scope], (0, None))
        blocked = r['opened'] < until
        if blocked:
            skipped.append(dict(**r, previous_position=previous['position'],
                gap_minutes=(r['opened']-previous['closed'])/60,
                different_pool=r['pool'] != previous['pool']))
        # A skipped entry must not produce a later cooldown in the sequential replay.
        if r['low'] and (not blocked or static):
            heapq.heappush(pending, (r['closed'], i))
    return skipped

def summarize(rows):
    profit = sum(r['pnl'] for r in rows if r['pnl'] > 0)
    loss = -sum(r['pnl'] for r in rows if r['pnl'] < 0)
    return dict(blocked=len(rows), winners=sum(r['pnl']>0 for r in rows),
        losers=sum(r['pnl']<0 for r in rows), flat=sum(r['pnl']==0 for r in rows),
        profit_sacrificed=profit, loss_avoided=loss, skipped_pnl=profit-loss,
        fixed_outcome_delta=loss-profit, fees=sum(r['fees'] or 0 for r in rows),
        low_yield_again=sum(r['low'] for r in rows),
        stop_loss=sum(r['outcome']=='STOP_LOSS' for r in rows),
        different_pool=sum(r['different_pool'] for r in rows))

cutoff = timestamp('2026-11-05T06:00:00Z')
result = dict(records=len(trades), excluded=missing,
    first_entry=min(r['opened'] for r in trades), last_entry=max(r['opened'] for r in trades),
    baseline_pnl=sum(r['pnl'] for r in trades),
    recent_baseline_pnl=sum(r['pnl'] for r in trades if r['opened']>=cutoff), scenarios={})
for scope, static, minutes in [('mint',False,5),('mint',False,10),('mint',False,15),('mint',False,30),('pool',False,15),('mint',True,15)]:
    skipped = replay(minutes,scope,static)
    key=f'{scope}_{minutes}m_{"static" if static else "sequential"}'
    result['scenarios'][key] = dict(all=summarize(skipped),
        recent=summarize([r for r in skipped if r['opened']>=cutoff]), skipped=skipped)
Path('/tmp/opencode/low-yield-cooldown.json').write_text(json.dumps(result,indent=2))
print(json.dumps({**result,'scenarios':{k:{kk:vv for kk,vv in v.items() if kk!='skipped'} for k,v in result['scenarios'].items()}},indent=2))
