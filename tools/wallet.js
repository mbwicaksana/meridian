import {
  PublicKey,
  LAMPORTS_PER_SOL,
  VersionedTransaction,
  Keypair,
} from "@solana/web3.js";
import bs58 from "bs58";
import { log } from "../logger.js";
import { config } from "../config.js";
import { getParsedTokenAccountsByOwnerScalable, getPrimaryRpcConnection, rpcRead, classifyRpcReadError } from "./rpc.js";

let _wallet = null;

function getConnection() {
  return getPrimaryRpcConnection();
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) throw new Error("WALLET_PRIVATE_KEY not set");
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
  }
  return _wallet;
}

const JUPITER_PRICE_API = "https://api.jup.ag/price/v3";
const JUPITER_SWAP_V2_API = "https://api.jup.ag/swap/v2";
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

function getJupiterApiKey() {
  return config.jupiter.apiKey || process.env.JUPITER_API_KEY || "";
}

function getJupiterReferralParams() {
  const referralAccount = String(config.jupiter.referralAccount || "").trim();
  const referralFee = Number(config.jupiter.referralFeeBps || 0);
  if (!referralAccount || !Number.isFinite(referralFee) || referralFee <= 0) {
    return null;
  }
  if (referralFee < 50 || referralFee > 255) {
    log("swap_warn", `Ignoring Jupiter referral fee ${referralFee}; Ultra requires 50-255 bps`);
    return null;
  }
  try {
    new PublicKey(referralAccount);
  } catch {
    log("swap_warn", "Ignoring invalid Jupiter referral account");
    return null;
  }
  return { referralAccount, referralFee: Math.round(referralFee) };
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function parsedRawTokenAmount(accountInfo) {
  const tokenAmount = accountInfo.account.data?.parsed?.info?.tokenAmount;
  const mint = accountInfo.account.data?.parsed?.info?.mint;
  const rawAmount = tokenAmount?.amount;
  const decimals = Number(tokenAmount?.decimals);
  if (!mint || !/^\d+$/.test(String(rawAmount)) || !Number.isInteger(decimals) || decimals < 0) {
    return null;
  }
  return { mint, rawAmount: BigInt(rawAmount), decimals };
}

function rawToUiNumber(rawAmount, decimals) {
  return Number(rawAmount) / (10 ** decimals);
}

async function getParsedOwnerTokenAccounts(connection, owner, { allowToken2022Failure = true } = {}) {
  return Promise.all([
    getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: TOKEN_PROGRAM_ID }),
    allowToken2022Failure
      ? getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: TOKEN_2022_PROGRAM_ID })
        .catch(() => ({ value: [] }))
      : getParsedTokenAccountsByOwnerScalable(connection, owner, { programId: TOKEN_2022_PROGRAM_ID }),
  ]);
}

export function aggregateRawTokenAccounts(responses, selectedMint = null) {
  const aggregated = new Map();
  for (const response of responses) {
    for (const accountInfo of response.value || []) {
      const parsed = parsedRawTokenAmount(accountInfo);
      if (!parsed || parsed.rawAmount <= 0n || (selectedMint && parsed.mint !== selectedMint)) continue;
      const current = aggregated.get(parsed.mint);
      if (current && current.decimals !== parsed.decimals) {
        throw new Error(`Inconsistent decimals for token mint ${parsed.mint}`);
      }
      aggregated.set(parsed.mint, {
        rawAmount: (current?.rawAmount || 0n) + parsed.rawAmount,
        decimals: parsed.decimals,
        accountCount: (current?.accountCount || 0) + 1,
      });
    }
  }
  return aggregated;
}

export function normalizeRawSwapAmount(rawAmount) {
  if (typeof rawAmount !== "string" && typeof rawAmount !== "bigint") {
    throw new Error("swap_token: raw_amount must be a positive integer string or bigint");
  }
  const normalized = String(rawAmount);
  if (!/^\d+$/.test(normalized) || BigInt(normalized) <= 0n) {
    throw new Error("swap_token: raw_amount must be a positive integer string or bigint");
  }
  return normalized;
}

export async function getRawTokenBalance(mint) {
  const normalizedMint = normalizeMint(mint);
  if (!normalizedMint || normalizedMint === SOL_MINT) {
    throw new Error("Raw token balance requires a non-SOL mint");
  }
  new PublicKey(normalizedMint);

    const owner = getWallet().publicKey;
    const responses = await rpcRead(connection => getParsedOwnerTokenAccounts(connection, owner, { allowToken2022Failure: false }), {
      primary: getConnection(), operationName: "raw_token_balance",
    });
  const tokenAmount = aggregateRawTokenAccounts(responses, normalizedMint).get(normalizedMint);

  return {
    mint: normalizedMint,
    raw_amount: (tokenAmount?.rawAmount || 0n).toString(),
    decimals: tokenAmount?.decimals ?? null,
    account_count: tokenAmount?.accountCount || 0,
  };
}

function getTokenSymbol(mint) {
  if (mint === config.tokens.SOL) return "SOL";
  if (mint === config.tokens.USDC) return "USDC";
  if (mint === config.tokens.USDT) return "USDT";
  return mint.slice(0, 8);
}

