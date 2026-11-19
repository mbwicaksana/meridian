import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { test } from "node:test";
import { createGmgnAdmission } from "../gmgn-admission.js";
import { createGmgnTransport, fetchFreshGmgnTokenAgeEvidence, getGmgnObservation } from "../tools/gmgn.js";

const tick = () => new Promise(resolve => setTimeout(resolve, 2));
async function until(check) {
  for (let i = 0; i < 1000; i++) { if (await check()) return; await tick(); }
  assert.fail("condition did not settle");
}
const json = value => new Response(JSON.stringify(value));

async function fixture(t, fetchImpl, settings = {}) {
  assert.equal(process.cwd(), "/work", "isolated runner required");
  const rootDir = await fs.mkdtemp("/tmp/v290-transport-");
  let wall = 1_800_000_000_000;
  let mono = 0;
  const timers = new Map();
  const clock = { now: () => wall, monotonic: () => mono, bootId: "transport-test" };
  const advance = ms => {
    wall += ms; mono += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= wall) { timers.delete(id); timer.fn(); }
  };
  const gate = createGmgnAdmission({ rootDir, partition: "b".repeat(64), clock, random: () => 0, pollMs: 1 });
  const transport = createGmgnTransport({ admission: gate, fetchImpl, now: clock.now,
    getSettings: () => ({ baseUrl: "https://gmgn.test", requestDelayMs: 0, maxRetries: 0, ...settings }),
    getKey: () => "synthetic-transport-key", wait: async ms => advance(ms),
    setTimer: (fn, ms) => { const id = {}; timers.set(id, { fn, at: wall + ms }); return id; },
    clearTimer: id => timers.delete(id),
  });
  await gate.status();
  t.after(async () => { await until(async () => !(await gate.status()).active && !(await gate.status()).queued); await gate.close(); await fs.rm(rootDir, { recursive: true, force: true }); });
  return { gate, transport, advance, now: clock.now };
}

test("real weighted gate charges concurrent heavy/light attempts and retry timestamps after admission", async t => {
  const starts = [];
  const h = await fixture(t, async url => {
    starts.push({ path: url.pathname, at: h.now(), timestamp: url.searchParams.get("timestamp") });
    return starts.length === 1 ? new Response("bad", { status: 502 }) : json({ ok: true });
  }, { maxRetries: 1 });
  const a = h.transport.fetch("/v1/market/token_top_holders");
  const b = h.transport.fetch("/v1/token/info");
  await until(async () => (await h.gate.status()).queued === 2);
  assert.equal(starts.length, 0);
  h.advance(1250);
  await until(() => starts.length >= 2);
  h.advance(1250);
  await Promise.all([a, b]);
  assert.deepEqual(starts.map(x => x.path), ["/v1/market/token_top_holders", "/v1/token/info", "/v1/market/token_top_holders"]);
  assert.ok(starts.every(x => Number(x.timestamp) === Math.floor(x.at / 1000)));
  assert.ok(starts[2].at > starts[0].at);
});

test("semantic sharing preserves observation and independent cancellation/fresh generations", async t => {
  const releases = [];
  const signals = [];
  const h = await fixture(t, async (_url, options) => {
    signals.push(options.signal);
    return new Promise(resolve => releases.push(() => resolve(json({ data: { address: "mint" } }))));
  });
  h.advance(1250);
  const controller = new AbortController();
  const params = { chain: "sol", address: "mint", filters: ["b", "a"], timestamp: 1 };
  const a = h.transport.fetch("/v1/token/info", { params, signal: controller.signal });
  const cancelled = assert.rejects(a, { code: "gmgn_admission_cancelled" });
  const b = h.transport.fetch("/v1/token/info", { params: { filters: ["a", "b"], address: "mint", chain: "sol", client_id: "ignored" } });
  await until(() => releases.length === 1);
  const firstAt = h.now();
  controller.abort(); await cancelled;
  assert.equal(signals[0].aborted, false);
  h.advance(1);
  const c = h.transport.fetch("/v1/token/info", { params, minRequestedAt: h.now() });
  const d = h.transport.fetch("/v1/token/info", { params, minRequestedAt: h.now() });
  releases[0]();
  const result = await b;
  assert.equal(Date.parse(getGmgnObservation(result).requestedAt), firstAt);
  await until(() => releases.length === 2);
  releases[1]();
  assert.strictEqual(await c, await d);
  assert.equal(releases.length, 2);
});

test("subscriber deadline releases caller but not an abort-ignoring transport lease", async t => {
  let release;
  let calls = 0;
  const h = await fixture(t, async () => {
    calls++;
    if (calls === 1) await new Promise(resolve => { release = resolve; });
    return json({ ok: true });
  });
  h.advance(1250);
  const a = h.transport.fetch("/v1/token/info", { deadlineAt: h.now() + 10 });
  const expired = assert.rejects(a, { code: "gmgn_admission_deadline" });
  await until(() => release);
  h.advance(10); await expired;
  const b = h.transport.fetch("/v1/market/rank");
  await until(async () => (await h.gate.status()).queued === 1);
  h.advance(5000);
  assert.equal(calls, 1);
  assert.equal((await h.gate.status()).active, true);
  release(); await b;
  assert.equal(calls, 2);
});

