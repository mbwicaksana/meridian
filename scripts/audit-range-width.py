"""Observed range-width audit; no counterfactual fee or executable PnL claims."""
import collections, json, pathlib, resource
resource.setrlimit(resource.RLIMIT_AS, (384*1024**2,384*1024**2))
root=pathlib.Path(__file__).resolve().parents[1]
index=json.loads((root/'trade-history/index.json').read_text())
rows=[dict(t) for t in index['trades'] if t.get('deployed_at','')>='2026-11-05T06:00' and t.get('settlement_status')=='authoritative']
for t in rows:
 d=json.loads((root/'trade-history'/t['json_file']).read_text())['deploy']
 t['step']=d.get('bin_step');t['width']=d['bin_range']['bins_below'];t['ticks']=0;t['below']=0;t['above']=0;t['min_margin']=None;t['last']=None
by={t['position']:t for t in rows}
from snapshot_logs import snapshot_files, open_snapshot
for f in snapshot_files(root/'logs'):
 if f.name<'snapshots-2026-11-05.jsonl':continue
 for line in open_snapshot(f):
  try:x=json.loads(line)
  except ValueError:continue
  t=by.get(x.get('position'))
  if not t or x.get('type')!='pnl_tick' or not t['deployed_at']<=x.get('timestamp','')<=t['recorded_at']:continue
  if any(x.get(k) for k in ['price_missing','deposits_missing','pnl_pct_suspicious']):continue
  a,l,u=[x.get(k) for k in ['active_bin','lower_bin','upper_bin']]
  if not all(isinstance(v,(int,float)) for v in [a,l,u]):continue
  t['ticks']+=1;t['below']+=a<l;t['above']+=a>u
  t['min_margin']=min(t['min_margin'],a-l) if t['min_margin'] is not None else a-l
  t['last']={k:x.get(k) for k in ['timestamp','pnl_pct','active_bin','lower_bin','upper_bin']}
def stats(a):
 p=[t['pnl_usd'] for t in a];cap=sum(t.get('initial_value_usd') or 0 for t in a);loss=-sum(min(v,0) for v in p)
 return dict(n=len(a),wins=sum(v>0 for v in p),net=round(sum(p),2),gross_profit=round(sum(max(v,0) for v in p),2),gross_loss=round(loss,2),profit_factor=sum(max(v,0) for v in p)/loss if loss else None,capital_return_pct=100*sum(p)/cap if cap else None,fees=round(sum(t.get('fees_earned_usd') or 0 for t in a),2),sl_n=sum(t['outcome_code']=='STOP_LOSS' for t in a),sl_net=round(sum(t['pnl_usd'] for t in a if t['outcome_code']=='STOP_LOSS'),2),non_sl_net=round(sum(t['pnl_usd'] for t in a if t['outcome_code']!='STOP_LOSS'),2),ever_below=sum(t['below']>0 for t in a),ever_above=sum(t['above']>0 for t in a),covered=sum(t['ticks']>0 for t in a))
groups={}
for step in sorted(set(t['step'] for t in rows)):
 for lo,hi in [(35,39),(40,44),(45,50)]:
  a=[t for t in rows if t['step']==step and lo<=t['width']<=hi]
  if a:groups[f'{step}/{lo}-{hi}']=stats(a)
out=dict(cutoff=index['generated_at'],baseline=stats(rows),groups=groups,below=stats([t for t in rows if t['below']]),never_below=stats([t for t in rows if t['ticks'] and not t['below']]),sl=[{k:t.get(k) for k in ['pair','position','width','step','pnl_usd','min_margin','below','ticks','last']} for t in rows if t['outcome_code']=='STOP_LOSS'],exits={k:stats([t for t in rows if t['outcome_code']==k]) for k in sorted(set(t['outcome_code'] for t in rows))})
path=pathlib.Path('/tmp/opencode/range-width-audit.json');path.write_text(json.dumps(out,indent=2));print(path)
