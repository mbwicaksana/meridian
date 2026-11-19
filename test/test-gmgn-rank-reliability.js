import assert from "node:assert/strict";
import test from "node:test";
import { fetchBoundedGmgnRank, uniqueGmgnRankTokens } from "../tools/gmgn.js";

const tokens = (count, prefix = "mint") => Array.from({ length: count }, (_, index) => ({
  address: `${prefix}-${index}`,
  symbol: `T${index}`,
  volume: count - index,
}));

test("rank normalization keeps first occurrence of each non-empty mint", () => {
  const first = tokens(2);
  assert.deepEqual(uniqueGmgnRankTokens({ data: { rank: [first[0], first[0], null, { address: "" }, first[1]] } }), first);
});

test("20 unique mints do not trigger semantic retry", async () => {
  let calls = 0;
  const selected = await fetchBoundedGmgnRank({}, { request: async () => { calls++; return tokens(20); }, emit: () => {} });
  assert.equal(calls, 1);
  assert.equal(selected.length, 20);
});

test("configured rank limit below 20 does not force an impossible retry", async () => {
  let calls = 0;
  const selected = await fetchBoundedGmgnRank({ limit: 5 }, {
    request: async () => { calls++; return tokens(5); }, emit: () => {},
  });
  assert.equal(calls, 1);
  assert.equal(selected.length, 5);
});

test("short rank retries once without nested transport retries and selects larger response", async () => {
  const calls = [];
  const selected = await fetchBoundedGmgnRank({ limit: 100 }, {
    request: async (_path, options) => {
      calls.push(options);
      return calls.length === 1 ? tokens(19, "first") : tokens(25, "second");
    },
    emit: () => {},
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].maxRetriesOverride, undefined);
  assert.equal(calls[1].maxRetriesOverride, 0);
  assert.equal(selected.length, 25);
  assert.match(selected[0].address, /^second-/);
});

test("duplicates do not satisfy threshold and ties retain first response", async () => {
  const first = tokens(19, "first");
  let calls = 0;
  const selected = await fetchBoundedGmgnRank({}, {
    request: async () => ++calls === 1 ? [...first, first[0], first[1]] : tokens(19, "second"),
    emit: () => {},
  });
  assert.equal(calls, 2);
  assert.equal(selected[0].address, first[0].address);
});

test("ordinary retry failure retains first response and rate limit aborts", async () => {
  const first = tokens(12);
  let calls = 0;
  const retained = await fetchBoundedGmgnRank({}, {
    request: async () => { if (++calls === 1) return first; throw new Error("gateway failed"); },
    emit: () => {},
  });
  assert.deepEqual(retained, first);

  calls = 0;
  const rateLimit = Object.assign(new Error("429"), { gmgnRateLimited: true });
  await assert.rejects(() => fetchBoundedGmgnRank({}, {
    request: async () => { if (++calls === 1) return first; throw rateLimit; },
    emit: () => {},
  }), rateLimit);
  assert.equal(calls, 2);
});

test("rank retry propagates freshness/context and cannot hide deadline deferral", async () => {
  const signal = new AbortController().signal;
  const options = { signal, deadlineAt: 1900000000000, minRequestedAt: 1800000000000, consumer: "deploy_age" };
  const calls = [];
  await assert.rejects(fetchBoundedGmgnRank({}, {
    ...options, emit: () => {}, request: async (_path, context) => {
      calls.push(context);
      if (calls.length === 1) return tokens(2);
      throw Object.assign(new Error("deadline"), { code: "gmgn_admission_deadline" });
    },
  }), { code: "gmgn_admission_deadline" });
  for (const context of calls) for (const [key, value] of Object.entries(options)) assert.equal(context[key], value);
  assert.equal(calls.length, 2);
});