async function fetchTokenPrices(mints) {
  const uniqueMints = [...new Set(mints.filter(Boolean))];
  if (!uniqueMints.length) return {};

  const chunks = [];
  for (let index = 0; index < uniqueMints.length; index += 100) {
    chunks.push(uniqueMints.slice(index, index + 100));
  }

  const prices = {};
  const jupiterApiKey = getJupiterApiKey();

  for (const chunk of chunks) {
    const search = new URLSearchParams({ ids: chunk.join(",") });
    const response = await fetch(`${JUPITER_PRICE_API}?${search.toString()}`, {
      headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
    });

    if (!response.ok) {
      throw new Error(`Jupiter price API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    for (const [mint, priceInfo] of Object.entries(data || {})) {
      const usdPrice = Number(priceInfo?.usdPrice);
      if (Number.isFinite(usdPrice)) prices[mint] = usdPrice;
    }
  }

  return prices;
}

/**
 * Get current wallet balances from standard Solana RPC.
 * Token USD values are enriched with Jupiter's price API when available.
 */
export async function getWalletBalances() {
  let walletAddress;
  try {
    walletAddress = getWallet().publicKey.toString();
  } catch {
    return { wallet: null, sol: 0, sol_price: 0, sol_usd: 0, usdc: 0, tokens: [], total_usd: 0, error: "Wallet not configured" };
  }

  try {
    const owner = new PublicKey(walletAddress);

    const [lamports, tokenAccountResponses] = await rpcRead(connection => Promise.all([
      connection.getBalance(owner), getParsedOwnerTokenAccounts(connection, owner, { allowToken2022Failure: false }),
    ]), { primary: getConnection(), operationName: "wallet_balance" });

    const aggregatedTokens = aggregateRawTokenAccounts(tokenAccountResponses);

    const solBalance = lamports / LAMPORTS_PER_SOL;
    const usdcTokenAmount = aggregatedTokens.get(config.tokens.USDC);
    const usdcBalance = usdcTokenAmount
      ? rawToUiNumber(usdcTokenAmount.rawAmount, usdcTokenAmount.decimals)
      : 0;

    let prices = {};
    try {
      prices = await fetchTokenPrices([config.tokens.SOL, ...aggregatedTokens.keys()]);
    } catch (priceError) {
      log("wallet_warn", `Price lookup failed: ${priceError.message}`);
    }

    const solPrice = prices[config.tokens.SOL] || 0;
    const solUsd = solBalance * solPrice;

    const enrichedTokens = [
      {
        mint: config.tokens.SOL,
        symbol: "SOL",
        balance: roundTo(solBalance, 6),
        usd: solPrice ? roundTo(solUsd, 2) : null,
      },
      ...Array.from(aggregatedTokens.entries()).map(([mint, tokenAmount]) => {
        const balance = rawToUiNumber(tokenAmount.rawAmount, tokenAmount.decimals);
        const usdPrice = prices[mint];
        const usdValue = Number.isFinite(usdPrice) ? balance * usdPrice : null;
        return {
          mint,
          symbol: getTokenSymbol(mint),
          balance: roundTo(balance, 6),
          raw_amount: tokenAmount.rawAmount.toString(),
          decimals: tokenAmount.decimals,
          usd: usdValue != null ? roundTo(usdValue, 2) : null,
        };
      }),
    ];

    const totalUsd = enrichedTokens.reduce((sum, token) => {
      return sum + (typeof token.usd === "number" ? token.usd : 0);
    }, 0);

    return {
      wallet: walletAddress,
      sol_lamports: lamports,
      sol: roundTo(solBalance, 6),
      sol_price: roundTo(solPrice, 2),
      sol_usd: roundTo(solUsd, 2),
      usdc: roundTo(usdcBalance, 2),
      tokens: enrichedTokens,
      total_usd: roundTo(totalUsd, 2),
    };
  } catch (error) {
    const classified = classifyRpcReadError(error);
    if (classified.quota) {
      log("wallet_error", `[MAX_USAGE_REACHED] ${error.message}`);
    } else {
      log("wallet_error", error.message);
    }
    return {
      wallet: walletAddress,
      sol: 0,
      sol_price: 0,
      sol_usd: 0,
      usdc: 0,
      tokens: [],
      total_usd: 0,
      error: error.message,
      error_code: classified.code,
    };
  }
}

/**
 * Swap tokens via Jupiter Swap API V2 (order → sign → execute).
 */
const SOL_MINT = "So11111111111111111111111111111111111111112";

// Normalize any SOL-like address to the correct wrapped SOL mint
export function normalizeMint(mint) {
  if (!mint) return mint;
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  if (
    mint === "SOL" || 
    mint === "native" || 
    (mint.length >= 32 && mint.length <= 44 && mint.startsWith("So1") && mint !== SOL_MINT)
  ) {
    return SOL_MINT;
  }
  return mint;
}

export async function swapToken({
  input_mint,
  output_mint,
  amount,
  raw_amount,
}) {
  input_mint  = normalizeMint(input_mint);
  output_mint = normalizeMint(output_mint);

  // Safety guard — prevents draining if balance field is malformed.
  // Executor safety checks are bypassed by auto-swap path (swapBaseToSolWithRetry).
  const maxSwapSol = (Number(config.risk?.maxDeployAmount) || 50) * 2;
  if (input_mint === config.tokens.SOL && Number(amount) > maxSwapSol) {
    return {
      success: false,
      error: `swap_token: SOL amount ${amount} exceeds safety limit (${maxSwapSol}). Use manual swap.`,
    };
  }

  const exactRawAmount = raw_amount != null ? normalizeRawSwapAmount(raw_amount) : null;

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_swap: { input_mint, output_mint, amount, raw_amount: exactRawAmount },
      message: "DRY RUN — no transaction sent",
    };
  }

  let executionStarted = false;
  let signedSignature = null;
  try {
    log("swap", `${exactRawAmount ? `${exactRawAmount} raw units` : amount} of ${input_mint} → ${output_mint}`);
    const wallet = getWallet();
    const connection = getConnection();

    // ─── Convert to smallest unit ──────────────────────────────
    let amountStr;
    if (exactRawAmount != null) {
      amountStr = exactRawAmount;
    } else {
      let decimals = 9; // SOL default
      if (input_mint !== config.tokens.SOL) {
        const mintInfo = await connection.getParsedAccountInfo(new PublicKey(input_mint));
        decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
      }
      amountStr = Math.floor(amount * Math.pow(10, decimals)).toString();
    }

    // ─── Get Swap V2 order (unsigned tx + requestId) ───────────
    const search = new URLSearchParams({
      inputMint: input_mint,
      outputMint: output_mint,
      amount: amountStr,
      taker: wallet.publicKey.toString(),
    });
    const referralParams = getJupiterReferralParams();
    if (referralParams) {
      search.set("referralAccount", referralParams.referralAccount);
      search.set("referralFee", String(referralParams.referralFee));
    }
    const orderUrl = `${JUPITER_SWAP_V2_API}/order?${search.toString()}`;
    const jupiterApiKey = getJupiterApiKey();

    const orderRes = await fetch(orderUrl, {
      signal: AbortSignal.timeout(10_000),
      headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
    });
    if (!orderRes.ok) {
      const body = await orderRes.text();
      throw new Error(`Swap V2 order failed: ${orderRes.status} ${body}`);
    }

    const order = await orderRes.json();
    if (order.errorCode || order.errorMessage) {
      throw new Error(`Swap V2 order error: ${order.errorMessage || order.errorCode}`);
    }

    const { transaction: unsignedTx, requestId } = order;

    // ─── Deserialize and sign ─────────────────────────────────
    const tx = VersionedTransaction.deserialize(Buffer.from(unsignedTx, "base64"));
    tx.sign([wallet]);
    const signedTx = Buffer.from(tx.serialize()).toString("base64");
    if (tx.signatures[0]?.some(byte => byte !== 0)) signedSignature = bs58.encode(tx.signatures[0]);

    // ─── Execute ───────────────────────────────────────────────
    executionStarted = true;
    const execRes = await fetch(`${JUPITER_SWAP_V2_API}/execute`, {
      signal: AbortSignal.timeout(20_000),
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(jupiterApiKey ? { "x-api-key": jupiterApiKey } : {}),
      },
      body: JSON.stringify({ signedTransaction: signedTx, requestId }),
    });
    if (!execRes.ok) {
      throw new Error(`Swap V2 execute failed: ${execRes.status} ${await execRes.text()}`);
    }

    const result = await execRes.json();
    if (result.status !== 'Success' || !result.signature || (signedSignature && result.signature !== signedSignature)) {
      throw new Error(`Swap execution not confirmed: code=${result.code ?? 'unknown'}`);
    }

    log("swap", `SUCCESS tx: ${result.signature}`);
    if (referralParams && order.feeBps !== referralParams.referralFee) {
      log(
        "swap_warn",
        `Jupiter referral fee requested ${referralParams.referralFee} bps but order applied ${order.feeBps ?? "unknown"} bps`,
      );
    }

    return {
      success: true,
      tx: result.signature,
      input_mint,
      output_mint,
      amount_in: result.inputAmountResult,
      amount_out: result.outputAmountResult,
      referral_account: referralParams?.referralAccount || null,
      referral_fee_bps_requested: referralParams?.referralFee || 0,
      fee_bps_applied: order.feeBps ?? null,
      fee_mint: order.feeMint ?? null,
    };
  } catch (error) {
    log("swap_error", error.message);
    if (executionStarted) {
      if (signedSignature) {
        const observed = await getConnection().getSignatureStatuses([signedSignature], {searchTransactionHistory:true}).catch(() => null);
        const status = observed?.value?.[0];
        if (status?.confirmationStatus === 'finalized') {
          if (status.err === null) return { success:true, tx:signedSignature, input_mint, output_mint, reconciled:true };
          if (status.err) return { success:false, error:'Swap finalized with error' };
        }
      }
      return { success:false, ambiguous:true, signature:signedSignature, error:'Swap confirmation pending; resubmission blocked' };
    }
    return { success: false, error: error.message };
  }
}
