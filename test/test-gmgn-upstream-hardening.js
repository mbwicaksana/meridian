import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { config } from "../config.js";
import { analyzeHoldersAndTraders, createGmgnTransport, discoverGmgnPools as discover, gmgnFetch as request } from "../tools/gmgn.js";
import { createGmgnAdmission } from "../gmgn-admission.js";
import { buildGmgnFunnelReport } from "../index.js";

const originalFetch = globalThis.fetch;
const originalGmgn = { ...config.gmgn };
let passed = 0;
let transport;
const gates = [];
const roots = [];
assert.equal(process.cwd(), "/work", "isolated runner required");
const gmgnFetch = (path, options) => request(path, { ...options, transport });
const discoverGmgnPools = options => discover({ ...options, transport });

function response(body, { status = 200, statusText = "", headers = {} } = {}) {
  return new Response(body, { status, statusText, headers });
}

const completeRiskStat = Object.freeze({
  top_10_holder_rate: 0,
  dev_team_hold_rate: 0,
  bot_degen_rate: 0,
  fresh_wallet_rate: 0,
  top_bundler_trader_percentage: 0,
  top_rat_trader_percentage: 0,
});
const completeHolders = [{ address: "holder-1", tags: [], amount_percentage: 0 }];
const completeTraders = [{ address: "trader-1", tags: [], buy_volume_cur: 0, sell_volume_cur: 0, sell_amount_percentage: 0 }];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok ${name}`);
  } catch (error) {
    console.error(`  not ok ${name}: ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

function setGmgnTestConfig(overrides = {}) {
  Object.assign(config.gmgn, {
    apiKey: "test-secret-api-key",
    baseUrl: "https://gmgn.test",
    requestDelayMs: 0,
    maxRetries: 0,
    ...overrides,
  });
  // Advance synthetic time through the real gate, rather than disabling weighted admission.
  let at = 1_800_000_000_000;
  let mono = 0;
  const advance = ms => { at += ms; mono += ms; };
  const rootDir = `/tmp/gmgn-upstream-${roots.length}`;
  roots.push(rootDir);
  const ready = fs.mkdir(rootDir);
  const admission = createGmgnAdmission({ rootDir, partition: "c".repeat(64),
    clock: { now: () => at, monotonic: () => mono, bootId: "upstream-test", sleep: async ms => advance(ms) }, pollMs: 1000 });
  gates.push(admission);
  transport = createGmgnTransport({ admission: {
    async acquire(options) { await ready; return admission.acquire(options); },
    async preflight() { await ready; return admission.preflight(); },
    async status() { await ready; return admission.status(); },
  }, now: () => at });
}

async function captureError(fetchImpl, options = {}) {
  globalThis.fetch = fetchImpl;
  return gmgnFetch("/v1/token/info", {
    wait: async () => {},
    signalFactory: () => AbortSignal.timeout(30_000),
    ...options,
  }).then(
    () => assert.fail("expected GMGN request to fail"),
    (error) => error
  );
}

console.log("\nMeridian v2.1.3 GMGN upstream hardening");

await test("502 HTML is bounded to status/path without body or credentials", async () => {
  setGmgnTestConfig();
  const html = "<!DOCTYPE html><html><head></head><body>Cloudflare secret page</body></html>";
  const error = await captureError(async () => response(html, { status: 502, statusText: "Bad Gateway" }));
  assert.equal(error.message, "GMGN /v1/token/info HTTP 502 (Bad Gateway)");
  assert.doesNotMatch(error.message, /doctype|html|cloudflare|test-secret/i);
  assert.ok(error.message.length <= 240);
});

await test("safe JSON detail is normalized and capped", async () => {
  setGmgnTestConfig();
  const detail = `bad\n\taddress\u0000 ${"x".repeat(300)}`;
  const error = await captureError(async () => response(JSON.stringify({ message: detail }), {
    status: 400,
    statusText: "Bad Request",
  }));
  assert.match(error.message, /^GMGN \/v1\/token\/info HTTP 400: bad address /);
  assert.doesNotMatch(error.message, /[\r\n\t\u0000]/);
  assert.equal(error.message.length, "GMGN /v1/token/info HTTP 400: ".length + 200);
});