test("oversized and cancelled bodies retain occupancy until cancellation settles", async t => {
  let cancelDone;
  let calls = 0;
  const h = await fixture(t, async () => {
    if (++calls > 1) return json({ ok: true });
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)); },
      cancel() { return new Promise(resolve => { cancelDone = resolve; }); },
    }));
  });
  h.advance(1250);
  const first = h.transport.fetch("/v1/token/info");
  const rejected = assert.rejects(first, /body limit exceeded/);
  await until(() => cancelDone);
  const second = h.transport.fetch("/v1/market/rank");
  await until(async () => (await h.gate.status()).queued === 1);
  assert.equal(calls, 1);
  cancelDone(); await rejected; await second;
});

test("all structured rate-limit responses persist reset before exit, even HTTP 200/final attempt", async t => {
  for (const [status, body] of [[429, {}], [200, { code: "RATE_LIMIT_EXCEEDED" }],
    [200, { error: { code: "RATE_LIMIT_BANNED" } }], [403, { message: "IP is temporarily banned" }]]) {
    let calls = 0;
    const h = await fixture(t, async () => {
      calls++;
      return new Response(JSON.stringify({ ...body, reset_at: (h.now() + 90000) / 1000 }), { status, headers: { "Retry-After": "7" } });
    });
    h.advance(1250);
    await assert.rejects(h.transport.fetch("/v1/token/info"), error => {
      assert.equal(error.code, "deferred_rate_limit");
      assert.equal(error.gmgnRateLimited, true);
      assert.equal(error.cooldown_source, "body_reset_at");
      assert.equal(error.retry_at, new Date(h.now() + 92000).toISOString());
      assert.doesNotMatch(error.message, /temporarily|synthetic|https/);
      return true;
    });
    await assert.rejects(fetchFreshGmgnTokenAgeEvidence("mint", { transport: h.transport }), { code: "deferred_rate_limit" });
    assert.equal(calls, 1);
  }
});

test("age evidence records actual dispatch after queued admission", async t => {
  const h = await fixture(t, async () => json({ data: { address: "mint", creation_timestamp: 1700000000 } }));
  const before = h.now();
  const evidence = fetchFreshGmgnTokenAgeEvidence("mint", { transport: h.transport });
  await until(async () => (await h.gate.status()).queued === 1);
  h.advance(1000);
  const result = await evidence;
  assert.equal(Date.parse(result.requestedAt), before + 1000);
  assert.equal(result.responseMint, "mint");
});

test("invalid settings and unknown endpoint cannot bypass admission", async t => {
  for (const settings of [{ requestDelayMs: -1 }, { requestDelayMs: "0" }, { requestDelayMs: null },
    { requestDelayMs: Infinity }, { maxRetries: -1 }, { maxRetries: 1.5 }, { maxRetries: "2" }]) {
    const h = await fixture(t, () => assert.fail("must not dispatch"), settings);
    await assert.rejects(h.transport.fetch("/v1/token/info"), { code: "gmgn_admission_config" });
  }
  const h = await fixture(t, () => assert.fail("must not dispatch"));
  await assert.rejects(h.transport.fetch("/v1/unreviewed"), { code: "gmgn_admission_config" });
});

test("cooperative dispatch timeout retries through admission; ignoring timeout retains lease", async t => {
  let calls = 0;
  const h = await fixture(t, async (_url, { signal }) => {
    if (++calls > 1) return json({ ok: true });
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError"))));
  }, { maxRetries: 1 });
  h.advance(1250);
  const result = h.transport.fetch("/v1/token/info");
  await until(() => calls === 1);
  h.advance(30000);
  assert.deepEqual(await result, { ok: true });
  assert.equal(calls, 2);

  let release;
  const stuck = await fixture(t, async () => {
    await new Promise(resolve => { release = resolve; });
    return json({ ok: true });
  });
  stuck.advance(1250);
  const failure = assert.rejects(stuck.transport.fetch("/v1/token/info"), /timed out/);
  await until(() => release);
  stuck.advance(30000); stuck.advance(1000);
  await failure;
  assert.equal((await stuck.gate.status()).active, true);
  release();
});

test("different chain, limits, sort, tags and write requests never share; subscriber cap is explicit", async t => {
  const h = await fixture(t, async () => json({ ok: true }));
  const controller = new AbortController();
  const requests = [
    { params: { chain: "sol", address: "mint", limit: 100 } },
    { params: { chain: "eth", address: "mint", limit: 100 } },
    { params: { chain: "sol", address: "mint", limit: 20 } },
    { params: { chain: "sol", address: "mint", limit: 100, order_by: "profit" } },
    { params: { chain: "sol", address: "mint", limit: 100, tags: ["kol"] } },
    { method: "POST", body: { a: 1 } }, { method: "POST", body: { a: 1 } },
  ].map(options => assert.rejects(h.transport.fetch("/v1/token/info", { ...options, signal: controller.signal }), { code: "gmgn_admission_cancelled" }));
  await until(async () => (await h.gate.status()).queued === 7);
  controller.abort(); await Promise.all(requests);
  const all = new AbortController();
  const same = Array.from({ length: 64 }, () => assert.rejects(h.transport.fetch("/v1/token/info", { signal: all.signal }), { code: "gmgn_admission_cancelled" }));
  await assert.rejects(h.transport.fetch("/v1/token/info"), { code: "gmgn_admission_queue_full" });
  all.abort(); await Promise.all(same);
});

