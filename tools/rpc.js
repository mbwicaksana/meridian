import { Connection, PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { rpcUsageContext, recordRpcUsage } from "./rpc-usage.js";

const connections = new Map();
const scalableConnections = new WeakMap();
const ACCOUNT_PAGE_LIMIT = 1000;
const MAX_ACCOUNT_PAGES = 100;

function connectionFor(url, commitment = "confirmed", disableRetryOnRateLimit = false) {
  const endpoint = String(url || "").trim();
  if (!endpoint) throw new Error("No primary RPC URL configured (set RPC_URL).");
  const key = `${commitment}:${disableRetryOnRateLimit}:${endpoint}`;
  if (!connections.has(key)) {
    const connection = new Connection(endpoint, {
      commitment,
      disableRetryOnRateLimit,
      fetchMiddleware: (url, options, fetch) => {
        // Counts HTTP attempts, including transport retries, without retaining payloads.
        try {
          const body = JSON.parse(options.body);
          for (const item of Array.isArray(body) ? body : [body]) recordRpcUsage(item.method);
        } catch { /* Ignore non-JSON transport payloads. */ }
        fetch(url, options);
      },
    });
    const request = connection._rpcRequest.bind(connection);
    connection._rpcRequest = async (method, params) => {
      try {
        const response = await request(method, params);
        if (response?.error) recordRpcUsage(`${method}:error`);
        return response;
      } catch (error) {
        recordRpcUsage(`${method}:error`);
        throw error;
      }
    };
    connections.set(key, connection);
  }
  return connections.get(key);
}

export function getPrimaryRpcConnection() {
  return connectionFor(process.env.RPC_URL);
}

// web3 otherwise retries 429 internally, bypassing per-send lifecycle guards.
export function getWriteRpcConnection() {
  return connectionFor(process.env.RPC_URL, "confirmed", true);
}

export const getFlipRpcConnection = getWriteRpcConnection;

export function getFallbackRpcConnection() {
  const endpoint = String(process.env.RPC_URL_FALLBACK || "").trim();
  if (!endpoint || endpoint === String(process.env.RPC_URL || "").trim()) return null;
  return connectionFor(endpoint);
}

export function getPnlRpcConnection() {
  const endpoint = config.pnl?.rpcUrl || process.env.RPC_URL;
  if (!endpoint) throw new Error("PnL engine: no RPC URL configured (set config.pnl.rpcUrl or RPC_URL).");
  return connectionFor(endpoint);
}

export function isRetryableRpcReadError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  const code = String(error?.code || "").toLowerCase();
  const name = String(error?.name || "").toLowerCase();
  if (code === "-32602" || /invalid param(?:s|eter)?|program failed|instructionerror|account owner|simulation failed|signature verification/.test(message)) return false;
  return message.includes("429") || message.includes("too many requests") || message.includes("rate limit")
    || message.includes("account index service overloaded") || message.includes("account index overloaded")
    || message.includes("timed out") || message.includes("timeout") || name.includes("timeout") || name === "aborterror"
    || ["econnreset", "econnrefused", "etimedout", "enotfound", "eai_again"].includes(code)
    || /\b(502|503|504)\b/.test(message) || message.includes("fetch failed") || message.includes("socket hang up");
}

export function isAccountIndexOverloadError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("account index service overloaded") || message.includes("account index overloaded");
}

/**
 * Classify an RPC read failure for operator visibility.
 * Quota exhaustion (Helius "max usage reached" / 429) must be distinguishable from
 * generic transport failures so the operator knows to replace the RPC key/endpoint.
 * Read-only: callers use the code for logging only, never for control flow.
 */
export function classifyRpcReadError(error) {
  const message = String(error?.message || error || "");
  const lowered = message.toLowerCase();
  const quota = lowered.includes("429") ||
    lowered.includes("too many requests") ||
    lowered.includes("max usage reached") ||
    lowered.includes("rate limit") ||
    lowered.includes("throughput") ||
    (lowered.includes("exceeded") && (lowered.includes("credit") || lowered.includes("usage")));
  const code = quota ? "MAX_USAGE_REACHED" : (isRetryableRpcReadError(error) ? "RPC_TRANSIENT" : "RPC_ERROR");
  return { code, quota, detail: message.slice(0, 200) };
}

export function isRateLimitQuotaError(error) {
  return classifyRpcReadError(error).quota;
}

async function paginatedV2(connection, method, params, originalError) {
  if (typeof connection?._rpcRequest !== "function") throw originalError;
  const accounts = [];
  const cursors = new Set();
  let paginationKey = null;
  let context = null;
  try {
    for (let pageNumber = 0; pageNumber < MAX_ACCOUNT_PAGES; pageNumber++) {
      const optionsIndex = method === "getTokenAccountsByOwnerV2" ? 2 : 1;
      const options = { ...(params[optionsIndex] || {}), withContext: true, limit: ACCOUNT_PAGE_LIMIT };
      if (paginationKey) options.paginationKey = paginationKey;
      const pageParams = [...params];
      pageParams[optionsIndex] = options;
      const response = await connection._rpcRequest(method, pageParams);
      if (response?.error) throw Object.assign(new Error(response.error.message || `${method} failed`), { code: response.error.code });
      const result = response?.result;
      if (!Number.isSafeInteger(result?.context?.slot) || result.context.slot < 0) {
        throw new Error(`${method} returned no valid context slot`);
      }
      const page = result?.value && !Array.isArray(result.value) ? result.value : result;
      const pageAccounts = Array.isArray(page?.accounts) ? page.accounts
        : Array.isArray(result?.value) ? result.value
        : null;
      if (!pageAccounts) throw new Error(`${method} returned a malformed page`);
      accounts.push(...pageAccounts);
      context ||= result.context;
      paginationKey = page?.paginationKey ?? result?.paginationKey ?? null;
      if (!paginationKey) return { accounts, context };
      if (cursors.has(paginationKey)) throw new Error(`${method} repeated pagination cursor`);
      cursors.add(paginationKey);
    }
    throw new Error(`${method} exceeded ${MAX_ACCOUNT_PAGES} pages`);
  } catch (error) {
    // Preserve the overload classification so rpcRead can still try another provider.
    throw originalError ?? error;
  }
}

