import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { log } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WALLETS_PATH = path.join(__dirname, "smart-wallets.json");
const WALLETS_PATH_TMP = path.join(__dirname, "smart-wallets.json.tmp");
const CACHE_TTL = 5 * 60 * 1000;
const INACTIVE_REFRESH_TTL = 30 * 60 * 1000;
const SMART_WALLET_FETCH_CONCURRENCY = 2;

function loadWallets() {
  if (!fs.existsSync(WALLETS_PATH)) return { wallets: [] };
  try {
    return JSON.parse(fs.readFileSync(WALLETS_PATH, "utf8"));
  } catch {
    return { wallets: [] };
  }
}

function saveWallets(data) {
  fs.writeFileSync(WALLETS_PATH_TMP, JSON.stringify(data, null, 2));
  fs.renameSync(WALLETS_PATH_TMP, WALLETS_PATH);
}

const SOLANA_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function addSmartWallet({ name, address, category = "alpha", type = "lp" }) {
  if (!SOLANA_PUBKEY_RE.test(address)) {
    return { success: false, error: "Invalid Solana address format" };
  }
  const data = loadWallets();
  const existing = data.wallets.find((w) => w.address === address);
  if (existing) {
    return { success: false, error: `Already tracked as "${existing.name}"` };
  }
  data.wallets.push({ name, address, category, type, addedAt: new Date().toISOString() });
  saveWallets(data);
  log("smart_wallets", `Added wallet: ${name} (${category}, type=${type})`);
  return { success: true, wallet: { name, address, category, type } };
}

export function removeSmartWallet({ address }) {
  const data = loadWallets();
  const wallet = data.wallets.find((w) => w.address === address);
  if (!wallet) return { success: false, error: "Wallet not found" };
  data.wallets = data.wallets.filter((w) => w.address !== address);
  saveWallets(data);
  log("smart_wallets", `Removed wallet: ${wallet.name}`);
  return { success: true, removed: wallet.name };
}

export function listSmartWallets() {
  const { wallets } = loadWallets();
  return { total: wallets.length, wallets };
}

const _cache = new Map(); // address -> { positions, fetchedAt }

function shouldTrustRefreshedInactiveWallet(wallet) {
  if (!wallet || wallet.active !== false || !wallet.refreshedAt) return false;
  const refreshedAt = Date.parse(wallet.refreshedAt);
  if (!Number.isFinite(refreshedAt)) return false;
  return Date.now() - refreshedAt < INACTIVE_REFRESH_TTL;
}

async function mapWithConcurrency(items, limit, iteratee) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) break;
      results[index] = await iteratee(items[index], index);
    }
  }));
  return results;
}

async function getCachedWalletPositions(wallet) {
  const cached = _cache.get(wallet.address);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
    return { wallet, positions: cached.positions, error: cached.error || null, source: "memory_cache" };
  }

  if (shouldTrustRefreshedInactiveWallet(wallet)) {
    const positions = [];
    _cache.set(wallet.address, { positions, fetchedAt: Date.now(), error: null });
    return { wallet, positions, error: null, source: "recent_inactive_refresh" };
  }

  const { getWalletPositions } = await import("./tools/dlmm.js");
  const result = await getWalletPositions({ wallet_address: wallet.address });
  const positions = Array.isArray(result?.positions) ? result.positions : [];
  _cache.set(wallet.address, { positions, fetchedAt: Date.now(), error: result?.error || null });
  return { wallet, positions, error: result?.error || null, source: "rpc" };
}

export async function getTrackedWalletPositions({ wallets = null } = {}) {
  const { wallets: allWallets } = loadWallets();
  const selectedWallets = Array.isArray(wallets) && wallets.length
    ? wallets
    : allWallets.filter((w) => !w.type || w.type === "lp");

  return mapWithConcurrency(selectedWallets, SMART_WALLET_FETCH_CONCURRENCY, async (wallet) => {
    try {
      return await getCachedWalletPositions(wallet);
    } catch (error) {
      return { wallet, positions: [], error: error.message, source: "error" };
    }
  });
}

export async function checkSmartWalletsOnPool({ pool_address }) {
  const { wallets: allWallets } = loadWallets();
  // Only check LP-type wallets — holder wallets don't have positions
  const wallets = allWallets.filter((w) => !w.type || w.type === "lp");
  if (wallets.length === 0) {
    return {
      pool: pool_address,
      tracked_wallets: 0,
      in_pool: [],
      confidence_boost: false,
      signal: "No smart wallets tracked yet — neutral signal",
      };
  }

  const results = await getTrackedWalletPositions({ wallets });

  const inPool = results
    .filter((r) => r.positions.some((p) => p.pool === pool_address))
    .map((r) => ({ name: r.wallet.name, category: r.wallet.category, address: r.wallet.address }));

  return {
    pool: pool_address,
    tracked_wallets: wallets.length,
    in_pool: inPool,
    confidence_boost: inPool.length > 0,
    signal: inPool.length > 0
      ? `${inPool.length}/${wallets.length} smart wallet(s) are in this pool: ${inPool.map((w) => w.name).join(", ")} — STRONG signal`
      : `0/${wallets.length} smart wallets in this pool — neutral, rely on fundamentals`,
  };
}
