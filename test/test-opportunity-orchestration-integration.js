import assert from "node:assert/strict";
import test from "node:test";

import {
  buildOpportunityEntryProvenance,
  buildOpportunityScreeningResult,
  classifyDurableOpportunityAttempt,
  collectDurableOpportunityAttempts,
  opportunityReplayKey,
  reconcileOpportunityReplayFromLedger,
} from "../index.js";

const POOL = "11111111111111111111111111111111";
const FALLBACK_POOL = "SysvarRent111111111111111111111111111111111";
const MINT = "So11111111111111111111111111111111111111112";
const FALLBACK_MINT = "Vote111111111111111111111111111111111111111";
const POSITION = "Stake11111111111111111111111111111111111111";
const T0 = "2026-08-08T00:00:00.000Z";

function trigger(id = "opp:test") {
  return {
    schema_version: 1,
    trigger_id: id,
    triggered_at: T0,
    caller: "opportunity_poller",
    candidate_pool: POOL,
    candidate_name: "TEST-SOL",
    candidate_base_mint: MINT,
    candidate_timeframe: "30m",
    base_score: 70,
    smart_wallet_bonus: 5,
    boosted_score: 75,
    minimum_score: 65,
    score_components: { trading: 70 },
    score_observed: { lpMetric: "unique_lps" },
    score_targets: { targetLpCount30m: 40 },
    discovery_source: "meteora",
    discovery_observed_at: T0,
    evidence_fingerprint: "a".repeat(64),
    config_revision: "b".repeat(64),
  };
}

function attempt({ id, status, source = "opportunity_poller", pool = POOL, mint = MINT, submittedAt = T0 }) {
  return {
    attempt_id: `attempt-${id}`,
    status,
    pool_address: pool,
    position_address: status === "confirmed" ? POSITION : null,
    reserved_at: T0,
    submitted_at: submittedAt,
    updated_at: submittedAt,
    entry_provenance: {
      ...buildOpportunityEntryProvenance(trigger(`opp:${id}`), { pool, base: { mint } }, source === "opportunity_poller"),
      entry_source: source,
    },
  };
}

function ledger(...attempts) {
  return {
    wallets: {
      wallet: {
        mints: {
          mint: { attempts: Object.fromEntries(attempts.map(item => [item.attempt_id, item])) },
        },
      },
    },
  };
}

test("fallback provenance is complete and identifies the actual passing fallback", () => {
  const value = buildOpportunityEntryProvenance(trigger(), {
    pool: FALLBACK_POOL,
    base: { mint: FALLBACK_MINT },
  }, false);

  assert.equal(value.entry_source, "opportunity_screening_fallback");
  assert.equal(value.opportunity_candidate_pool, FALLBACK_POOL);
  assert.equal(value.opportunity_candidate_base_mint, FALLBACK_MINT);
  assert.equal(value.opportunity_original_candidate_pool, POOL);
  assert.equal(value.opportunity_original_candidate_base_mint, MINT);
  assert.equal(value.opportunity_exact_candidate_block_class, "transient");
  assert.equal(value.schema_version, 2);
  assert.equal(value.opportunity_trigger_id, "opp:test");
  assert.equal(value.opportunity_evidence_fingerprint, "a".repeat(64));
  for (const field of [
    "schema_version", "opportunity_triggered_at", "opportunity_config_revision", "opportunity_base_score",
    "opportunity_bonus", "opportunity_boosted_score", "opportunity_min_score", "opportunity_score_timeframe",
  ]) assert.notEqual(value[field], undefined, `${field} must be supplied`);
});

