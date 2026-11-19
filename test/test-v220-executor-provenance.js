import assert from "node:assert/strict";

import {
  activateOperatorAmountCapability,
  amountToLamports,
  createOperatorAmountCapability,
  deactivateOperatorAmountCapability,
  inspectOperatorAmountCapability,
} from "../tools/deploy-context.js";
import { buildMeteoraTokenAgeEvidence, executeTool } from "../tools/executor.js";
import { tools } from "../tools/definitions.js";

let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}\n  ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}\n  ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

test("operator amount capability is opaque, exact, and single-use", () => {
  const capability = createOperatorAmountCapability("1.370000001");
  assert.deepEqual(Object.keys(capability), []);
  assert.equal(JSON.stringify(capability), "{}");
  assert.equal(activateOperatorAmountCapability({}, 1_370_000_001), false);
  assert.equal(activateOperatorAmountCapability(capability, 1_370_000_000), false);
  assert.equal(activateOperatorAmountCapability(capability, 1_370_000_001), true);
  assert.deepEqual(inspectOperatorAmountCapability(capability), {
    lamports: 1_370_000_001,
    provenance: "operator_explicit",
  });
  deactivateOperatorAmountCapability(capability);
  assert.equal(inspectOperatorAmountCapability(capability), null);
  assert.equal(activateOperatorAmountCapability(capability, 1_370_000_001), false);
});

test("amount parsing rejects lossy or ambiguous values and preserves exact aliases", () => {
  assert.equal(amountToLamports("0.500000001"), 500_000_001);
  assert.equal(amountToLamports(0.5), 500_000_000);
  assert.equal(amountToLamports("1.0000000000"), null);
  assert.equal(amountToLamports("1e-1"), null);
  assert.equal(amountToLamports(-1), null);
});

test("fresh Meteora adapter binds token_x address and source-specific created_at", () => {
  const requestedAt = "2026-08-08T11:59:59.000Z";
  const receivedAt = "2026-08-08T12:00:00.000Z";
  const evidence = buildMeteoraTokenAgeEvidence({
    token_x: {
      address: "So11111111111111111111111111111111111111112",
      created_at: Date.parse("2026-08-08T06:00:00.000Z"),
    },
    created_at: "2025-01-01T00:00:00.000Z",
  }, { requestedAt, receivedAt });
  assert.deepEqual(evidence, {
    base_mint: "So11111111111111111111111111111111111111112",
    token_created_at: "2026-08-08T06:00:00.000Z",
    token_age_hours: 6,
    age_source: "meteora_pool_detail",
    age_observed_at: receivedAt,
  });
  assert.equal(buildMeteoraTokenAgeEvidence({ token_x: { created_at: 1_754_635_600_000 } }, { requestedAt, receivedAt }), null);
  assert.ok(buildMeteoraTokenAgeEvidence({ token_x: { address: "So11111111111111111111111111111111111111112", created_at: Date.parse(receivedAt) / 1000 } }, { requestedAt, receivedAt }));
});

test("model deploy schema exposes no amount override fields", () => {
  const deploy = tools.find((tool) => tool.function.name === "deploy_position");
  assert.equal(Object.hasOwn(deploy.function.parameters.properties, "amount_y"), false);
  assert.equal(Object.hasOwn(deploy.function.parameters.properties, "amount_sol"), false);
  assert.match(deploy.function.description, /model-supplied numeric amounts are not operator overrides/);
});

await asyncTest("direct DLMM wrapper does not trust bare numeric arguments", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8"));
  const wrapperStart = source.indexOf("export async function deployPosition(args, context = {})");
  const wrapperEnd = source.indexOf("export function tokenAgeEvidenceFromPoolDetail", wrapperStart);
  const wrapper = source.slice(wrapperStart, wrapperEnd);
  assert.match(wrapper, /inspectOperatorAmountCapability/);
  assert.match(wrapper, /delete trustedArgs\.amount_y/);
  assert.match(wrapper, /delete trustedArgs\.amount_sol/);
  assert.match(wrapper, /deploy_amount_alias_conflict/);
  assert.match(source, /resolveFreshTokenAgeEvidence/);
  assert.match(source, /fetchFreshGmgnTokenAgeEvidence/);
});

