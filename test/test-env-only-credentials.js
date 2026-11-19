import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-env-only-"));
try {
  const user = path.join(dir, "user.json");
  const gmgn = path.join(dir, "gmgn.json");
  fs.writeFileSync(user, JSON.stringify({ rpcUrl: "json-rpc", walletKey: "json-wallet", llmApiKey: "json-llm", publicApiKey: "json-public", hiveMindApiKey: "json-hive", gmgnApiKey: "json-gmgn", pnlRpcUrl: "json-pnl" }));
  fs.writeFileSync(gmgn, JSON.stringify({ apiKey: "json-gmgn" }));
  for (const populated of [false, true]) {
    const env = { ...process.env, MERIDIAN_USER_CONFIG_PATH: user, MERIDIAN_GMGN_CONFIG_PATH: gmgn };
    for (const key of ["RPC_URL", "WALLET_PRIVATE_KEY", "LLM_API_KEY", "PUBLIC_API_KEY", "HIVEMIND_API_KEY", "GMGN_API_KEY", "PNL_RPC_URL"]) {
      delete env[key];
      if (populated) env[key] = `env-${key}`;
    }
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { config, reloadManagementConfig } from './config.js';
      reloadManagementConfig();
      for (const [value, key] of [[config.gmgn.apiKey,'GMGN_API_KEY'],[config.hiveMind.apiKey,'HIVEMIND_API_KEY'],[config.api.publicApiKey,'PUBLIC_API_KEY']]) {
        assert.equal(value || null, process.env[key] || null);
      }
      for (const key of ['RPC_URL','WALLET_PRIVATE_KEY','LLM_API_KEY']) assert.equal(process.env[key], ${populated} ? 'env-'+key : undefined);
    `], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  console.log("Environment-only credential tests passed");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