test("queued freshness request deadline does not expire another consumer", async t => {
  let calls = 0;
  const h = await fixture(t, async () => { calls++; return json({ ok: true }); });
  const first = h.transport.fetch("/v1/token/info", { deadlineAt: h.now() + 100 });
  const expired = assert.rejects(first, { code: "gmgn_admission_deadline" });
  const second = h.transport.fetch("/v1/token/info", { deadlineAt: h.now() + 1000 });
  await until(async () => (await h.gate.status()).queued === 1);
  h.advance(100); await expired;
  assert.equal(calls, 0);
  h.advance(150);
  await second;
  assert.equal(calls, 1);
});

test("later recovery probe cannot reopen on HTTP-200 failure and exhaustion keeps next probe closed", async t => {
  let calls = 0;
  const h = await fixture(t, async () => {
    calls++;
    if (calls === 1) return new Response("{}", { status: 429, headers: { "Retry-After": "2" } });
    if (calls === 2) return json({ success: false, code: "UPSTREAM_FAILURE", error: "unavailable" });
    return json({ ok: true });
  });
  h.advance(1250);
  await assert.rejects(h.transport.fetch("/v1/token/info"), { code: "deferred_rate_limit" });
  h.advance(4000);
  await assert.rejects(h.transport.fetch("/v1/token/info"), /HTTP 200/);
  assert.equal((await h.gate.status()).blocked, true);
  assert.equal((await h.gate.status()).retry_at, h.now() + 30000);
  await assert.rejects(h.transport.fetch("/v1/market/rank"), { code: "deferred_rate_limit" });
  h.advance(30000);
  await h.transport.fetch("/v1/token/info");
  assert.equal((await h.gate.status()).blocked, false);
});

test("body-only reset wins over missing headers; malformed 429 uses fallback and blocks immediately", async t => {
  for (const malformed of [false, true]) {
    const h = await fixture(t, async () => new Response(malformed ? "<html>private</html>" :
      JSON.stringify({ reset_at: (h.now() + 10000) / 1000 }), { status: 429 }));
    h.advance(1250);
    await assert.rejects(h.transport.fetch("/v1/token/info"), error => {
      assert.equal(error.cooldown_source, malformed ? "local_fallback" : "body_reset_at");
      assert.equal(Date.parse(error.retry_at), h.now() + (malformed ? 302000 : 12000));
      return true;
    });
  }
});

test("force-fresh age never joins a read dispatched before invocation", async t => {
  const releases = [];
  const h = await fixture(t, async () => new Promise(resolve => releases.push(() => resolve(json({ address: "mint", creation_timestamp: 1700000000 })))));
  h.advance(1250);
  const old = h.transport.fetch("/v1/token/info", { params: { chain: "sol", address: "mint" } });
  await until(() => releases.length === 1);
  const originalAt = h.now();
  h.advance(1);
  const fresh = fetchFreshGmgnTokenAgeEvidence("mint", { transport: h.transport });
  releases[0](); await old;
  await until(() => releases.length === 2);
  releases[1]();
  const evidence = await fresh;
  assert.ok(Date.parse(evidence.requestedAt) > originalAt);
});

test("deadline during known 429 body persists cooldown before caller exits and retains body lease", async t => {
  let releaseCancel;
  const h = await fixture(t, async () => new Response(new ReadableStream({
    cancel() { return new Promise(resolve => { releaseCancel = resolve; }); },
  }), { status: 429 }));
  h.advance(1250);
  const first = h.transport.fetch("/v1/token/info", { deadlineAt: h.now() + 100 });
  const expired = assert.rejects(first, { code: "gmgn_admission_deadline" });
  await until(async () => (await h.gate.status()).active);
  // Allow the fetch continuation to receive headers and start its body read.
  await tick();
  h.advance(100); await expired;
  assert.equal((await h.gate.status()).blocked, true);
  assert.equal((await h.gate.status()).active, true);
  await assert.rejects(h.transport.fetch("/v1/market/rank"), { code: "deferred_rate_limit" });
  await until(() => releaseCancel);
  releaseCancel();
});

test("captured credential remains redacted even with injected or rotated settings", async t => {
  const h = await fixture(t, async () => new Response(JSON.stringify({ message: "echo synthetic-transport-key" }),
    { status: 400, statusText: "synthetic-transport-key" }));
  h.advance(1250);
  await assert.rejects(h.transport.fetch("/v1/token/info"), error => {
    assert.equal(error.message, "GMGN /v1/token/info HTTP 400");
    return true;
  });
});