await test("JSON detail cannot echo API keys or credential-bearing URLs", async () => {
  setGmgnTestConfig();
  for (const message of [
    "provider echoed test-secret-api-key",
    "request failed at https://user:password@gmgn.test/private",
  ]) {
    const error = await captureError(async () => response(JSON.stringify({ message }), {
      status: 400,
      statusText: "Bad Request",
    }));
    assert.equal(error.message, "GMGN /v1/token/info HTTP 400 (Bad Request)");
    assert.doesNotMatch(error.message, /test-secret|password|user:/i);
  }
});

await test("400 HTML ignores body and does not retry", async () => {
  setGmgnTestConfig({ maxRetries: 2 });
  let calls = 0;
  const error = await captureError(async () => {
    calls++;
    return response("<html>private</html>", { status: 400, statusText: "Bad Request" });
  });
  assert.equal(calls, 1);
  assert.equal(error.message, "GMGN /v1/token/info HTTP 400 (Bad Request)");
});

await test("valid JSON payload is returned unchanged", async () => {
  setGmgnTestConfig();
  const payload = { data: { symbol: "KING" } };
  globalThis.fetch = async () => response(JSON.stringify(payload));
  assert.deepEqual(await gmgnFetch("/v1/token/info", { wait: async () => {} }), payload);
});

await test("200 HTML and malformed JSON are retryable invalid responses", async () => {
  setGmgnTestConfig({ maxRetries: 1 });
  const waits = [];
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return response(calls === 1 ? "<html>challenge</html>" : "{broken");
  };
  const error = await gmgnFetch("/v1/token/info", {
    wait: async (ms) => waits.push(ms),
  }).catch((caught) => caught);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [3000]);
  assert.equal(error.message, "GMGN /v1/token/info invalid JSON response");
  assert.doesNotMatch(error.message, /challenge|broken|html/i);
});

