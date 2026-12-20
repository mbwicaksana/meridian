import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {api, numeric, pct, usd} from './api';

export type Currency = 'SOL' | 'USD';
const key = 'meridian-reporting-currency';

export function useReportingCurrency() {
  const [choice, setChoice] = useState(() => localStorage.getItem(key));
  const meta = useQuery({queryKey:['/api/meta'],queryFn:()=>api<{solMode?:boolean}>('/api/meta'), staleTime:60_000});
  const unit:Currency = choice==='USD'||choice==='SOL' ? choice : meta.data?.solMode ? 'SOL' : 'USD';
  const selector = <div className="pnl-switch currency-switch" role="group" aria-label="Reporting currency">
    {(['SOL','USD'] as const).map(value=><button type="button" key={value} aria-pressed={unit===value}
      onClick={()=>{localStorage.setItem(key,value);setChoice(value);}}>{value}</button>)}
  </div>;
  return {unit, selector, ready: !!choice||!meta.isLoading};
}

export function money(value:unknown, unit:Currency, short=false) {
  const n=numeric(value);
  if (!Number.isFinite(n)) return '—';
  if (unit==='USD') return usd(n);
  const digits=short ? (Math.abs(n)<.001 ? 7 : 4) : 8;
  const formatted=n!==0 && Math.abs(n)<10**-digits ? n.toExponential(1)
    : n.toLocaleString('en-US',{minimumFractionDigits:4,maximumFractionDigits:digits});
  return short ? formatted : `${formatted} SOL`;
}

export function returnPct(value:unknown) {
  const n=numeric(value);
  if (n !== 0 && Math.abs(n) < 0.01) return `${n > 0 ? '+' : '−'}<0.01%`;
  return pct(n);
}

export function Coverage({missing}:{missing:unknown}) {
  return numeric(missing)>0 ? <p className="muted">Partial SOL totals · {String(missing)} unverified {Number(missing)===1?'close':'closes'} excluded.</p> : null;
}
