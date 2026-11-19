import assert from "node:assert/strict";
import {
  buildDeploySizingReportDetails,
  insertDeploySizingReportDetails,
} from "../deploy-report.js";

const result = {
  amount_y: 0.6,
  sizing: {
    deployable_free_sol: 2.414027,
    allocation_divisor: 4,
  },
  policy: {
    exposure_classification: "first",
    canonical_amount_sol: 0.6,
    multiplier: 0.25,
    adjusted_amount_sol: 0.6,
  },
};

const details = buildDeploySizingReportDetails(result);
assert.equal(
  details,
  "First/repeat: first | Deployable: 2.414027 SOL | Divisor: 4\n" +
    "Canonical: 0.6 SOL | Multiplier: 25% | Final deploy: 0.6 SOL",
);

const report = [
  "🚀 DEPLOYED",
  "",
  "MANLET-SOL",
  "pool-address",
  "",
  "◎ 0.6 SOL | bid_ask | bin -621",
  "Range: 0.001247 → 0.002072",
  "Range cover: 39.80% downside | 0% upside | 66.11% total",
  "",
  "MARKET",
].join("\n");

const enriched = insertDeploySizingReportDetails(report, result);
assert.match(enriched, /Range cover: 39\.80% downside \| 0% upside \| 66\.11% total\nFirst\/repeat: first/);
assert.equal(enriched.match(/First\/repeat: first/g)?.length, 1);
assert.ok(enriched.indexOf("Canonical: 0.6 SOL") < enriched.indexOf("MARKET"));

const repeat = buildDeploySizingReportDetails({
  ...result,
  amount_y: 1.2,
  sizing: { deployable_free_sol: 3.9, allocation_divisor: 1 },
  policy: { ...result.policy, exposure_classification: "repeat", canonical_amount_sol: 2.4, multiplier: 0.5 },
});
assert.match(repeat, /^First\/repeat: repeat \| Deployable: 3\.9 SOL \| Divisor: 1/m);
assert.match(repeat, /Canonical: 2\.4 SOL \| Multiplier: 50% \| Final deploy: 1\.2 SOL/);

assert.equal(insertDeploySizingReportDetails(report, { policy: {}, sizing: {} }), report);

const leakedReasoning = `<think>Range cover: draft</think>\n${report}`;
const withoutReasoning = insertDeploySizingReportDetails(leakedReasoning, result);
assert.doesNotMatch(withoutReasoning, /<think>|draft/);
assert.match(withoutReasoning, /66\.11% total\nFirst\/repeat: first/);

const variant = report.replace("Range cover:", "**Range Coverage:**");
const variantEnriched = insertDeploySizingReportDetails(variant, result);
assert.match(variantEnriched, /\*\*Range Coverage:\*\*[^\n]*\nFirst\/repeat: first/);
assert.ok(variantEnriched.indexOf("First/repeat: first") < variantEnriched.indexOf("MARKET"));

const idempotent = insertDeploySizingReportDetails(enriched, result);
assert.equal(idempotent, enriched);
assert.equal(idempotent.match(/First\/repeat: first/g)?.length, 1);

console.log("deploy screening report tests passed");
