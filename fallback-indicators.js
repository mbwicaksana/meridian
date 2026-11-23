import { validateIndicatorEvidence } from './indicator-evidence.js';

// Only the contiguous suffix ending on the most recently CLOSED 15m bucket is evidence.
export function fromClosedCandles(rows, end, length = 2) {
  if (!Number.isInteger(length) || length < 1 || length > 100) throw Error('invalid RSI length');
  const byTime = new Map();
  for (const row of rows) {
    const [t,o,h,l,c] = row.map(Number);
    if (t >= end) continue;
    if (byTime.has(t) || !Number.isInteger(t) || t % 900 || ![o,h,l,c].every(n=>Number.isFinite(n)&&n>0) || l>Math.min(o,c) || h<Math.max(o,c)) throw Error('invalid OHLC');
    byTime.set(t,{time:t,open:o,high:h,low:l,close:c});
  }
  const candles=[];
  for(let t=end-900;byTime.has(t);t-=900) candles.unshift(byTime.get(t));
  if(candles.length<Math.max(20,length+1)) throw Error(`insufficient contiguous candles: ${candles.length}`);
  let atr=0,gain=0,loss=0,upper,lower,bull=true,previousBull;
  candles.forEach(({high,low,close},i)=>{
    const prev=candles[i-1]?.close??close;
    const tr=Math.max(high-low,Math.abs(high-prev),Math.abs(low-prev));
    atr=i<10?atr+tr/10:(9*atr+tr)/10;
    const delta=close-prev;
    gain=(i<=length?gain:gain*(length-1)/length)+Math.max(0,delta)/length;
    loss=(i<=length?loss:loss*(length-1)/length)+Math.max(0,-delta)/length;
    if(i<9)return;
    const u=(high+low)/2+3*atr,l=(high+low)/2-3*atr;
    upper=i===9||u<upper||prev>upper?u:upper;
    lower=i===9||l>lower||prev<lower?l:lower;
    previousBull=bull;bull=bull?close>=lower:close>upper;
  });
  const closes=candles.slice(-20).map(c=>c.close),middle=closes.reduce((a,b)=>a+b,0)/20;
  const width=2*Math.sqrt(closes.reduce((a,b)=>a+(b-middle)**2,0)/20);
  return validateIndicatorEvidence({candles,latest:{candle:candles.at(-1),bollinger:{middle,lower:middle-width,upper:middle+width},rsi:{value:loss===0?100:100-100/(1+gain/loss)},supertrend:{value:bull?lower:upper,direction:bull?'bullish':'bearish'},states:{supertrendBreakUp:bull&&!previousBull,supertrendBreakDown:!bull&&previousBull}}});
}