function decodeProgramAccount(entry) {
  const data = entry?.account?.data;
  if (!entry?.pubkey || !entry?.account || !Array.isArray(data) || data[1] !== "base64" || typeof data[0] !== "string") {
    throw new Error("getProgramAccountsV2 returned an unsupported account encoding");
  }
  return {
    pubkey: new PublicKey(entry.pubkey),
    account: {
      ...entry.account,
      owner: new PublicKey(entry.account.owner),
      data: Buffer.from(data[0], "base64"),
    },
  };
}

function decodeParsedTokenAccount(entry) {
  const parsed = entry?.account?.data?.parsed;
  const tokenAmount = parsed?.info?.tokenAmount;
  if (!entry?.pubkey || !entry?.account?.owner || !parsed || typeof parsed !== "object" ||
      !parsed.info || typeof parsed.info !== "object" || typeof parsed.info.mint !== "string" ||
      !tokenAmount || typeof tokenAmount !== "object" || typeof tokenAmount.amount !== "string" || !/^\d+$/.test(tokenAmount.amount) ||
      !Number.isInteger(tokenAmount.decimals) || tokenAmount.decimals < 0) {
    throw new Error("getTokenAccountsByOwnerV2 returned a malformed account");
  }
  return {
    pubkey: new PublicKey(entry.pubkey),
    account: { ...entry.account, owner: new PublicKey(entry.account.owner) },
  };
}

export async function getParsedTokenAccountsByOwnerScalable(connection, owner, filter, config = {}) {
  const options = typeof config === 'string' ? { commitment: config } : config;
  try {
    return await connection.getParsedTokenAccountsByOwner(owner, filter, options?.commitment);
  } catch (error) {
    if (!isAccountIndexOverloadError(error)) throw error;
    try {
      const { accounts, context } = await paginatedV2(connection, "getTokenAccountsByOwnerV2", [
        owner.toString(),
        Object.fromEntries(Object.entries(filter || {}).map(([key, value]) => [key, value?.toString?.() ?? value])),
        { ...options, encoding: "jsonParsed" },
      ], error);
      return { context: context || { slot: 0 }, value: accounts.map(decodeParsedTokenAccount) };
    } catch {
      throw error;
    }
  }
}

export async function getProgramAccountsScalable(connection, programId, config = {}) {
  let helius = false;
  try { helius = /(^|\.)helius-rpc\.com$|(^|\.)helius\.xyz$/.test(new URL(connection.rpcEndpoint).hostname); } catch { /* Generic/test connection. */ }
  if (helius) {
    const { accounts, context } = await paginatedV2(connection, "getProgramAccountsV2", [
      programId.toString(), { ...config, encoding: "base64" },
    ], null);
    const decoded = accounts.map(decodeProgramAccount);
    return config?.withContext ? { context, value: decoded } : decoded;
  }
  try {
    return await connection.getProgramAccounts(programId, config);
  } catch (error) {
    if (!isAccountIndexOverloadError(error)) throw error;
    try {
      const { accounts, context } = await paginatedV2(connection, "getProgramAccountsV2", [
        programId.toString(), { ...config, encoding: "base64" },
      ], error);
      const decoded = accounts.map(decodeProgramAccount);
      return config?.withContext ? { context: context || { slot: 0 }, value: decoded } : decoded;
    } catch {
      throw error;
    }
  }
}

export function withScalableAccountReads(connection) {
  if (!connection || typeof connection !== "object") return connection;
  if (scalableConnections.has(connection)) return scalableConnections.get(connection);
  const wrapped = new Proxy(connection, {
    get(target, property) {
      if (property === "getParsedTokenAccountsByOwner") {
        return (owner, filter, config) => getParsedTokenAccountsByOwnerScalable(target, owner, filter, config);
      }
      if (property === "getProgramAccounts") {
        return (programId, config) => getProgramAccountsScalable(target, programId, config);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  scalableConnections.set(connection, wrapped);
  return wrapped;
}

export async function rpcRead(operation, {
  primary = getPrimaryRpcConnection(),
  fallback = getFallbackRpcConnection(),
  operationName = "rpc_read",
  onFallback = null,
} = {}) {
  if (typeof operation !== "function") throw new Error("rpcRead requires an operation callback.");
  try {
    return await rpcUsageContext.run(operationName, () => operation(primary));
  } catch (primaryError) {
    if (!fallback || fallback === primary || !isRetryableRpcReadError(primaryError)) throw primaryError;
    log("rpc_fallback", `${String(operationName).slice(0, 64)} primary transient failure; trying fallback`);
    onFallback?.();
    return rpcUsageContext.run(`${operationName}:fallback`, () => operation(fallback));
  }
}

export function resetRpcConnectionsForTests() {
  connections.clear();
}
