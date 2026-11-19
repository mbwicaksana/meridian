// Run once from the repository root. Never prints credential values.
import fs from "node:fs";
import { parse } from "dotenv";
import { atomicWriteJson } from "../utils/atomic-write.js";

const mapping = { rpcUrl: "RPC_URL", pnlRpcUrl: "PNL_RPC_URL", walletKey: "WALLET_PRIVATE_KEY",
  llmApiKey: "LLM_API_KEY", hiveMindApiKey: "HIVEMIND_API_KEY", publicApiKey: "PUBLIC_API_KEY", gmgnApiKey: "GMGN_API_KEY" };
const envPath = ".env";
let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
const env = parse(text);
const additions = {};
for (const file of ["user-config.json", "gmgn-config.json"]) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const keys = file.startsWith("gmgn") ? { apiKey: "GMGN_API_KEY" } : mapping;
  for (const [key, target] of Object.entries(keys)) {
    const value = data[key];
    if (typeof value !== "string" || !value) continue;
    if (env[target] && env[target] !== value) throw new Error(`Conflicting ${target}; migration aborted before writes`);
    if (additions[target] && additions[target] !== value) throw new Error(`Conflicting ${target}; migration aborted before writes`);
    if (!env[target]) additions[target] = value;
  }
}
for (const [key, value] of Object.entries(additions)) {
  if (/[\r\n']/.test(value)) throw new Error(`Unsupported encoding for ${key}; no files changed`);
}
for (const [key, value] of Object.entries(additions)) {
  text = text.replace(new RegExp(`^(?:export\\s+)?${key}\\s*=.*$`, "gm"), "");
  text += `\n${key}='${value}'\n`;
}
const tmp = `${envPath}.migration-tmp`;
fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
fs.renameSync(tmp, envPath);
// Remove obsolete credentials from current configs, examples and old backups.
for (const file of fs.readdirSync(".")) {
  if (!/^(user|gmgn)-config(?:\.example)?\.json(?:\.bak.*)?$/.test(file)) continue;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const key of Object.keys(mapping)) delete data[key];
  if (file.startsWith("gmgn")) delete data.apiKey;
  atomicWriteJson(file, data);
  fs.chmodSync(file, 0o600);
}
console.log("Credentials migrated; config and backup credential fields removed.");
