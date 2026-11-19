#!/usr/bin/env node
/**
 * meridian — Solana DLMM LP Agent CLI
 * Direct tool invocation with JSON output. Agent-native.
 */

import { loadEnv } from "./envcrypt.js";
import { parseArgs } from "util";
import os from "os";
import fs from "fs";
import path from "path";
import { evaluateScreeningBlackout, toScreeningBlackoutBlock } from "./screening-blackout.js";
import { formatGmgnScreeningStatus, gmgnDeferredStatus } from "./gmgn-screening-status.js";

// ─── DRY_RUN must be set before any tool imports ─────────────────
if (process.argv.includes("--dry-run")) process.env.DRY_RUN = "true";

// ─── Load .env from ~/.meridian/ if present ──────────────────────
const meridianDir = path.join(os.homedir(), ".meridian");
const meridianEnv = path.join(meridianDir, ".env");
if (fs.existsSync(meridianEnv)) {
  loadEnv({
    envPath: meridianEnv,
    keyPath: path.join(meridianDir, ".envrypt"),
    override: false,
  });
}

// ─── Output helpers ───────────────────────────────────────────────
function out(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

const REDACTED_CONFIG_VALUE = "***redacted***";

function configForOutput(value, key = "", seen = new WeakSet()) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  const sensitive = normalized === "authorization" || normalized === "cookie" || normalized === "rpcurl" ||
    normalized.includes("apikey") || normalized.includes("privatekey") ||
    normalized.includes("password") || normalized.includes("passphrase") ||
    normalized.includes("secret") || normalized.includes("credential") ||
    normalized.includes("accesstoken") || normalized.includes("refreshtoken") ||
    normalized.includes("bearertoken") || normalized.includes("mnemonic") ||
    normalized.includes("seedphrase") || normalized.endsWith("bottoken") ||
    normalized === "token";
  if (sensitive) return REDACTED_CONFIG_VALUE;
  if (typeof value === "string" && /url$/i.test(key)) {
    try {
      const url = new URL(value);
      return url.username || url.password || url.search || url.hash ? REDACTED_CONFIG_VALUE : value;
    } catch {
      return REDACTED_CONFIG_VALUE;
    }
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => configForOutput(item, "", seen));
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
    childKey, configForOutput(childValue, childKey, seen),
  ]));
}

function die(msg, extra = {}) {
  process.stderr.write(JSON.stringify({ error: msg, ...extra }) + "\n");
  process.exit(1);
}

// ─── SKILL.md generation ──────────────────────────────────────────
const SKILL_MD = `# meridian — Solana DLMM LP Agent CLI

Data dir: ~/.meridian/

## Commands

### meridian balance
Returns wallet SOL and token balances.
\`\`\`
Output: { wallet, sol, sol_usd, usdc, tokens: [{mint, symbol, balance, usd_value}], total_usd }
\`\`\`

### meridian positions
Returns all open DLMM positions.
\`\`\`
Output: { positions: [{position, pool, pair, in_range, age_minutes, ...}], total_positions }
\`\`\`

### meridian pnl <position_address>
Returns PnL for a specific position.
\`\`\`
Output: { pnl_pct, pnl_usd, unclaimed_fee_usd, all_time_fees_usd, current_value_usd, lower_bin, upper_bin, active_bin }
\`\`\`

### meridian screen [--dry-run] [--silent]
Runs one AI screening cycle to find and deploy new positions.
\`\`\`
Output: { done: true, report: "..." }
\`\`\`

### meridian manage [--dry-run] [--silent]
Runs one AI management cycle over open positions.
\`\`\`
Output: { done: true, report: "..." }
\`\`\`

### meridian deploy --pool <addr> --amount <sol> [--bins-below 69] [--bins-above 0] [--strategy bid_ask|spot] [--dry-run]
Deploys a new LP position. All safety checks apply.
\`\`\`
Output: { success, position, pool_name, txs, price_range, range_coverage, bin_step }
\`\`\`

### meridian claim --position <addr>
Claims accumulated swap fees for a position.
\`\`\`
Output: { success, position, txs, base_mint }
\`\`\`

### meridian close --position <addr> [--skip-swap] [--dry-run]
Closes a position. Auto-swaps base token to SOL unless --skip-swap.
\`\`\`
Output: { success, pnl_pct, pnl_usd, txs, base_mint }
\`\`\`

### meridian swap --from <mint> --to <mint> --amount <n> [--dry-run]
Swaps tokens via Jupiter. Use "SOL" as mint shorthand.
\`\`\`
Output: { success, tx, input_amount, output_amount }
\`\`\`

### meridian candidates [--limit 5]
Returns top pool candidates fully enriched: pool metrics, token audit, holders, smart wallets, narrative, active bin, pool memory.
\`\`\`
Output: { candidates: [{name, pool, bin_step, fee_pct, volume, tvl, organic_score, active_bin, smart_wallets, token: {holders, audit, global_fees_sol, ...}, holders, narrative, pool_memory}] }
\`\`\`

### meridian refresh-smart-wallets [--max-pools 12]
Refresh tracked smart wallets from on-chain LP data (Meteora + Agent Meridian).
\`\`\`
Output: { success, pools, wallets, changes, final_count, rate_limited, duration_ms }
\`\`\`

### meridian refresh-smart-wallets-status
Show the latest refresh run status and active refresh config.

### meridian config get
Returns the runtime config with credentials redacted.

### meridian config set <key> <value>
Updates a config key. Parses value as JSON when possible.
\`\`\`
Valid keys: minTvl, maxTvl, minVolume, maxPositions, deployAmountSol, managementIntervalMin, screeningIntervalMin, managementModel, screeningModel, generalModel, autoSwapAfterClaim, minClaimAmount, outOfRangeWaitMinutes
\`\`\`

### meridian start
Starts the fixed PM2-managed autonomous agent through run-meridian.sh.
No flags or extra arguments are accepted, including --dry-run and --silent.
Trading settings must be configured for the managed app before starting it.

## Flags
--dry-run     Skip all on-chain transactions
--silent      Suppress Telegram notifications for this run
`;

