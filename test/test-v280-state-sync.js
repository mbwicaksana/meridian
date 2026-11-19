import assert from "node:assert/strict";
import { test } from "node:test";
import { memory, tracked, EPOCH } from "./test-v280-state-harness.js";

const verifiedMissing = async () => ({ verified: true, closed: true, commitment: "finalized", context_slot: 42 });
const verifiedPresent = async () => ({ verified: true, closed: false, commitment: "finalized", context_slot: 43 });
const options = (extra = {}) => ({ walletAddress: "wallet", prepareCloseAccounting: () => ({ success: true }), ...extra });

test("missing verifier never turns a discovery omission into local closure", async () => {
  for (const active of [[], ["other"]]) {
    const h = memory();
    let accounting = 0;
    const result = await h.context.syncOpenPositions(active, options({ prepareCloseAccounting: () => { accounting++; return { success: true }; } }));
    assert.equal(h.snapshot().positions.p.closed, false);
    assert.equal(accounting, 0);
    assert.equal(result.incomplete, true);
    assert.equal(result.unverified, 1);
  }
});

test("verified absence requires accounting first and records an explicit auto-close reason", async () => {
  const h = memory();
  const calls = [];
  const r = await h.context.syncOpenPositions([], options({
    verifyMissing: (id, trackedPosition, context) => { calls.push("verify"); assert.equal(id, "p"); assert.equal(context.walletAddress, "wallet"); assert.equal(trackedPosition.exposure_attempt_id, "deploy-1"); return verifiedMissing(); },
    prepareCloseAccounting: () => { calls.push("accounting"); assert.equal(h.snapshot().positions.p.closed, false); return { success: true }; },
  }));
  assert.deepEqual(calls, ["verify", "accounting"]);
  assert.equal(r.closed, 1);
  assert.equal(r.incomplete, false);
  assert.equal(h.snapshot().positions.p.close_reason, "state_sync_verified_absence");
});

for (const evidence of [undefined, {}, { verified: false, closed: true }, { verified: true, closed: false }, { verified: true }, { verified: true, closed: true, conflict: true }]) {
  test(`uncertain/conflicting missing evidence preserves open state: ${JSON.stringify(evidence)}`, async () => {
    const h = memory();
    let calls = 0;
    const r = await h.context.syncOpenPositions([], options({ verifyMissing: () => evidence,
      prepareCloseAccounting: () => { calls++; return { success: true }; } }));
    assert.equal(h.snapshot().positions.p.closed, false);
    assert.equal(r.incomplete, true);
    assert.equal(calls, 0);
  });
}

test("timeout and accounting failure both fail closed", async () => {
  for (const extra of [{ verifyMissing: () => { throw Error("timeout"); } },
    { verifyMissing: verifiedMissing, prepareCloseAccounting: () => ({ success: false }) }]) {
    const h = memory();
    const r = await h.context.syncOpenPositions([], options(extra));
    assert.equal(h.snapshot().positions.p.closed, false);
    assert.equal(r.incomplete, true);
  }
});

test("owner, grace and incomplete-scan guards avoid unnecessary verification", async () => {
  for (const pos of [tracked({ owner_wallet: "other" }), tracked({ owner_wallet: null }),
    tracked({ deployed_at: new Date(EPOCH - 60_000).toISOString() }), tracked({ deployed_at: "invalid" })]) {
    const h = memory(pos);
    let calls = 0;
    await h.context.syncOpenPositions([], options({ verifyMissing: () => { calls++; return verifiedMissing(); } }));
    assert.equal(calls, 0);
    assert.equal(h.snapshot().positions.p.closed, false);
  }
  const h = memory();
  await h.context.syncOpenPositions([], options({ isComplete: false, verifyMissing: () => assert.fail("incomplete") }));
  assert.equal(h.snapshot().positions.p.closed, false);
});

test("rediscovery needs verified presence and preserves identity/capital/peak/intent", async () => {
  for (const legacy of [false, true]) {
    const pos = tracked({ closed: true, closed_at: new Date(EPOCH).toISOString(),
      close_reason: legacy ? undefined : "state_sync_verified_absence", notes: ["Auto-closed during state sync (not found on-chain)"],
      close_intent_active: true, pending_close_trigger: "TRAILING_TP",
      pending_trailing_confirm_count: 1, pending_trailing_started_at: new Date(EPOCH).toISOString(),
      confirmed_trailing_exit_reason: "stale", confirmed_trailing_exit_until: new Date(EPOCH + 30_000).toISOString() });
    const h = memory(pos);
    assert.equal((await h.context.syncOpenPositions(["p"], options())).incomplete, true);
    assert.equal(h.snapshot().positions.p.closed, true);
    const r = await h.context.syncOpenPositions(["p", "p"], options({ verifyPresent: verifiedPresent }));
    const reopened = h.snapshot().positions.p;
    assert.equal(r.reopened, 1);
    assert.equal(reopened.closed, false);
    for (const key of ["position", "pool", "owner_wallet", "deployed_at", "amount_sol", "initial_value_usd", "peak_pnl_pct", "peak_authority_version", "trailing_active", "lifecycle_generation", "exposure_attempt_id", "close_intent_active", "pending_close_trigger"]) assert.equal(reopened[key], pos[key], key);
    assert.equal(reopened.pending_trailing_confirm_count, 0);
    assert.equal(reopened.confirmed_trailing_exit_reason, null);
  }
});

