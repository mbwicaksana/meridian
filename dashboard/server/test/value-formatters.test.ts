import assert from "node:assert/strict";
import test from "node:test";
// Pure formatting module only; no browser or application bootstrap.
const { number, usd, pct, share, ratePct, points, price, duration, range, dateTime, numeric } = await import(new URL("../../client/src/api.ts", import.meta.url).href);

test("missing numeric evidence and booleans never format as zero", () => {
  for (const value of [null, undefined, "", "  ", false, true, [], {}, NaN, Infinity]) {
    for (const formatter of [number, usd, pct, share, ratePct, points, price, duration]) assert.equal(formatter(value), "—");
    assert.equal(range([value, 1]), null);
    assert.equal(range([1, value]), null);
  }
  assert.equal(numeric(null), NaN);
  assert.equal(number(0), "0");
  assert.equal(usd(0), "$0.00");
  assert.equal(price(0), "0");
  assert.equal(number("12.5"), "12.5");
  assert.equal(dateTime(null), "—");
  assert.equal(dateTime(false), "—");
  assert.match(dateTime(0), /1970/);
});