function ensureSkillMd() {
  fs.mkdirSync(meridianDir, { recursive: true });
  fs.writeFileSync(path.join(meridianDir, "SKILL.md"), SKILL_MD);
}

// ─── Parse args ───────────────────────────────────────────────────
const argv = process.argv.slice(2);
const subcommand = argv.find(a => !a.startsWith("-"));
const sub2 = argv.filter(a => !a.startsWith("-"))[1]; // for "config get/set"
const silent = argv.includes("--silent");

if (!subcommand || subcommand === "help" || argv.includes("--help")) {
  process.stdout.write(SKILL_MD);
  process.exit(0);
}

if (subcommand === "start" && (argv.length !== 1 || argv[0] !== "start")) {
  die("meridian start accepts no flags or extra arguments (including --dry-run and --silent); configure the managed app before starting it.");
}

ensureSkillMd();

// ─── Parse flags ──────────────────────────────────────────────────
const { values: flags } = parseArgs({
  args: argv,
  options: {
    pool:       { type: "string" },
    amount:     { type: "string" },
    position:   { type: "string" },
    from:       { type: "string" },
    to:         { type: "string" },
    strategy:   { type: "string" },
    "bins-below": { type: "string" },
    "bins-above": { type: "string" },
    "skip-swap":  { type: "boolean" },
    "dry-run":    { type: "boolean" },
    "silent":     { type: "boolean" },
    limit:        { type: "string" },
    "max-pools": { type: "string" },
  },
  allowPositionals: true,
  strict: false,
});

// ─── Commands ─────────────────────────────────────────────────────

