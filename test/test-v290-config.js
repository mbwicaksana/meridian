import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { executeTool, normalizeGmgnBaseUrl, sanitizeAuditAction } from "../tools/executor.js";

assert.equal(process.cwd(), "/work", "Use the isolated test runner");

test("production GMGN config defaults to 2500 ms and preserves explicit installed values", () => {
  const dir = fs.mkdtempSync("/tmp/v290-config-");
  try {
    const userPath = `${dir}/user.json`;
    const gmgnPath = `${dir}/gmgn.json`;
    const load = (user, gmgn) => {
      if (user !== undefined) fs.writeFileSync(userPath, JSON.stringify(user));
      if (gmgn !== undefined) fs.writeFileSync(gmgnPath, JSON.stringify(gmgn));
      const child = spawnSync(process.execPath, ["--input-type=module", "-e",
        "import { config } from './config.js'; console.log(JSON.stringify({ delay: config.gmgn.requestDelayMs, retries: config.gmgn.maxRetries }));"], {
        cwd: "/work", encoding: "utf8", env: {
          MERIDIAN_USER_CONFIG_PATH: userPath, MERIDIAN_GMGN_CONFIG_PATH: gmgnPath,
        }, timeout: 10_000,
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout.trim());
    };
    assert.deepEqual(load(), { delay: 2500, retries: 2 });
    for (const delay of [0, 350, 2500, 4000]) {
      assert.equal(load({ gmgnRequestDelayMs: delay }, {}).delay, delay);
      assert.equal(load({ gmgnRequestDelayMs: 9000 }, { requestDelayMs: delay }).delay, delay);
    }
    // The loader must not turn malformed explicit values into permissive defaults.
    // Transport validation rejects these before admission or network dispatch.
    for (const delay of [-1, "0", "invalid"]) {
      assert.equal(load({}, { requestDelayMs: delay }).delay, delay);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("audit boundary recursively preserves safe names without credential fragments", () => {
  const credential = "PREFIX-RAW-CREDENTIAL-SUFFIX";
  const args = {
    changes: {
      gmgnApiKey: credential,
      hiveMindApiKey: `prefix-${credential}`,
      publicApiKey: `${credential}-suffix`,
      gmgnBaseUrl: `https://user:${credential}@gmgn.invalid`,
      nested: [{ password: credential, safeLimit: 20 }],
    },
    reason: "synthetic config test",
  };
  const audit = sanitizeAuditAction({
    tool: "update_config",
    args,
    result: { success: true, applied: { gmgnApiKey: credential, safeLimit: 20 } },
  });
  assert.deepEqual(Object.keys(audit.args.changes), Object.keys(args.changes));
  assert.equal(audit.args.changes.gmgnApiKey, "***redacted***");
  assert.equal(audit.args.changes.gmgnBaseUrl, "***redacted***");
  assert.equal(audit.args.changes.nested[0].safeLimit, 20);
  assert.equal(audit.result.applied.gmgnApiKey, "***redacted***");
  assert.equal(audit.result.applied.safeLimit, 20);
  const output = JSON.stringify(audit);
  for (const fragment of [credential, "PREFIX-RAW", "CREDENTIAL-SUFFIX"]) assert.doesNotMatch(output, new RegExp(fragment));
});

test("sensitive update_config values never escape through diagnostics or results", () => {
  const credential = "REREVIEW-OBJECT-SECRET";
  const applied = sanitizeAuditAction({
    gmgnApiKey: { nested: { password: credential } },
    publicApiKey: [credential],
    safeLimit: 20,
  });
  assert.equal(applied.gmgnApiKey, "***redacted***");
  assert.equal(applied.publicApiKey, "***redacted***");
  assert.equal(applied.safeLimit, 20);
  assert.doesNotMatch(JSON.stringify(applied), /REREVIEW|OBJECT-SECRET/);
});

test("update_config rejects non-string credential values without reflecting secrets", async () => {
  for (const value of [
    { nested: { password: "REREVIEW-OBJECT-SECRET" } },
    ["REREVIEW-ARRAY-SECRET"],
  ]) {
    const result = await executeTool("update_config", { changes: { gmgnApiKey: value } });
    const output = JSON.stringify(result);
    assert.equal(result.success, false);
    assert.match(output, /gmgnApiKey/);
    assert.doesNotMatch(output, /REREVIEW|OBJECT-SECRET|ARRAY-SECRET/);
  }
  const cyclic = {};
  cyclic.self = cyclic;
  cyclic.password = "REREVIEW-CYCLIC-SECRET";
  const result = await executeTool("update_config", { changes: { gmgnApiKey: cyclic } });
  assert.equal(result.success, false);
  assert.doesNotMatch(JSON.stringify(result), /REREVIEW|CYCLIC-SECRET/);
});

test("update_config GMGN origin policy accepts only clean HTTPS origins", () => {
  assert.equal(normalizeGmgnBaseUrl("https://gmgn.invalid"), "https://gmgn.invalid");
  assert.equal(normalizeGmgnBaseUrl("https://gmgn.invalid:8443/"), "https://gmgn.invalid:8443");
  for (const value of [
    "http://gmgn.invalid",
    "https://user:password@gmgn.invalid",
    "https://gmgn.invalid/path",
    "https://gmgn.invalid/?key=credential",
    "not-a-url",
  ]) assert.throws(() => normalizeGmgnBaseUrl(value), /invalid|URL/);
});

test("CLI config get redacts synthetic credentials from output", () => {
  const dir = fs.mkdtempSync("/tmp/v290-cli-config-");
  try {
    const credential = "PREFIX-CLI-CREDENTIAL-SUFFIX";
    const userPath = `${dir}/user.json`;
    const gmgnPath = `${dir}/gmgn.json`;
    fs.writeFileSync(userPath, JSON.stringify({
      hiveMindApiKey: `prefix-${credential}`,
      publicApiKey: `${credential}-suffix`,
      pnlRpcUrl: `https://rpc.invalid/${credential}`,
    }));
    fs.writeFileSync(gmgnPath, JSON.stringify({ apiKey: credential, baseUrl: "https://gmgn.invalid" }));
    const child = spawnSync(process.execPath, ["cli.js", "config", "get"], {
      cwd: "/work", encoding: "utf8", env: {
        HOME: dir, PATH: "/runtime/bin:/usr/bin:/bin",
        MERIDIAN_USER_CONFIG_PATH: userPath, MERIDIAN_GMGN_CONFIG_PATH: gmgnPath,
      }, timeout: 10_000,
    });
    assert.equal(child.status, 0, child.stderr);
    for (const fragment of [credential, "PREFIX-CLI", "CREDENTIAL-SUFFIX"]) {
      assert.doesNotMatch(child.stdout, new RegExp(fragment));
      assert.doesNotMatch(child.stderr, new RegExp(fragment));
    }
    const output = JSON.parse(child.stdout);
    assert.equal(output.gmgn.apiKey, "***redacted***");
    assert.equal(output.hiveMind.apiKey, "***redacted***");
    assert.equal(output.api.publicApiKey, "***redacted***");
    assert.equal(output.pnl.rpcUrl, "***redacted***");
    assert.equal(output.gmgn.baseUrl, "https://gmgn.invalid");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