await asyncTest("executor source passes diagnostics without applying the age multiplier", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8"));
  assert.match(source, /const sizing = resolveDeploySizing\(/);
  assert.doesNotMatch(source, /applyBaseMintAgeAwareSizing/);
  assert.match(source, /deployContext\.tokenAgeEvidence = deployContext\.poolDetailPreflight\.tokenAgeEvidence/);
  assert.match(source, /const result = await fn\(args, deployContext\)/);
  assert.match(source, /deployContext\.entryProvenance = normalizeEntryProvenance/);
  assert.match(source, /opportunity_candidate_pool !== freshPoolAddress/);
  assert.match(source, /actual deploy preflight/);
});

await asyncTest("all automatic sizing paths retain the shared lower-level authority", async () => {
  const indexSource = await import("node:fs").then((fs) => fs.readFileSync(new URL("../index.js", import.meta.url), "utf8"));
  const executorSource = await import("node:fs").then((fs) => fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8"));
  const dlmmSource = await import("node:fs").then((fs) => fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8"));
  assert.match(indexSource, /resolveDeploySizing\(currentBalance, prePositions/);
  assert.match(indexSource, /resolveDeploySizing\(wallet, positions/);
  assert.match(executorSource, /resolveDeploySizing\(balance, positions/);
  assert.match(dlmmSource, /resolveDeploySizing\(walletSnapshot, available\.positionScan/);
  assert.match(dlmmSource, /recomputeFinalBaseMintAgePolicy\(sizing/);
});

await asyncTest("agent passes trusted execution context separately from model arguments", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../agent.js", import.meta.url), "utf8"));
  assert.match(source, /toolExecutionContext = null/);
  assert.match(source, /executeTool\(functionName, functionArgs, trustedContext \|\| \{\}\)/);
  assert.doesNotMatch(source, /functionArgs\.entryProvenance/);
});

await asyncTest("deploy notification amount has no request-argument fallback", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8"));
  const notifyStart = source.indexOf("notifyDeploy({");
  const notifyEnd = source.indexOf("}).catch", notifyStart);
  const notifyBlock = source.slice(notifyStart, notifyEnd);
  assert.ok(notifyStart > 0 && notifyEnd > notifyStart);
  assert.doesNotMatch(notifyBlock, /args\./);
  assert.match(notifyBlock, /result\.would_deploy\?\.amount_y/);
});

await asyncTest("conflicting aliases block before deploy preflight", async () => {
  const result = await executeTool("deploy_position", {
    pool_address: "Pool111111111111111111111111111111111111111",
    amount_y: "0.500000001",
    amount_sol: 0.5,
  });
  assert.equal(result.blocked, true);
  assert.equal(result.block_code, "deploy_amount_alias_conflict");
});

await asyncTest("runtime config cannot lower either minimum age below six hours", async () => {
  for (const key of ["minTokenAgeHours", "gmgnMinTokenAgeHours", "GMGNMINTOKENAGEHOURS"]) {
    const result = await executeTool("update_config", { changes: { [key]: 5.999 } });
    assert.equal(result.blocked, true, `${key}: ${JSON.stringify(result)}`);
    assert.match(result.reason, /mandatory 6 hour minimum/);
  }
  // The deploy-time base-mint floor is NOT a separate user-config key: it is
  // sourced from the same gmgn-config minTokenAgeHours as the screener, so the
  // two layers cannot disagree. It is derived, not runtime-configurable.
  const standalone = await executeTool("update_config", { changes: { minDeployTokenAgeHours: 2 } });
  assert.ok(standalone.unknown?.includes("minDeployTokenAgeHours"), JSON.stringify(standalone));
  const { config: liveConfig } = await import("../config.js");
  assert.equal(liveConfig.risk.minDeployTokenAgeHours, liveConfig.gmgn.minTokenAgeHours);
});

console.log(`\n${passed} executor provenance tests passed`);