await test("502 retries once then returns success", async () => {
  setGmgnTestConfig({ maxRetries: 2 });
  const waits = [];
  const signals = [];
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    signals.push(options.signal);
    return calls === 1
      ? response("gateway", { status: 502, statusText: "Bad Gateway" })
      : response(JSON.stringify({ ok: true }));
  };
  const result = await gmgnFetch("/v1/token/info", {
    wait: async (ms) => waits.push(ms),
    signalFactory: () => AbortSignal.timeout(30_000),
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [3000]);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

await test("503/504 exhaust the exact attempt budget without final sleep", async () => {
  for (const status of [503, 504]) {
    setGmgnTestConfig({ maxRetries: 2 });
    const waits = [];
    let calls = 0;
    const error = await captureError(async () => {
      calls++;
      return response("unavailable", { status, statusText: "Unavailable" });
    }, { wait: async (ms) => waits.push(ms) });
    assert.equal(calls, 3);
    assert.deepEqual(waits, [3000, 6000]);
    assert.match(error.message, new RegExp(`HTTP ${status}`));
  }
});

await test("408/425/500 use the same transient retry contract", async () => {
  for (const status of [408, 425, 500]) {
    setGmgnTestConfig({ maxRetries: 1 });
    const waits = [];
    let calls = 0;
    globalThis.fetch = async () => ++calls === 1
      ? response("transient", { status, statusText: "Transient" })
      : response(JSON.stringify({ ok: true }));
    const result = await gmgnFetch("/v1/token/info", { wait: async (ms) => waits.push(ms) });
    assert.deepEqual(result, { ok: true });
    assert.equal(calls, 2);
    assert.deepEqual(waits, [3000]);
  }
});

await test("401 timestamp expired retries with a fresh request while other 401 errors do not", async () => {
  setGmgnTestConfig({ maxRetries: 1 });
  const waits = [];
  const requests = [];
  globalThis.fetch = async (input) => {
    requests.push(input);
    return requests.length === 1
      ? response(JSON.stringify({ message: "timestamp expired" }), { status: 401 })
      : response(JSON.stringify({ ok: true }));
  };
  const result = await gmgnFetch("/v1/token/info", { wait: async (ms) => waits.push(ms) });
  assert.deepEqual(result, { ok: true });
  assert.equal(requests.length, 2);
  assert.deepEqual(waits, [3000]);
  assert.notStrictEqual(requests[0], requests[1], "each attempt must construct a new request URL");

  setGmgnTestConfig({ maxRetries: 1 });
  let authCalls = 0;
  const authError = await captureError(async () => {
    authCalls++;
    return response(JSON.stringify({ message: "invalid API key" }), { status: 401 });
  });
  assert.equal(authCalls, 1);
  assert.match(authError.message, /HTTP 401: invalid API key/);
});

await test("429 persists Retry-After and temporary ban defers without sleeping/retrying", async () => {
  setGmgnTestConfig({ maxRetries: 1 });
  const retryAfterWaits = [];
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? response(JSON.stringify({ message: "slow down" }), { status: 429, headers: { "retry-after": "7" } })
    : response(JSON.stringify({ ok: true }));
  const limited = await gmgnFetch("/v1/token/info", { wait: async (ms) => retryAfterWaits.push(ms) }).catch(error => error);
  assert.equal(limited.code, "deferred_rate_limit");
  assert.equal(limited.cooldown_source, "retry_after");
  assert.equal(calls, 1);
  assert.deepEqual(retryAfterWaits, []);

  setGmgnTestConfig({ maxRetries: 1 });
  const banWaits = [];
  calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? response(JSON.stringify({ message: "temporarily banned" }), { status: 403 })
    : response(JSON.stringify({ ok: true }));
  const banError = await gmgnFetch("/v1/token/info", { wait: async (ms) => banWaits.push(ms) }).catch((caught) => caught);
  assert.equal(calls, 1);
  assert.equal(banError.gmgnRateLimited, true);
  assert.deepEqual(banWaits, []);
});

await test("network and timeout failures retry safely", async () => {
  for (const kind of ["network", "timeout"]) {
    setGmgnTestConfig({ maxRetries: 1 });
    const waits = [];
    let calls = 0;
    const error = await captureError(async () => {
      calls++;
      const failure = new Error(kind === "network" ? "socket leaked-secret" : "timed out leaked-secret");
      if (kind === "timeout") failure.name = "TimeoutError";
      throw failure;
    }, { wait: async (ms) => waits.push(ms) });
    assert.equal(calls, 2);
    assert.deepEqual(waits, [3000]);
    assert.equal(error.message, `GMGN /v1/token/info ${kind === "timeout" ? "request timed out" : "network error"}`);
    assert.doesNotMatch(error.message, /leaked-secret/);
  }
});

await test("Stage 2 failure is isolated and not cached as success", async () => {
  setGmgnTestConfig({
    minMcap: 0,
    maxMcap: null,
    maxBundlerRate: 1,
    minTokenAgeHours: null,
    maxTokenAgeHours: null,
    minVolume: 0,
    minHolders: 0,
    minTotalFeeSol: 0,
    maxTop10HolderRate: 1,
    maxDevTeamHoldRate: 1,
    maxBotDegenRate: 1,
    maxFreshWalletRate: 1,
    maxRatTraderRate: 1,
    indicatorFilter: false,
    minTvl: 0,
  });
  let badInfoCalls = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/v1/market/rank") {
      return response(JSON.stringify([{ symbol: "BAD", address: "bad-mint", volume: 2 }, { symbol: "GOOD", address: "good-mint", volume: 1 }]));
    }
    if (url.pathname === "/v1/token/info" && url.searchParams.get("address") === "bad-mint") {
      badInfoCalls++;
      return response("<!DOCTYPE html><html>private</html>", { status: 502, statusText: "Bad Gateway" });
    }
    if (url.pathname === "/v1/token/info") return response(JSON.stringify({ address: url.searchParams.get('address'), holder_count: 1, total_fee: 1, stat: completeRiskStat }));
    if (url.pathname.endsWith("token_top_holders")) return response(JSON.stringify(completeHolders));
    if (url.pathname.endsWith("token_top_traders")) return response(JSON.stringify(completeTraders));
    if (url.hostname === "dlmm.datapi.meteora.ag") return response(JSON.stringify({ data: [] }));
    assert.fail(`unexpected fetch ${url.origin}${url.pathname}`);
  };

  const first = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn });
  const second = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn });
  const rejected = first.filtered_examples.find((entry) => entry.name === "BAD");
  assert.equal(first.stage_counts.s2, 1);
  assert.equal(rejected.stage, 2);
  assert.equal(rejected.reason, "GMGN /v1/token/info HTTP 502 (Bad Gateway)");
  assert.doesNotMatch(JSON.stringify(first), /doctype|private|html/i);
  assert.equal(badInfoCalls, 2, "failed token info must be evicted so the next cycle retries");
  assert.equal(second.stage_counts.s2, 1);
});

