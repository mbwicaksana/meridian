"""Sequential bounded-memory audit. Valuation proxies are not executable returns."""
import json, pathlib, heapq, resource, collections
from datetime import datetime
resource.setrlimit(resource.RLIMIT_AS,(384*1024**2,384*1024**2))
root=pathlib.Path(__file__).resolve().parents[1]
def ts(s): return datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()
rows=[t for t in json.loads((root/'trade-history/index.json').read_text())['trades'] if t.get('deployed_at','')>='2026-11-05T06:00' and t.get('settlement_status')=='authoritative']
rows.sort(key=lambda t:t['deployed_at']); by={t['position']:t for t in rows}
def stats(a):
 p=[t['pnl_usd'] for t in a]; cap=sum(t.get('initial_value_usd') or 0 for t in a)
 return dict(n=len(a),wins=sum(v>0 for v in p),gp=round(sum(max(v,0) for v in p),4),gl=round(-sum(min(v,0) for v in p),4),net=round(sum(p),4),sl_net=round(sum(t['pnl_usd'] for t in a if t['outcome_code']=='STOP_LOSS'),4),non_sl_net=round(sum(t['pnl_usd'] for t in a if t['outcome_code']!='STOP_LOSS'),4),net_entry_capital_pct=sum(p)/cap*100 if cap else None)
out={'cohort':'deployed since 2026-11-05 06:00 UTC, authoritative closes','baseline':stats(rows),'cooldowns':{},'guards':{},'liquidity':{},'exit_audit':[]}
targets={t['position'] for t in rows if t['outcome_code']=='STOP_LOSS' or (t['outcome_code']=='TRAILING_TP' and t['pnl_usd']<0)}
for t in rows:
 r=json.loads((root/'trade-history'/t['json_file']).read_text()); obs=r.get('deploy',{}).get('filter_snapshot',{}).get('observed',{});t['_obs']=obs
 if t['position'] in targets:
  c=r['close'];out['exit_audit'].append({'pair':t['pair'],'position':t['position'],'trigger':c.get('trigger_pnl_pct'),'settled':t['pnl_pct'],'reason':c.get('close_reason'),'trigger_at':c.get('trigger_time'),'recorded_at':t['recorded_at'],'seconds':ts(t['recorded_at'])-ts(c['trigger_time']) if c.get('trigger_time') else None})
for hours in [2,4,6,12]:
 pending=[];until={};kept=[];skipped=[]
 for i,t in enumerate(rows):
  start=ts(t['deployed_at'])
  while pending and pending[0][0]<=start:
   end,j=heapq.heappop(pending);old=rows[j]
   if old['outcome_code']=='STOP_LOSS':until[old['base_mint']]=end+hours*3600
  if start<until.get(t['base_mint'],0):skipped.append(t)
  else:kept.append(t);heapq.heappush(pending,(ts(t['recorded_at']),i))
 out['cooldowns'][hours]={'kept':stats(kept),'skipped':stats(skipped),'proxy_delta':-sum(t['pnl_usd'] for t in skipped)}
signals={}; ticks={}; trace=collections.defaultdict(lambda:collections.deque(maxlen=25));counts=collections.Counter()
from snapshot_logs import snapshot_files, open_snapshot
for file in snapshot_files(root/'logs'):
 if file.name<'snapshots-2026-11-05.jsonl':continue
 for line in open_snapshot(file):
  try:x=json.loads(line)
  except ValueError:continue
  p=x.get('position');t=by.get(p)
  if not t or not (t['deployed_at']<=x.get('timestamp','')<=t['recorded_at']):continue
  kind=x.get('type');counts[kind]+=1
  if kind=='pnl_tick':
   ticks[p]=x
   if p in targets:trace[p].append({k:x.get(k) for k in ['timestamp','pnl_pct','peak_pnl_pct','trailing_active','positive_exit_block_code','positive_exit_audits','price_missing','pnl_pct_suspicious','pending_exit_count']})
  policy=None;value=None
  if kind=='inventory_guard_comparison' and x.get('live_action') and not x.get('higher_priority_exit') and not x.get('claim_cooldown'):policy='inventory_live_2m';value=x.get('pnl_usd')
  if kind=='breakdown_exposure_shadow' and x.get('event')=='signal':policy='breakdown_'+str(x.get('variant'));value=x.get('current',{}).get('pnl_usd')
  if policy and isinstance(value,(int,float)):signals.setdefault((policy,p),{'timestamp':x['timestamp'],'proxy_pnl':value})
for policy in sorted({k[0] for k in signals}):
 entries=[(by[p],v) for (k,p),v in signals.items() if k==policy];actual=sum(t['pnl_usd'] for t,v in entries);proxy=sum(v['proxy_pnl'] for t,v in entries)
 out['guards'][policy]={'affected':stats([t for t,v in entries]),'proxy_exit_net':proxy,'proxy_delta':proxy-actual,'sacrificed_winners':sum(t['pnl_usd']>0 and v['proxy_pnl']<t['pnl_usd'] for t,v in entries),'winner_profit_reduction':sum(max(0,t['pnl_usd']-v['proxy_pnl']) for t,v in entries if t['pnl_usd']>0),'loss_reduction_proxy':sum(v['proxy_pnl']-t['pnl_usd'] for t,v in entries if t['pnl_usd']<0),'signals':[dict(pair=t['pair'],position=t['position'],actual=t['pnl_usd'],**v) for t,v in entries]}
for threshold in [.05,.1,.2]:
 b=[t for t in rows if isinstance(t['_obs'].get('active_tvl'),(int,float)) and t['_obs']['active_tvl']>0 and (t.get('initial_value_usd') or 0)/t['_obs']['active_tvl']>threshold]
 out['liquidity'][threshold]=stats(b)
out['liquidity_coverage']=sum(isinstance(t['_obs'].get('active_tvl'),(int,float)) and t['_obs']['active_tvl']>0 for t in rows)
out['low_yield']=stats([t for t in rows if t['outcome_code']=='LOW_YIELD'])
out['tick_counts']=dict(counts);out['exit_traces']={p:list(v) for p,v in trace.items()}
json.dump(out,open('/tmp/opencode/trading-audit-20261115.json','w'),indent=2)
print('Audit saved: /tmp/opencode/trading-audit-20261115.json')