test("normal closed records and durable-settlement conflicts never revive", async () => {
  for (const [close_reason, evidence] of [["manual", { verified: true, closed: false }],
    ["state_sync_verified_absence", { verified: false, closed: false, reason: "durable_settlement" }],
    ["state_sync_verified_absence", { verified: true, closed: false, conflict: true }]]) {
    const h = memory(tracked({ closed: true, close_reason, notes: ["Auto-closed during state sync (not found on-chain)"] }));
    const r = await h.context.syncOpenPositions(["p"], options({ verifyPresent: () => evidence }));
    assert.equal(h.snapshot().positions.p.closed, true);
    assert.equal(r.incomplete, true);
  }
});

test("rediscovery cannot transfer a known owner", async () => {
  const h = memory(tracked({ owner_wallet: "other" }));
  const r = await h.context.syncOpenPositions(["p"], options());
  assert.equal(h.snapshot().positions.p.owner_wallet, "other");
  assert.equal(r.incomplete, true);
});

test("lifecycle changes during verification or accounting cannot close a replacement", async () => {
  for (const stage of ["verify", "accounting"]) {
    const h = memory();
    const replace = () => { const s = h.snapshot(); s.positions.p.lifecycle_generation++; h.replace(s); };
    const r = await h.context.syncOpenPositions([], options({
      verifyMissing: () => { if (stage === "verify") replace(); return verifiedMissing(); },
      prepareCloseAccounting: () => { if (stage === "accounting") replace(); return { success: true }; },
    }));
    assert.equal(h.snapshot().positions.p.closed, false);
    assert.equal(r.incomplete, true);
  }
});

test("a close intent created during rediscovery verification prevents revival", async () => {
  const h = memory(tracked({ closed: true, close_reason: "state_sync_verified_absence" }));
  const r = await h.context.syncOpenPositions(["p"], options({ verifyPresent: () => {
    const state = h.snapshot();
    state.positions.p.close_intent_active = true;
    h.replace(state);
    return verifiedPresent();
  } }));
  assert.equal(h.snapshot().positions.p.closed, true);
  assert.equal(h.snapshot().positions.p.close_intent_active, true);
  assert.equal(r.incomplete, true);
});

test("verification is filtered, deduplicated and bounded-parallel", async () => {
  const h = memory();
  h.replace({ positions: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, tracked({ position: `p${i}` })])) });
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const r = await h.context.syncOpenPositions(["p11", "p11"], options({
    verifyPresent: () => assert.fail("ordinary present position needs no extra RPC"),
    verifyMissing: async () => { active++; calls++; maximum = Math.max(maximum, active); await new Promise((resolve) => setTimeout(resolve, 5)); active--; return verifiedMissing(); },
  }));
  assert.equal(calls, 11);
  assert.ok(maximum > 1 && maximum <= 4, `maximum concurrency ${maximum}`);
  assert.equal(r.closed, 11);
  assert.equal(h.snapshot().positions.p11.closed, false);
});

test("recordClose replaces the auto-close marker and prevents later revival", async () => {
  const h = memory();
  await h.context.syncOpenPositions([], options({ verifyMissing: verifiedMissing }));
  h.context.recordClose("p", "settled external close");
  const r = await h.context.syncOpenPositions(["p"], options({ verifyPresent: verifiedPresent }));
  assert.equal(h.snapshot().positions.p.closed, true);
  assert.equal(r.reopened, 0);
});

test("conditional recordClose cannot mutate a replacement identity or range", () => {
  for (const change of [{ owner_wallet: "other" }, { lifecycle_generation: 3 }, { bin_range: { min: 1, max: 2 } }]) {
    const h = memory();
    const expected = h.snapshot().positions.p;
    h.replace({ positions: { p: { ...expected, ...change } } });
    const before = h.snapshot();
    assert.throws(() => h.context.recordClose("p", "old close", expected), /lifecycle changed/);
    assert.deepEqual(h.snapshot(), before);
  }
});

test("final sync check rejects newer rediscovery conflict without resetting protection state", async () => {
  const h = memory(tracked({ closed: true, close_reason: "state_sync_verified_absence" }));
  const before = h.snapshot();
  const result = await h.context.syncOpenPositions(["p"], options({ verifyPresent: verifiedPresent, validateCommit: () => false }));
  assert.equal(result.reopened, 0);
  assert.equal(result.incomplete, true);
  assert.deepEqual(h.snapshot(), before);
});