await test("Stage 1 exhaustion rejects discovery", async () => {
  setGmgnTestConfig();
  globalThis.fetch = async () => response("<html>gateway</html>", { status: 502, statusText: "Bad Gateway" });
  const error = await discoverGmgnPools({ configOverride: config.gmgn }).catch((caught) => caught);
  assert.equal(error.message, "GMGN /v1/market/rank HTTP 502 (Bad Gateway)");
});

await test("Stage 3 failure skips one token while another reaches Stage 5", async () => {
  setGmgnTestConfig({
    minMcap: 0,
    maxMcap: null,
    maxBundlerRate: 1,
    minTokenAgeHours: null,
    maxTokenAgeHours: null,
    minVolume: 0,
    minHolders: 0,
    minTotalFeeSol: 0,
    maxTop10HolderRate: 1,
    maxDevTeamHoldRate: 1,
    maxBotDegenRate: 1,
    maxFreshWalletRate: 1,
    maxRatTraderRate: 1,
    maxSniperHoldRate: 1,
    indicatorFilter: false,
    minTvl: 0,
  });
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    const mint = url.searchParams.get("address");
    if (url.pathname === "/v1/market/rank") {
      return response(JSON.stringify([{ symbol: "BAD3", address: "bad3-mint", volume: 2 }, { symbol: "GOOD3", address: "good3-mint", volume: 1 }]));
    }
    if (url.pathname === "/v1/token/info") {
      return response(JSON.stringify({ address: mint, holder_count: 1, total_fee: 1, stat: completeRiskStat }));
    }
    if (url.pathname === "/v1/market/token_top_holders" && mint === "bad3-mint") {
      return response("<html>private stage 3</html>", { status: 502, statusText: "Bad Gateway" });
    }
    if (url.pathname.endsWith("token_top_holders")) return response(JSON.stringify(completeHolders));
    if (url.pathname.endsWith("token_top_traders")) return response(JSON.stringify(completeTraders));
    if (url.hostname === "dlmm.datapi.meteora.ag") {
      return response(JSON.stringify({ data: [{ address: "pool-good3", token_x: { address: "good3-mint" }, token_y: { address: config.tokens.SOL, symbol: "SOL" }, pool_config: { bin_step: 80 } }] }));
    }
    if (url.hostname === "pool-discovery-api.datapi.meteora.ag") {
      return response(JSON.stringify({ data: [{ pool_address: "pool-good3", tvl: 10000, active_tvl: 8000, volatility: 2, unique_lps: "7", positions_created: "11", active_positions: "5", token_x: { organic_score: 70 } }] }));
    }
    assert.fail(`unexpected fetch ${url.origin}${url.pathname}`);
  };

  const result = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn });
  const rejected = result.filtered_examples.find((entry) => entry.name === "BAD3");
  assert.equal(result.stage_counts.s3, 1);
  assert.equal(result.stage_counts.s5, 1);
  assert.equal(result.pools[0].base.mint, "good3-mint");
  assert.equal(result.pools[0].timeframe, "30m");
  assert.equal(result.pools[0].unique_lps, 7);
  assert.equal(result.pools[0].positions_created, 11);
  assert.equal(result.pools[0].active_positions, 5);
  assert.equal(rejected.reason, "GMGN /v1/market/token_top_holders HTTP 502 (Bad Gateway)");
  assert.doesNotMatch(JSON.stringify(result), /private stage 3|<html/i);
});