switch (subcommand) {

  // ── balance ──────────────────────────────────────────────────────
  case "balance": {
    const { getWalletBalances } = await import("./tools/wallet.js");
    out(await getWalletBalances({}));
    break;
  }

  // ── positions ────────────────────────────────────────────────────
  case "positions": {
    const { getMyPositions } = await import("./tools/dlmm.js");
    out(await getMyPositions({ force: true }));
    break;
  }

  // ── pnl <position_address> ───────────────────────────────────────
  case "pnl": {
    const posAddr = argv.find((a, i) => !a.startsWith("-") && i > 0 && argv[i - 1] !== "--position" && a !== "pnl");
    const positionAddress = flags.position || posAddr;
    if (!positionAddress) die("Usage: meridian pnl <position_address>");

    const { getTrackedPosition } = await import("./state.js");
    const { getPositionPnl, getMyPositions } = await import("./tools/dlmm.js");

    let poolAddress;
    const tracked = getTrackedPosition(positionAddress);
    if (tracked?.pool) {
      poolAddress = tracked.pool;
    } else {
      // Fall back: scan positions to find pool
      const pos = await getMyPositions({ force: true });
      const found = pos.positions?.find(p => p.position === positionAddress);
      if (!found) die("Position not found", { position: positionAddress });
      poolAddress = found.pool;
    }

    out(await getPositionPnl({ pool_address: poolAddress, position_address: positionAddress }));
    break;
  }

  // ── candidates ───────────────────────────────────────────────────
  case "candidates": {
    const blackout = evaluateScreeningBlackout();
    const blackoutBlock = toScreeningBlackoutBlock(blackout);
    if (blackoutBlock) {
      process.stderr.write(`${JSON.stringify({
        event: "SCREENING_BLACKOUT_SKIP",
        caller: "cli_candidates",
        policy_id: blackout.policy_id,
        block_code: blackoutBlock.block_code,
        timezone: blackout.timezone,
        evaluated_at: blackout.evaluated_at,
        local_day: blackout.local_day,
        local_time: blackout.local_time,
        window_start_local: blackout.window_start_local,
        window_end_local: blackout.window_end_local,
        resumes_at: blackout.resumes_at,
      })}\n`);
      out({ ...blackoutBlock, policy: blackout });
      break;
    }
    const { getTopCandidates } = await import("./tools/screening.js");
    const { getActiveBin } = await import("./tools/dlmm.js");
    const { getTokenInfo, getTokenHolders, getTokenNarrative } = await import("./tools/token.js");
    const { checkSmartWalletsOnPool } = await import("./smart-wallets.js");
    const { recallForPool } = await import("./pool-memory.js");

    const limit = parseInt(flags.limit || "5");
    let raw;
    try { raw = await getTopCandidates({ limit, consumer: "manual" }); } catch (error) {
      const deferred = gmgnDeferredStatus(error);
      if (!deferred) throw error;
      out({ ...deferred, report: formatGmgnScreeningStatus(error) });
      break;
    }
    const pools = raw.candidates || raw.pools || [];

    const enriched = [];
    for (const pool of pools) {
      const mint = pool.base?.mint;
      const [activeBin, smartWallets, tokenInfo, holders, narrative] = await Promise.allSettled([
        getActiveBin({ pool_address: pool.pool }),
        checkSmartWalletsOnPool({ pool_address: pool.pool }),
        mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
        mint ? getTokenHolders({ mint }) : Promise.resolve(null),
        mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
      ]);
      const ti = tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null;
      enriched.push({
        pool: pool.pool,
        name: pool.name,
        bin_step: pool.bin_step,
        fee_pct: pool.fee_pct,
        fee_active_tvl_ratio: pool.fee_active_tvl_ratio,
        volume: pool.volume_window,
        tvl: pool.tvl ?? pool.active_tvl,
        volatility: pool.volatility,
        mcap: pool.mcap,
        organic_score: pool.organic_score,
        active_pct: pool.active_pct,
        price_change_pct: pool.price_change_pct,
        active_bin: activeBin.status === "fulfilled" ? activeBin.value?.binId : null,
        smart_wallets: smartWallets.status === "fulfilled" ? (smartWallets.value?.in_pool || []).map(w => w.name) : [],
        token: {
          mint,
          symbol: pool.base?.symbol,
          holders: pool.holders,
          mcap: ti?.mcap,
          launchpad: ti?.launchpad,
          global_fees_sol: ti?.global_fees_sol,
          price_change_1h: ti?.stats_1h?.price_change,
          net_buyers_1h: ti?.stats_1h?.net_buyers,
          audit: {
            top10_pct: ti?.audit?.top_holders_pct,
            bots_pct: ti?.audit?.bot_holders_pct,
          },
        },
        holders: holders.status === "fulfilled" ? holders.value : null,
        narrative: narrative.status === "fulfilled" ? narrative.value?.narrative : null,
        pool_memory: recallForPool(pool.pool) || null,
      });
      await new Promise(r => setTimeout(r, 150)); // avoid 429s
    }

    out({ candidates: enriched, total_screened: raw.total_screened });
    break;
  }

  // ── deploy ───────────────────────────────────────────────────────
  case "deploy": {
    if (!flags.pool) die("Usage: meridian deploy --pool <addr> --amount <sol>");
    if (!flags.amount) die("--amount is required");

    const { executeTool } = await import("./tools/executor.js");
    const { createOperatorAmountCapability } = await import("./tools/deploy-context.js");
    let operatorAmountCapability;
    try {
      operatorAmountCapability = createOperatorAmountCapability(flags.amount);
    } catch (error) {
      die(error.message);
    }
    out(await executeTool("deploy_position", {
      pool_address: flags.pool,
      amount_y: flags.amount,
      strategy: flags.strategy,
      ...(flags["bins-below"] !== undefined ? {
        bins_below: parseInt(flags["bins-below"]),
        ...(parseInt(flags["bins-below"]) > 0 ? { _skipBinsCompute: true } : {}),
      } : {}),
      bins_above: flags["bins-above"] ? parseInt(flags["bins-above"]) : undefined,
    }, { operatorAmountCapability }));
    break;
  }

  // ── claim ────────────────────────────────────────────────────────
  case "claim": {
    if (!flags.position) die("Usage: meridian claim --position <addr>");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("claim_fees", { position_address: flags.position }));
    break;
  }

  // ── close ────────────────────────────────────────────────────────
  case "close": {
    if (!flags.position) die("Usage: meridian close --position <addr>");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("close_position", {
      position_address: flags.position,
      skip_swap: flags["skip-swap"] ?? false,
    }));
    break;
  }

  // ── swap ─────────────────────────────────────────────────────────
  case "swap": {
    if (!flags.from || !flags.to || !flags.amount) die("Usage: meridian swap --from <mint> --to <mint> --amount <n>");
    const { executeTool } = await import("./tools/executor.js");
    out(await executeTool("swap_token", {
      input_mint: flags.from,
      output_mint: flags.to,
      amount: parseFloat(flags.amount),
    }));
    break;
  }

  // ── screen ───────────────────────────────────────────────────────
  case "screen": {
    const { runScreeningCycle } = await import("./index.js");
    const report = await runScreeningCycle({ silent, caller: "cli_screen" });
    out(report?.status === "deferred" ? report : { done: true, report: report || "No action taken" });
    break;
  }

  // ── manage ───────────────────────────────────────────────────────
  case "manage": {
    const { runManagementCycle } = await import("./index.js");
    const report = await runManagementCycle({ silent });
    out({ done: true, report: report || "No action taken" });
    break;
  }

  // ── refresh-smart-wallets ───────────────────────────────────────
  case "refresh-smart-wallets": {
    const { runSmartWalletRefresh, formatSmartWalletRefreshSummary } = await import("./smart-wallet-refresh.js");
    const maxPools = flags["max-pools"] ? parseInt(flags["max-pools"], 10) : null;
    if (flags["max-pools"] && (!Number.isFinite(maxPools) || maxPools <= 0)) {
      die("--max-pools must be a positive integer");
    }
    const report = await runSmartWalletRefresh({ trigger: "manual", maxPools });
    out({ ...report, summary: formatSmartWalletRefreshSummary(report) });
    break;
  }

  // ── refresh-smart-wallets-status ───────────────────────────────
  case "refresh-smart-wallets-status": {
    const { getSmartWalletRefreshStatus } = await import("./smart-wallet-refresh.js");
    out(getSmartWalletRefreshStatus());
    break;
  }

  // ── config ───────────────────────────────────────────────────────
  case "config": {
    if (sub2 === "get" || !sub2) {
      const { config } = await import("./config.js");
      out(configForOutput(config));
    } else if (sub2 === "set") {
      const positional = argv.filter((a, i) => {
        if (i < 2) return false; // skip "meridian" + "config"
        if (a === "set") return false;
        return true;
      });
      const key = positional[0];
      const rawVal = positional[1];
      if (!key || rawVal === undefined) die("Usage: meridian config set <key> <value>");
      let value = rawVal;
      try { value = JSON.parse(rawVal); } catch { /* keep as string */ }
      const { executeTool } = await import("./tools/executor.js");
      out(await executeTool("update_config", { changes: { [key]: value }, reason: "CLI config set" }));
    } else {
      die(`Unknown config subcommand: ${sub2}. Use: get, set`);
    }
    break;
  }

  // ── start ────────────────────────────────────────────────────────
  case "start": {
    const { spawn } = await import("child_process");
    process.stderr.write("[meridian] Starting PM2-managed autonomous agent...\n");
    const child = spawn("/bin/bash", [path.join(import.meta.dirname, "run-meridian.sh"), "start"], {
      stdio: "inherit",
      cwd: import.meta.dirname,
    });
    child.on("error", (error) => die(`Could not start PM2 adapter: ${error.message}`));
    child.on("exit", (code) => process.exit(code ?? 1));
    break;
  }

  default:
    die(`Unknown command: ${subcommand}. Run 'meridian help' for usage.`);
}
