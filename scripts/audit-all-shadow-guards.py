"""All retained snapshot evidence; first signal per settled lifecycle/policy."""
import json, pathlib, collections, resource, math
resource.setrlimit(resource.RLIMIT_AS,(512*1024**2,512*1024**2))
root=pathlib.Path(__file__).resolve().parents[1]
idx=json.loads((root/'trade-history/index.json').read_text())
rows={t['position']:t for t in idx['trades'] if t.get('settlement_status')=='authoritative' and isinstance(t.get('pnl_usd'),(int,float))}
counts=collections.Counter();examples={};signals={};bad=0;files=[];statuses=collections.Counter()
from snapshot_logs import snapshot_files, open_snapshot
for f in snapshot_files(root/'logs'):
 files.append(f.name)
 for line in open_snapshot(f):
  try:x=json.loads(line)
  except ValueError:bad+=1;continue
  kind=x.get('type','');counts[kind]+=1
  if 'shadow' in kind or 'guard' in kind:examples.setdefault(kind,x)
  if kind=='stale_loss_shadow' and x.get('event')=='status':statuses[str(x.get('complete_history'))]+=1
  t=rows.get(x.get('position'));at=x.get('timestamp','')
  if not t or not t.get('deployed_at','')<=at<=t.get('recorded_at',''):continue
  policies=[];value=x.get('pnl_usd')
  if kind in ['breakdown_exposure_shadow','fast_deterioration_shadow','stale_loss_shadow'] and x.get('event')=='signal':
   policies=[kind+'/'+str(x.get('variant'))]
   if kind=='breakdown_exposure_shadow':value=x.get('current',{}).get('pnl_usd')
  if kind=='inventory_guard_comparison' and not x.get('higher_priority_exit') and not x.get('claim_cooldown'):
   if x.get('live_action'):policies.append('inventory/configured')
   if x.get('hypothetical_action'):policies.append('inventory/1m')
  if kind=='guard_shadow_trigger':policies=['continuing_deterioration/'+str(x.get('branch'))]
  if kind=='guard_evaluation' and x.get('hypothetical_exit') is True:
   policies=['continuing_deterioration/'+str(x.get('branch'))]
  if isinstance(value,(int,float)) and math.isfinite(value):
   for policy in policies:
    key=(policy,t['position'])
    if key not in signals or at<signals[key]['timestamp']:signals[key]={'timestamp':at,'proxy':value,'actual':t['pnl_usd'],'exit':t.get('outcome_code'),'pair':t.get('pair'),'position':t['position']}
def summarize(a):
 return dict(n=len(a),actual=round(sum(v['actual'] for v in a),2),proxy=round(sum(v['proxy'] for v in a),2),delta=round(sum(v['proxy']-v['actual'] for v in a),2),actual_gp=round(sum(max(0,v['actual']) for v in a),2),actual_gl=round(-sum(min(0,v['actual']) for v in a),2),sl_n=sum(v['exit']=='STOP_LOSS' for v in a),sl_delta=round(sum(v['proxy']-v['actual'] for v in a if v['exit']=='STOP_LOSS'),2),non_sl_delta=round(sum(v['proxy']-v['actual'] for v in a if v['exit']!='STOP_LOSS'),2),sacrificed_winners=sum(v['actual']>0 and v['proxy']<v['actual'] for v in a),winner_reduction=round(sum(max(0,v['actual']-v['proxy']) for v in a if v['actual']>0),2),loser_delta=round(sum(v['proxy']-v['actual'] for v in a if v['actual']<0),2))
results={}
for policy in sorted({k[0] for k in signals}):
 a=[v for (p,_),v in signals.items() if p==policy]
 results[policy]={'all':summarize(a),'recent':summarize([v for v in a if v['timestamp']>='2026-11-05T06:00']),'first':min(v['timestamp'] for v in a),'last':max(v['timestamp'] for v in a),'signals':a}
out=dict(cutoff=idx['generated_at'],files=files,authoritative=len(rows),malformed_lines=bad,counts=dict(counts),examples=examples,stale_status=dict(statuses),results=results)
path=pathlib.Path('/tmp/opencode/all-shadow-guards.json');path.write_text(json.dumps(out,indent=2));print(path)