await test("Stage 3 sequences holders before traders", async () => {
  setGmgnTestConfig({
    minMcap: 0,
    maxMcap: null,
    maxBundlerRate: 1,
    minTokenAgeHours: null,
    maxTokenAgeHours: null,
    minVolume: 0,
    minHolders: 0,
    minTotalFeeSol: 0,
    maxTop10HolderRate: 1,
    maxDevTeamHoldRate: 1,
    maxBotDegenRate: 1,
    maxFreshWalletRate: 1,
    maxRatTraderRate: 1,
    maxSniperHoldRate: 1,
    indicatorFilter: false,
    minTvl: 0,
  });
  const stage3Order = [];
  let releaseHolders;
  let markHoldersStarted;
  const holdersStarted = new Promise((resolve) => { markHoldersStarted = resolve; });
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/v1/market/rank") {
      return response(JSON.stringify([{ symbol: "ORDERED", address: "ordered-mint", volume: 1 }]));
    }
    if (url.pathname === "/v1/token/info") {
      return response(JSON.stringify({ address: url.searchParams.get('address'), holder_count: 1, total_fee: 1, stat: completeRiskStat }));
    }
    if (url.pathname.endsWith("token_top_holders")) {
      stage3Order.push("holders-start");
      markHoldersStarted();
      await new Promise((resolve) => { releaseHolders = resolve; });
      stage3Order.push("holders-finish");
      return response(JSON.stringify(completeHolders));
    }
    if (url.pathname.endsWith("token_top_traders")) {
      stage3Order.push("traders-start");
      return response(JSON.stringify(completeTraders));
    }
    if (url.hostname === "dlmm.datapi.meteora.ag") return response(JSON.stringify({ data: [] }));
    assert.fail(`unexpected fetch ${url.origin}${url.pathname}`);
  };

  const discoveryPromise = discoverGmgnPools({ limit: 1, configOverride: config.gmgn });
  await holdersStarted;
  assert.deepEqual(stage3Order, ["holders-start"]);
  releaseHolders();
  await discoveryPromise;
  assert.deepEqual(stage3Order, ["holders-start", "holders-finish", "traders-start"]);
});

await test("Stage 3 rate limit aborts discovery instead of retrying every token", async () => {
  setGmgnTestConfig({
    minMcap: 0,
    maxMcap: null,
    maxBundlerRate: 1,
    minTokenAgeHours: null,
    maxTokenAgeHours: null,
    minVolume: 0,
    minHolders: 0,
    minTotalFeeSol: 0,
    maxTop10HolderRate: 1,
    maxDevTeamHoldRate: 1,
    maxBotDegenRate: 1,
    maxFreshWalletRate: 1,
    maxRatTraderRate: 1,
    maxSniperHoldRate: 1,
    indicatorFilter: false,
    minTvl: 0,
  });
  const stage3Mints = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    const mint = url.searchParams.get("address");
    if (url.pathname === "/v1/market/rank") {
      return response(JSON.stringify([
        { symbol: "LIMITED", address: "limited-mint", volume: 2 },
        { symbol: "UNTOUCHED", address: "untouched-mint", volume: 1 },
      ]));
    }
    if (url.pathname === "/v1/token/info") {
      return response(JSON.stringify({ address: mint, holder_count: 1, total_fee: 1, stat: completeRiskStat }));
    }
    if (url.pathname.includes("token_top_")) {
      stage3Mints.push(mint);
      if (mint === "limited-mint" && url.pathname.endsWith("token_top_traders")) {
        return response(JSON.stringify({ message: "IP is temporarily banned due to repeated rate limit violations" }), { status: 429 });
      }
      return response(JSON.stringify(url.pathname.endsWith("token_top_holders") ? completeHolders : completeTraders));
    }
    assert.fail(`unexpected fetch ${url.origin}${url.pathname}`);
  };

  const error = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn }).catch((caught) => caught);
  assert.equal(error.gmgnRateLimited, true);
  assert.equal(error.code, "deferred_rate_limit");
  assert.equal(error.cooldown_source, "local_fallback");
  assert.equal(error.gmgnCoverage.incomplete, true);
  assert.equal(error.gmgnCoverage.cohort_count, 2);
  assert.ok(error.gmgnCoverage.pending_mints.includes("untouched-mint"));
  assert.ok(stage3Mints.includes("limited-mint"));
  assert.ok(!stage3Mints.includes("untouched-mint"), "remaining tokens must not repeat requests during a global ban");
});

// ─── ATH filter behavioral tests ───────────────────────────────────
// These tests exercise the real analyzeTokenInfo() through discoverGmgnPools,
// verifying that the GMGN Stage 2 ATH filter rejects, passes, and null-skips
// correctly based on athFilterPct config and upstream ath_price/price data.

