import assert from "node:assert/strict";
import test from "node:test";
import { createHeliusUsage } from "../src/helius.js";

test("usage cache coalesces requests, expires and excludes prepaid from plan percentage", async () => {
  let calls = 0, now = 0;
  const get = createHeliusUsage(() => ({ projectId: "project", apiKey: "secret" }), (async (_url, init) => {
    calls++;
    assert.equal((init?.headers as Record<string, string>)["X-Api-Key"], "secret");
    return Response.json({ creditsUsed: 70, creditsRemaining: 50, prepaidCreditsUsed: 20, prepaidCreditsRemaining: 10,
      subscriptionDetails: { creditsLimit: 100, plan: "free" }, creditCycle: { end: "2026-11-01" } });
  }) as typeof fetch, () => now);
  const [a, b] = await Promise.all([get(), get()]);
    assert.deepEqual(a, b); assert.equal(calls, 1); assert.equal(a.usagePct, 50); assert.equal(a.status, "ok");
  assert.equal(JSON.stringify(a).includes("secret"), false);
  await get(); assert.equal(calls, 1);
  now = 300_001; await get(); assert.equal(calls, 2);
});

test("unavailable results are cached and do not fabricate zero usage or expose errors", async () => {
  for (const response of [Response.json({}, { status: 403 }), Response.json({ creditsUsed: null })]) {
    let calls = 0;
    const get = createHeliusUsage(() => ({ projectId: "project", apiKey: "secret" }), (async () => { calls++; return response; }) as typeof fetch);
    const result = await get(); await get();
    assert.equal(result.status, "unavailable"); assert.equal(result.creditsUsed, undefined); assert.equal(calls, 1);
  }
  const get = createHeliusUsage(() => ({ projectId: "", apiKey: "" }), (async () => { throw new Error("must not fetch"); }) as typeof fetch);
  assert.equal((await get()).status, "not_configured");
});
