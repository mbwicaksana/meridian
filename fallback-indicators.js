import { indicatorNumber, validateIndicatorEvidence } from './indicator-evidence.js';

export function closed15mEnd() {
  return Math.floor(Date.now() / 900_000) * 900;
}

// Only the contiguous suffix ending on the most recently CLOSED 15m bucket is evidence.
export function fromClosedCandles(rows, end, length = 2, options = {}) {
  const { adaptiveBollingerEnabled = false, minIndicatorCandles = 16, bollingerPeriod = 20 } = options;
  if (typeof adaptiveBollingerEnabled !== 'boolean' || !Number.isInteger(bollingerPeriod) ||
      !Number.isInteger(minIndicatorCandles) || minIndicatorCandles < 10 ||
      minIndicatorCandles > bollingerPeriod || bollingerPeriod > 298) {
    throw Object.assign(new Error('Invalid Bollinger configuration'), {code: 'INDICATOR_CONFIG_INVALID'});
  }
  if (!Number.isInteger(length) || length < 1 || length > 100) throw Error('invalid RSI length');
  if (!Number.isSafeInteger(end) || end <= 0 || end % 900 || !Array.isArray(rows)) throw Error('invalid candle window');
  const byTime = new Map();
  for (const row of rows) {
    if (!Array.isArray(row)) throw Error('invalid OHLC');
    const t = indicatorNumber(row[0]);
    if (!Number.isSafeInteger(t) || t <= 0 || t % 900) throw Error('invalid candle timestamp');
    if (t >= end) continue;
    if (byTime.has(t)) throw Error('invalid OHLC: duplicate candle');
    byTime.set(t,row);
  }
  const candles=[];
  for(let t=end-900;byTime.has(t);t-=900) {
    const [o,h,l,c] = byTime.get(t).slice(1,5).map(indicatorNumber);
    if (![o,h,l,c].every(n=>Number.isFinite(n)&&n>0) || l>Math.min(o,c) || h<Math.max(o,c)) throw Error('invalid OHLC');
    candles.unshift({time:t,open:o,high:h,low:l,close:c});
  }
  const minimum = Math.max(length + 1, adaptiveBollingerEnabled ? minIndicatorCandles : bollingerPeriod);
  if (candles.length < minimum) {
    throw Object.assign(new Error(`insufficient contiguous candles: ${candles.length}/${minimum}`), {
      code: 'INDICATOR_HISTORY_SHORT', available: candles.length, required: minimum,
    });
  }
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
  const period = Math.min(candles.length, bollingerPeriod);
  const closes = candles.slice(-period).map(c => c.close);
  const middle = closes.reduce((a,b) => a+b, 0) / period;
  const width = 2 * Math.sqrt(closes.reduce((a,b) => a+(b-middle)**2, 0) / period);
  return validateIndicatorEvidence({candles, latest: {
    candle: candles.at(-1), previousCandle: candles.at(-2),
    bollinger: {period, middle, lower: middle-width, upper: middle+width},
    rsi: {value: loss===0 ? 100 : 100-100/(1+gain/loss)},
    supertrend: {value: bull ? lower : upper, direction: bull ? 'bullish' : 'bearish'},
    states: {supertrendBreakUp: bull&&!previousBull, supertrendBreakDown: !bull&&previousBull},
  }});
}
