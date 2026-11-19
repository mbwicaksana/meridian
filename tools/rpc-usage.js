import { AsyncLocalStorage } from "node:async_hooks";
import { logSnapshot } from "../logger.js";

export const rpcUsageContext = new AsyncLocalStorage();
const counts = new Map();
let startedAt = new Date().toISOString();
export function recordRpcUsage(method) {
  // Only method and application operation names; never URLs, params or errors.
  const caller = rpcUsageContext.getStore() || "unattributed";
  const key = `${caller}:${method}`;
  const row = counts.get(key) || { caller, method, requests: 0 };
  row.requests++;
  counts.set(key, row);
}
export function flushRpcUsage() {
  if (!counts.size) return;
  try {
    logSnapshot({ type: "rpc_usage", timestamp: new Date().toISOString(), started_at: startedAt,
      scope: "shared_rpc_connections", counts: [...counts.values()],
      estimated_standard_rpc_credits: [...counts.values()].reduce((sum, row) =>
        sum + (row.method.endsWith(":error") ? 0 : row.requests * (row.method === "getProgramAccounts" ? 10 : 1)), 0),
      estimate_basis: "standard RPC only; excludes WebSocket, direct connections and nonstandard API pricing" });
    counts.clear(); startedAt = new Date().toISOString();
  } catch { /* Accounting telemetry cannot interrupt RPC. */ }
}
setInterval(flushRpcUsage, 60_000).unref();