test("structured results truncate attempts and replace untrusted identities and codes", () => {
  const attempts = Array.from({ length: 12 }, (_, index) => ({
    pool: index === 0 ? "model-pool" : POOL,
    base_mint: MINT,
    entry_source: "model-source",
    result: "model-result",
    block_code: "model_block",
    exposure_attempt_id: `attempt-${index}`,
    position_address: POSITION,
  }));
  const result = buildOpportunityScreeningResult(trigger(), {
    status: "model-status",
    attempts,
    finalSelection: "model-selection",
    entrySource: "model-source",
  });

  assert.equal(result.status, "completed");
  assert.equal(result.attempts.length, 10);
  assert.equal(result.attempts[0].pool, null);
  assert.equal(result.attempts[0].entry_source, null);
  assert.equal(result.attempts[0].result, "failed");
  assert.equal(result.attempts[0].block_code, "screening_failed");
  assert.equal(result.final_selection, "none");
  assert.equal(result.entry_source, null);
});

test("durable attempts reconstruct pending and confirmed replay authority", () => {
  const pending = attempt({ id: "pending", status: "confirmation_pending" });
  const confirmed = attempt({ id: "confirmed", status: "confirmed" });
  const durable = collectDurableOpportunityAttempts(ledger(pending, confirmed), Date.parse(T0) + 60_000);

  assert.equal(durable.length, 2);
  assert.equal(durable.find(item => item.trigger_id === "opp:pending").pending, true);
  assert.equal(durable.find(item => item.trigger_id === "opp:confirmed").confirmed, true);
  assert.equal(durable.find(item => item.trigger_id === "opp:confirmed").retry_not_before, Infinity);
  assert.equal(durable[0].replay_key, opportunityReplayKey({
    candidate_pool: POOL,
    candidate_base_mint: MINT,
    evidence_fingerprint: "a".repeat(64),
    config_revision: "b".repeat(64),
  }));
});

test("24 hour timeout closes telemetry but leaves durable exposure pending", () => {
  const pending = attempt({ id: "timeout", status: "confirmation_pending" });
  const now = Date.parse(T0) + 24 * 60 * 60_000 + 1;
  const events = [];
  const durable = reconcileOpportunityReplayFromLedger(ledger(pending), now, event => events.push(event));

  assert.equal(durable[0].pending, true);
  assert.equal(durable[0].timed_out, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "OPPORTUNITY_TRIGGER_COMPLETED");
  assert.equal(events[0].outcome, "deploy_reconciliation_timeout");
  assert.equal(events[0].position, null);
});

test("confirmation after the telemetry window emits late reconciliation", () => {
  const confirmed = attempt({ id: "late", status: "confirmed" });
  const events = [];
  const durable = reconcileOpportunityReplayFromLedger(
    ledger(confirmed),
    Date.parse(T0) + 24 * 60 * 60_000 + 1,
    event => events.push(event),
  );

  assert.equal(durable[0].confirmed, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "OPPORTUNITY_LATE_RECONCILIATION");
  assert.equal(events[0].outcome, "exact_candidate_deployed");
  assert.equal(events[0].position, POSITION);
});

test("temporary failed admission receives a finite cooldown instead of permanent suppression", () => {
  const failed = attempt({ id: "failed", status: "failed_pre_submit", submittedAt: T0 });
  const durable = classifyDurableOpportunityAttempt(failed, Date.parse(T0) + 1);

  assert.equal(durable.pending, false);
  assert.equal(durable.confirmed, false);
  assert.equal(durable.retry_not_before, Date.parse(T0) + 5 * 60_000);
});

test("confirmed fallback inherits transient exact-candidate replay cooldown", () => {
  const fallback = attempt({
    id: "fallback",
    status: "confirmed",
    source: "opportunity_screening_fallback",
    pool: FALLBACK_POOL,
    mint: FALLBACK_MINT,
  });
  const now = Date.parse(T0) + 1;
  const durable = classifyDurableOpportunityAttempt(fallback, now);

  assert.equal(durable.confirmed, true);
  assert.equal(durable.permanent_confirmation, false);
  assert.equal(durable.retry_not_before, Date.parse(T0) + 5 * 60_000);
});