function athMockFetch(tokenInfos) {
  return async (input) => {
    const url = new URL(input);
    const mint = url.searchParams.get("address");
    if (url.pathname === "/v1/market/rank") {
      return response(JSON.stringify(tokenInfos.map((t) => ({ symbol: t.symbol, address: t.mint, volume: t.volume ?? 1 }))));
    }
    if (url.pathname === "/v1/token/info") {
      const t = tokenInfos.find((ti) => ti.mint === mint);
      if (!t) assert.fail(`unexpected mint ${mint}`);
      return response(JSON.stringify({
        holder_count: 1,
        total_fee: 1,
        address: mint, price: { price: t.price },
        ath_price: t.athPrice,
        stat: completeRiskStat,
      }));
    }
    if (url.pathname.endsWith("token_top_holders")) return response(JSON.stringify(completeHolders));
    if (url.pathname.endsWith("token_top_traders")) return response(JSON.stringify(completeTraders));
    if (url.hostname === "dlmm.datapi.meteora.ag") return response(JSON.stringify({ data: [] }));
    assert.fail(`unexpected fetch ${url.origin}${url.pathname}`);
  };
}

const athBaseConfig = {
  minMcap: 0,
  maxMcap: null,
  maxBundlerRate: 1,
  minTokenAgeHours: null,
  maxTokenAgeHours: null,
  minVolume: 0,
  minHolders: 0,
  minTotalFeeSol: 0,
  maxTop10HolderRate: 1,
  maxDevTeamHoldRate: 1,
  maxBotDegenRate: 1,
  maxFreshWalletRate: 1,
  maxRatTraderRate: 1,
  indicatorFilter: false,
  minTvl: 0,
};

await test("ATH filter rejects token above threshold with correct reason", async () => {
  setGmgnTestConfig({ ...athBaseConfig, athFilterPct: -10 });
  globalThis.fetch = athMockFetch([
    { symbol: "NEARATH", mint: "near-ath", price: 0.95, athPrice: 1.0, volume: 1 },
    { symbol: "FARATH", mint: "far-ath", price: 0.50, athPrice: 1.0, volume: 2 },
  ]);
  const result = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn });
  const rejected = result.filtered_examples.find((e) => e.name === "NEARATH");
  assert.ok(rejected, "NEARATH should be in filtered_examples");
  assert.equal(rejected.stage, 2);
  assert.match(rejected.reason, /price 95% of ATH > max 90%/);
  assert.equal(result.stage_counts.s2, 1, "only FARATH should pass Stage 2");
});

await test("ATH filter passes token at or below threshold", async () => {
  setGmgnTestConfig({ ...athBaseConfig, athFilterPct: -10 });
  globalThis.fetch = athMockFetch([
    { symbol: "ATTHRESH", mint: "at-thresh", price: 0.90, athPrice: 1.0, volume: 1 },
    { symbol: "BELOW", mint: "below", price: 0.50, athPrice: 1.0, volume: 2 },
  ]);
  const result = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn });
  const s2AthRejected = result.filtered_examples.filter((e) => e.stage === 2 && /of ATH/.test(e.reason));
  assert.equal(s2AthRejected.length, 0, "neither token should be ATH-rejected at Stage 2");
  assert.equal(result.stage_counts.s2, 2, "both tokens should pass Stage 2");
});

await test("ATH filter rejects missing, zero, or null ath_price", async () => {
  setGmgnTestConfig({ ...athBaseConfig, athFilterPct: -10 });
  globalThis.fetch = athMockFetch([
    { symbol: "NOATH", mint: "no-ath", price: 1.0, athPrice: null, volume: 1 },
    { symbol: "ZEROATH", mint: "zero-ath", price: 1.0, athPrice: 0, volume: 2 },
    { symbol: "UNDEFATH", mint: "undef-ath", price: 1.0, athPrice: undefined, volume: 3 },
  ]);
  const result = await discoverGmgnPools({ limit: 3, configOverride: config.gmgn });
  const athRejected = result.filtered_examples.filter((e) => /ATH evidence unavailable/.test(e.reason));
  assert.equal(athRejected.length, 3);
  assert.equal(result.stage_counts.s2, 0);
});

