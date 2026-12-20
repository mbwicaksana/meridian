import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { Chart, DataTable, Drawer, ErrorState, JsonEvidence, LoadingState, Metric, PageHeader, Pagination, Panel } from './components';

interface Journey { id:number; pair:string; mint:string; position:string; deployed:string; closed:string|null; reason:string|null }
interface Sample {
  at:number; pnl_at:number|null; pnl:number|null; error:string|null;
  asset:{holderCount?:number; liquidity?:number; audit?:{botHoldersPercentage?:number}; stats1m?:{sellVolume?:number;buyVolume?:number}}|null;
}
const time = (at:number|string) => new Date(at).toLocaleString('en-GB',{timeZone:'Asia/Jakarta'});
const display = (v?:number|null) => v==null?'—':v.toLocaleString('en-GB',{maximumFractionDigits:2});
const snapshotHeaders = ['Time (UTC+7)', 'Holders', 'Bot %', 'Sell volume (1m, %)', 'Liquidity (USD)', 'Position P&L (%)', 'All fields'];
function sellShare(s:Sample) {
  const {buyVolume:b,sellVolume:v}=s.asset?.stats1m??{};
  return b!=null && v!=null && b+v>0 ? 100*v/(b+v) : null;
}
export function JupiterJourney() {
  const [chosen,setChosen]=useState<number>();
  const [search,setSearch]=useState('');
  const [status,setStatus]=useState('All');
  const [metric,setMetric]=useState('Holders');
  const [offset,setOffset]=useState(0);
  const [sampleOffset,setSampleOffset]=useState(0);
  const samplePageSize=20;
  const cache=useQueryClient();
  const list=useQuery({queryKey:['journeys',search,status,offset],queryFn:()=>api<{rows:Journey[];total:number}>(`/api/jupiter-journeys/page?${new URLSearchParams({search,status,offset:String(offset)})}`),refetchInterval:30000});
  const rows=list.data?.rows??[];
  const position=rows.find(x=>x.id===chosen);
  type Detail={screening:unknown;samples:Sample[];triggered:string|null;outcome:string|null;closed:string|null;shadow:null|{gap:number;anchor:number;delta:number|null;last:number;skipped:number;flips:{at:number;anchor:number;active:number;from:number;to:number;drop:number}[]}};
  type Live={article_eligible:boolean|null;successful_flips:number;pending_attempts:number;failed_attempts:number;expired_attempts:number;network_fees_sol:number|null;events:{sequence:number;signature:string;created:number;status:string;anchor?:number;active_bin:number;drop_pct?:number;from?:number;to?:number;before?:{pnl_pct:number};after?:{pnl_pct:number}}[]};
  const key=['journey-summary',position?.id];
  const detail=useQuery({queryKey:key,enabled:!!position,queryFn:async()=>{
    const previous=cache.getQueryData<Detail>(key);
    const delta=await api<Detail & {live:Live|null}>(`/api/jupiter-journeys/${position!.id}?after=${previous?.samples.at(-1)?.at??0}`);
    return {...delta,samples:[...(previous?.samples??[]),...delta.samples]};
  },refetchInterval:q=>q.state.data?.outcome&&q.state.data.live?.network_fees_sol!=null&&!q.state.data.live.pending_attempts?false:15000});
  const live=detail.data?.live;
  const shadow=detail.data?.shadow;
  const samples=detail.data?.samples??[];
  const sampleEnd=samples.length-sampleOffset;
  const captured=samples.filter(s=>s.asset);
  const latest=captured.at(-1);
  const metrics: Record<string,(s:Sample)=>number|null|undefined>={
    Holders:s=>s.asset?.holderCount,'Bot holders (%)':s=>s.asset?.audit?.botHoldersPercentage,
    'Sell volume (1m, %)':sellShare,'Liquidity (USD)':s=>s.asset?.liquidity,'Position P&L (%)':s=>s.pnl,
  };
  return <div className="page"><PageHeader eyebrow="Jupiter · Solana" title="Position Journey" intro="Market snapshots from position detection to close. Times are shown in Jakarta time (UTC+7)." />
    <Panel title={`Recorded trades (${list.data?.total??0})`} action={<div className="button-row">
      <input type="search" aria-label="Search trades" placeholder="Token, address or close reason" value={search} onChange={e=>{setOffset(0);setSearch(e.target.value)}}/>
      <select aria-label="Position status" value={status} onChange={e=>{setOffset(0);setStatus(e.target.value)}}>{['All','Open','Closed'].map(x=><option key={x}>{x}</option>)}</select></div>}>
      <Pagination total={list.data?.total??0} size={50} offset={offset} onChange={setOffset}/>
      {list.isError?<ErrorState error={list.error}/>:list.isLoading?<LoadingState/>:<DataTable layout="journeys" rows={rows.map(p=>({...p}))} empty={search||status!=='All'?'No trades match these filters.':'No positions have been recorded yet.'} columns={[
        {header:'Token',cell:({row})=><button className="text-link" onClick={()=>{setChosen(Number(row.original.id));setMetric('Holders');setSampleOffset(0);}}>{String(row.original.pair)} →</button>},
        {header:'Status',cell:({row})=>row.original.closed?'Closed':'Open'},
        {header:'Deployed · WIB',cell:({row})=>time(String(row.original.deployed))},
        {header:'Closed · WIB',cell:({row})=>row.original.closed?time(String(row.original.closed)):'—'},
        {header:'Close reason',cell:({row})=>String(row.original.reason??'—')},
      ]}/>}
    </Panel>
    {!position && <p>Select a token to explore its recorded snapshots.</p>}
    {position && <Drawer title={`${position.pair} · Position summary`} eyebrow="Position Journey · WIB" onClose={()=>setChosen(undefined)}>
      <p>Deployed {time(position.deployed)} · {position.closed?`Closed ${time(position.closed)}`:'Open'} · {position.reason??'Monitoring'}</p>
      {detail.isError?<ErrorState error={detail.error}/>:detail.isLoading?<LoadingState/>:<>
      {captured[0] && <p>First market observation: {time(captured[0].at)} · {Math.round((captured[0].at-Date.parse(position.deployed))/1000)} seconds after deployment. Earlier market data was not recorded.</p>}
      <p>Exit trigger: {detail.data?.triggered?`${time(detail.data.triggered)} · ${detail.data.outcome}`:'Not recorded'}</p>
      {live&&<div className="replay-summary"><strong>Gradual Bid-Ask Flip · Live</strong>
        <p>Entry criteria: {live.article_eligible==null?'Unknown':live.article_eligible?'Met':'Not met'} · {live.successful_flips} finalized · {live.pending_attempts} pending · {live.failed_attempts} failed · {live.expired_attempts} expired</p>
        <p>Network fees including failed transactions: {live.network_fees_sol==null?'Awaiting receipts':`${live.network_fees_sol} SOL`}</p>
        {live.events.map(e=><p key={e.signature}><a href={`https://solscan.io/tx/${encodeURIComponent(e.signature)}`} target="_blank" rel="noreferrer">#{e.sequence} · {time(e.created)} · {e.status}</a> · {e.anchor??'—'} → {e.active_bin} · Drop: {e.drop_pct?.toFixed(2)??'—'}% · Bins {e.from??'—'} to {e.to??'—'} · Observed PnL: {e.before?.pnl_pct??'—'} → {e.after?.pnl_pct??'—'}%</p>)}
        <details><summary>Transaction evidence and snapshots</summary><JsonEvidence value={live}/></details></div>}
      {(!live||shadow)&&<div className="replay-summary"><strong>Gradual Bid-Ask Flip · Simulation only</strong>
        {shadow?.last?<><p>{shadow.flips.length} flips · Trigger: {shadow.gap} bins · Anchor: {shadow.anchor} · Last observation: {time(shadow.last)} · Skipped ticks: {shadow.skipped}</p>
          {shadow.flips.map((f,i)=><p key={f.at}>#{i+1} · {time(f.at)} · {f.anchor} → {f.active} (−{f.drop.toFixed(2)}%) · Redistributed bins {f.from} to {f.to}</p>)}
          <p>Estimated inventory difference vs. no flip: {shadow.delta?.toFixed(6)} SOL. Linear weights, same exit window. Excludes fees, execution costs and partial fills.</p></>:<p>Replay unavailable or pending.</p>}
      </div>}
      <div className="metric-grid"><Metric label="Captured snapshots" value={String(captured.length)} note={`${samples.length-captured.length} unavailable`}/><Metric label="Latest holders" value={display(latest?.asset?.holderCount)}/><Metric label="Latest bot holders (%)" value={display(latest?.asset?.audit?.botHoldersPercentage)}/><Metric label="Latest liquidity (USD)" value={display(latest?.asset?.liquidity)}/></div>
      {!samples.length?<p>No snapshots recorded yet.</p>:<><label>Chart metric <select value={metric} onChange={e=>setMetric(e.target.value)}>{Object.keys(metrics).map(name=><option key={name}>{name}</option>)}</select></label>
      <Chart ariaLabel={`${metric} over time`} option={{tooltip:{trigger:'axis',confine:true},grid:{left:4,right:8,top:30,bottom:16,outerBoundsMode:'same'},xAxis:{type:'time',splitNumber:4,axisLabel:{hideOverlap:true,fontSize:10,formatter:(v:number)=>new Date(v).toLocaleTimeString('en-GB',{timeZone:'Asia/Jakarta'})}},yAxis:{type:'value',scale:true},dataZoom:[{type:'inside'}],series:[{type:'line',name:metric,markLine:{symbol:'none',data:[...(detail.data?.triggered?[{name:'Exit trigger',xAxis:Date.parse(detail.data.triggered)}]:[]),...(position.closed?[{name:'Closed',xAxis:Date.parse(position.closed)}]:[])]},data:metric==='Position P&L (%)'?[...new Map(samples.filter(s=>s.pnl_at!=null&&s.pnl!=null).map(s=>[s.pnl_at!,s.pnl])).entries()].sort((a,b)=>a[0]-b[0]):samples.flatMap((s,i)=>[...(i&&s.at-samples[i-1].at>180000?[[samples[i-1].at+1,null]]:[]),[s.at,metrics[metric](s)??null]])}]}}/>
      <Pagination total={samples.length} size={samplePageSize} offset={sampleOffset} onChange={setSampleOffset}/>
      <div className="table-scroll" data-layout="snapshots">
        <table>
          <thead><tr>{snapshotHeaders.map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
          <tbody>{samples.slice(Math.max(0,sampleEnd-samplePageSize),sampleEnd).reverse().map(s=><tr key={s.at}>
            <td data-label={snapshotHeaders[0]}>{time(s.at)}</td>
            <td data-label={snapshotHeaders[1]}>{display(s.asset?.holderCount)}</td>
            <td data-label={snapshotHeaders[2]}>{display(s.asset?.audit?.botHoldersPercentage)}</td>
            <td data-label={snapshotHeaders[3]}>{display(sellShare(s))}</td>
            <td data-label={snapshotHeaders[4]}>{display(s.asset?.liquidity)}</td>
            <td data-label={snapshotHeaders[5]}>{display(s.pnl)} {s.pnl_at && <small>as of {time(s.pnl_at)}</small>}</td>
            <td data-label={snapshotHeaders[6]}>{s.error??<RawSnapshot id={position.id} at={s.at}/>}</td>
          </tr>)}</tbody>
        </table>
      </div></>}
      <details><summary>Meridian screening snapshot at entry</summary><JsonEvidence value={detail.data?.screening}/></details>
    </>}</Drawer>}</div>;
}

function RawSnapshot({id,at}:{id:number;at:number}) {
  const [open,setOpen]=useState(false);
  const raw=useQuery({queryKey:['journey-raw',id,at],enabled:open,staleTime:Infinity,queryFn:()=>api(`/api/jupiter-journeys/${id}/samples/${at}`)});
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>View full snapshot</summary>{open && (raw.isError?<ErrorState error={raw.error}/>:raw.isLoading?<LoadingState/>:<JsonEvidence value={raw.data}/>)}</details>;
}
