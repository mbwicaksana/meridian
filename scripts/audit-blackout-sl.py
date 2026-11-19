"""Read-only fixed-outcome entry-blackout audit, timestamps in WIB."""
import datetime as dt
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TZ = dt.timezone(dt.timedelta(hours=7))
def time(value):
    return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(TZ)
def blocked(t):
    return t.hour >= 21 or t.hour < 2 or 4 <= t.hour < 6
rows = []
for p in ROOT.glob('trade-history/records/**/*.json'):
    r = json.loads(p.read_text())
    d, c = r.get('deploy', {}), r.get('close', {})
    s = c.get('settlement', {})
    try:
        opened, closed = time(d['deployed_at']), time(c['recorded_at'])
        pnl = s['settled_pnl_usd']
        if s.get('status') != 'authoritative' or not isinstance(pnl, (int, float)):
            continue
    except (KeyError, TypeError, ValueError):
        continue
    rows.append(dict(position=r['position'],pair=r['market'].get('pool_name'),
        opened=opened,closed=closed,pnl=pnl,sl=c.get('outcome_code')=='STOP_LOSS'))

def stats(rs):
    profit=sum(r['pnl'] for r in rs if r['pnl']>0)
    loss=-sum(r['pnl'] for r in rs if r['pnl']<0)
    return dict(trades=len(rs),sl=sum(r['sl'] for r in rs),
        sl_pnl=sum(r['pnl'] for r in rs if r['sl']), pnl=profit-loss,
        winners=sum(r['pnl']>0 for r in rs),profit_sacrificed=profit,
        loss_avoided=loss,skip_delta=loss-profit,
        days=len({r['opened'].date() for r in rs}),
        sl_days=len({r['opened'].date() for r in rs if r['sl']}))

report={}
for name,cutoff in [('all',None),('since_nov5',time('2026-11-05T06:00:00Z')),('last7d',dt.datetime.now(TZ)-dt.timedelta(days=7))]:
    rs=[r for r in rows if cutoff is None or r['opened']>=cutoff]
    eligible=[r for r in rs if not blocked(r['opened'])]
    report[name]=dict(total=stats(rs),outside_entry=stats(eligible),
        sl_entry_outside_close_inside=sum(r['sl'] and blocked(r['closed']) for r in eligible),
        sl_close_outside=sum(r['sl'] and not blocked(r['closed']) for r in rs),
        hourly={str(h):stats([r for r in eligible if r['opened'].hour==h]) for h in range(24) if h in [2,3] or 6<=h<21},
        windows={f'{start:02d}:00-{end:02d}:00':stats([r for r in eligible if start<=r['opened'].hour<end]) for start,end in [(2,4),(6,8),(8,10),(10,12),(12,14),(14,16),(16,18),(18,21)]},
        sl_rows=[{**r,'opened':r['opened'].isoformat(),'closed':r['closed'].isoformat()} for r in eligible if r['sl']])
Path('/tmp/opencode/blackout-sl-audit.json').write_text(json.dumps(report,indent=2))
for name,r in report.items():
    print(name, json.dumps({k:v for k,v in r.items() if k not in ['hourly','sl_rows','windows']}))
    print('WINDOWS',json.dumps(r['windows']))
    print('HOURS_WITH_SL',json.dumps({h:s for h,s in r['hourly'].items() if s['sl']}))