await test("ATH filter disabled (null) always passes regardless of price vs ATH", async () => {
  setGmgnTestConfig({ ...athBaseConfig, athFilterPct: null });
  globalThis.fetch = athMockFetch([
    { symbol: "ABOVEATH", mint: "above-ath", price: 1.2, athPrice: 1.0, volume: 1 },
    { symbol: "ATATH", mint: "at-ath", price: 1.0, athPrice: 1.0, volume: 2 },
  ]);
  const result = await discoverGmgnPools({ limit: 2, configOverride: config.gmgn });
  const athRejected = result.filtered_examples.filter((e) => /of ATH/.test(e.reason));
  assert.equal(athRejected.length, 0, "no token should be rejected when athFilterPct is null");
  assert.equal(result.stage_counts.s2, 2);
});

await test("discovery cancellation keeps selected cohort and pending work incomplete", async () => {
  setGmgnTestConfig({ ...athBaseConfig, limit: 2, athFilterPct: null });
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async input => {
    const url = new URL(input);
    calls++;
    if (url.pathname.endsWith("/rank")) return response(JSON.stringify([
      { address: "cancel-first", symbol: "FIRST", volume: 2 },
      { address: "cancel-next", symbol: "NEXT", volume: 1 },
    ]));
    controller.abort();
    return response(JSON.stringify({ holder_count: 1, total_fee: 1, stat: completeRiskStat }));
  };
  const error = await discoverGmgnPools({ limit: 2, signal: controller.signal }).catch(error => error);
  assert.equal(error.code, "gmgn_admission_cancelled");
  assert.deepEqual(error.gmgnCoverage.cohort_mints, ["cancel-first", "cancel-next"]);
  assert.deepEqual(error.gmgnCoverage.pending_mints, ["cancel-first", "cancel-next"]);
  assert.equal(error.gmgnCoverage.stage_counts.s1, 2);
  assert.equal(error.gmgnCoverage.stage_counts.s2, 0);
  assert.equal(error.gmgnCoverage.continuation, "supersede_and_revalidate");
  assert.equal(calls, 2);
});

await test("unavailable holders JSON cannot become an empty passing risk list", async () => {
  setGmgnTestConfig({ ...athBaseConfig, limit: 1, athFilterPct: null });
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("/rank")) return response(JSON.stringify([{ address: "missing-risk", volume: 1 }]));
    if (url.pathname.endsWith("/info")) return response(JSON.stringify({ address: 'missing-risk', holder_count: 1, total_fee: 1, stat: completeRiskStat }));
    if (url.pathname.endsWith("token_top_holders")) return response(JSON.stringify({ data: null }));
    if (url.pathname.endsWith("token_top_traders")) return response(JSON.stringify(completeTraders));
    assert.fail("missing risk must not reach pool discovery");
  };
  const result = await discoverGmgnPools({ limit: 1 });
  assert.equal(result.stage_counts.s3, 0);
  assert.match(result.filtered_examples[0].reason, /required list evidence unavailable/);
});

await test("missing, null, and nonfinite token risk metrics fail closed while authentic zero passes", async () => {
  const fields = Object.keys(completeRiskStat);
  const variants = fields.flatMap((field) => [
    { field, kind: "missing", value: undefined },
    { field, kind: "null", value: null },
    { field, kind: "nonfinite", value: "Infinity" },
  ]);
  setGmgnTestConfig({ ...athBaseConfig, limit: variants.length, enrichLimit: variants.length, athFilterPct: null });
  globalThis.fetch = async input => {
    const url = new URL(input);
    const mint = url.searchParams.get("address");
    if (url.pathname.endsWith("/rank")) return response(JSON.stringify([
      ...variants.map(({ field, kind }, index) => ({ address: `${field}-${kind}`, volume: variants.length - index })),
      { address: "complete-zero", volume: 0 },
    ]));
    if (url.pathname.endsWith("/info")) {
      const stat = { ...completeRiskStat };
      if (mint !== "complete-zero") {
        const variant = variants.find(({ field, kind }) => mint === `${field}-${kind}`);
        if (variant.kind === "missing") delete stat[variant.field];
        else stat[variant.field] = variant.value;
      }
      return response(JSON.stringify({ address: mint, holder_count: 1, total_fee: 0, stat }));
    }
    if (url.pathname.endsWith("token_top_holders")) return response(JSON.stringify(completeHolders));
    if (url.pathname.endsWith("token_top_traders")) return response(JSON.stringify(completeTraders));
    if (url.hostname === "dlmm.datapi.meteora.ag") return response(JSON.stringify({ data: [] }));
    assert.fail(`unexpected fetch ${url.origin}${url.pathname}`);
  };

  const result = await discoverGmgnPools({ limit: variants.length + 1 });
  assert.equal(result.stage_counts.s2, 1, "only complete finite zero risk evidence may pass Stage 2");
  for (const { field, kind } of variants) {
    const rejected = result.filtered_examples.find(entry => entry.name === `${field}-${kind}`);
    assert.equal(rejected?.stage, 2);
    assert.match(rejected?.reason || "", new RegExp(`${field}.*unavailable`));
  }
});

