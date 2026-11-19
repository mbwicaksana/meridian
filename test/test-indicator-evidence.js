import assert from "node:assert/strict";
import { indicatorNumber, validateIndicatorEvidence, indicatorFailureReason } from "../indicator-evidence.js";
const valid = {latest:{candle:{close:2},rsi:{value:0},bollinger:{lower:1,middle:2,upper:3},supertrend:{value:1,direction:"bullish"},states:{supertrendBreakUp:false}}};
assert.equal(validateIndicatorEvidence(valid),valid);
for (const v of [null,undefined,"",false,NaN,Infinity]) assert.equal(indicatorNumber(v),null);
for (const v of [null,undefined,"",false,-1,101]) {const x=structuredClone(valid);x.latest.rsi.value=v;assert.throws(()=>validateIndicatorEvidence(x));}
for (const edit of [x=>x.latest.candle.close=0,x=>x.latest.bollinger.middle=null,x=>x.latest.bollinger.lower=4,x=>x.latest.supertrend.direction="unknown",x=>x.latest.states.supertrendBreakUp="false"]) {const x=structuredClone(valid);edit(x);assert.throws(()=>validateIndicatorEvidence(x));}
assert.throws(()=>validateIndicatorEvidence({}));
for (const lower of [-3.545049e-6, 0]) {
  const x = structuredClone(valid);
  x.latest.bollinger = { lower, middle: 7.527971e-6, upper: 1.8600991e-5 };
  x.latest.supertrend.direction = "bearish";
  assert.equal(validateIndicatorEvidence(x), x);
  assert.equal(x.latest.supertrend.direction, "bearish");
}
for (const value of [null, undefined, "", false, NaN, Infinity]) {
  const x = structuredClone(valid); x.latest.bollinger.lower = value;
  assert.throws(() => validateIndicatorEvidence(x), /bollinger.lower/);
}
assert.throws(() => validateIndicatorEvidence({}), { code: "INDICATOR_FIELD_MISSING" });
assert.equal(indicatorFailureReason({name:"TimeoutError"}), "Indicator request timed out");
assert.equal(indicatorFailureReason({name:"AbortError"}), "Indicator request cancelled");
assert.equal(indicatorFailureReason({code:"INDICATOR_HTTP_ERROR",status:503}), "Indicator API HTTP 503");
assert.equal(indicatorFailureReason({code:"INDICATOR_RESPONSE_INVALID"}), "Indicator API returned invalid JSON");
assert.equal(indicatorFailureReason(new Error("secret upstream URL")), "Indicator request failed");
console.log("Indicator evidence validation passed");