await test("empty or semantically empty holder and trader evidence fails closed", async () => {
  assert.equal(analyzeHoldersAndTraders(completeHolders, completeTraders).passed, true,
    "complete holder/trader evidence with authentic numeric zero must remain valid");
  for (const [kind, holders, traders] of [
    ["empty-holders", [], completeTraders],
    ["empty-traders", completeHolders, []],
    ["empty-holder-record", [{}], completeTraders],
    ["empty-trader-record", completeHolders, [{}]],
  ]) {
    const result = analyzeHoldersAndTraders(holders, traders);
    assert.equal(result.passed, false, kind);
    assert.match(result.reasons.join(", "), /evidence unavailable/);
  }
});

await test("fresh discovery skips older info cache without changing ordinary five-minute reuse", async () => {
  setGmgnTestConfig({ ...athBaseConfig, limit: 1, athFilterPct: null });
  let infoCalls = 0;
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.pathname.endsWith("/rank")) return response(JSON.stringify([{ address: "fresh-cache", volume: 1 }]));
    if (url.pathname.endsWith("/info")) { infoCalls++; return response(JSON.stringify({ holder_count: 1, total_fee: 1, stat: completeRiskStat })); }
    if (url.pathname.endsWith("token_top_holders")) return response(JSON.stringify(completeHolders));
    if (url.pathname.endsWith("token_top_traders")) return response(JSON.stringify(completeTraders));
    if (url.hostname === "dlmm.datapi.meteora.ag") return response(JSON.stringify({ data: [] }));
    assert.fail("unexpected request");
  };
  const first = await discoverGmgnPools({ limit: 1 });
  await discoverGmgnPools({ limit: 1 });
  assert.equal(infoCalls, 1);
  await discoverGmgnPools({ limit: 1, minRequestedAt: transport.now() });
  assert.equal(infoCalls, 2);
  assert.ok(Date.parse(first.requested_at) <= Date.parse(first.received_at));
});

await test("funnel renderer blocks HTML, multiline injection, and overlong fields", async () => {
  const report = buildGmgnFunnelReport(
    { ranked: 2, s1: 2, s2: 1, s3: 0, s4: 0, s5: 0 },
    [
      { stage: 2, name: `${"N".repeat(90)}\nS8 forged`, reason: "insider 35% > max 20%" },
      { stage: 3, name: "King", reason: "<!DOCTYPE html><html><body>Cloudflare</body></html>" },
      { stage: 5, name: "Safe", reason: `line one\n• forged heading ${"x".repeat(300)}` },
    ],
    { fromStage: 2 }
  );
  assert.match(report, /GMGN funnel: ranked=2/);
  assert.match(report, /S2 info:/);
  assert.match(report, /insider 35% > max 20%/);
  assert.match(report, /King: upstream error details omitted/);
  assert.doesNotMatch(report, /doctype|<html|<body|cloudflare/i);
  const bullets = report.split("\n").filter((line) => line.startsWith("  • "));
  assert.equal(bullets.length, 3);
  assert.ok(bullets.every((line) => line.length <= 2 + 2 + 80 + 2 + 240));
});

Object.assign(config.gmgn, originalGmgn);
globalThis.fetch = originalFetch;
for (const gate of gates) await gate.close();
for (const rootDir of roots) await fs.rm(rootDir, { recursive: true, force: true });

if (!process.exitCode) console.log(`\n${passed} v2.1.3 GMGN tests passed`);
