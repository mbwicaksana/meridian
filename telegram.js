import https from "node:https";
import { log } from "./logger.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || null;
const BASE  = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : null;
const ALLOWED_USER_IDS = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

const chatId = process.env.TELEGRAM_CHAT_ID?.trim() || null;
let _offset  = 0;
let _polling = false;
let _liveMessageDepth = 0;
let _warnedMissingChatId = false;
let _warnedMissingAllowedUsers = false;
const TELEGRAM_REQUEST_TIMEOUT_MS = 15_000;
const TELEGRAM_RETRY_DELAYS_MS = [1_000, 2_000];
const TELEGRAM_MAX_RETRY_AFTER_MS = 30_000;
let _telegramTransport = telegramHttpsRequest;

export function telegramHttpsRequest(url, options = {}, requestFactory = https.request) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline = null;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      callback(value);
    };
    const request = requestFactory(url, {
      method: options.method || "GET",
      headers: options.headers,
      // A stale pooled TLS connection can reset during a non-idempotent send.
      ...(options.method === 'POST' ? { agent: false } : {}),
      family: 4,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("aborted", () => {
        const error = new Error("Telegram response aborted");
        error.code = "ECONNRESET";
        finish(reject, error);
      });
      response.on("error", (error) => finish(reject, error));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        finish(resolve, {
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode || 0,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    deadline = setTimeout(() => {
      const error = new Error("Telegram request timed out");
      error.code = "ETIMEDOUT";
      finish(reject, error);
      request.destroy(error);
    }, options.timeoutMs || TELEGRAM_REQUEST_TIMEOUT_MS);
    let connected = false;
    request.on('socket', socket => {
      connected = !socket.connecting;
      socket.once('secureConnect', () => { connected = true; });
    });
    request.on("error", (error) => {
      if (!connected && request.socket && !request.reusedSocket && error.code === 'ECONNRESET') error.beforeTls = true;
      finish(reject, error);
    });
    if (options.body) request.write(options.body);
    request.end();
  });
}

export function setTelegramTransportForTests(transport = null) {
  _telegramTransport = transport || telegramHttpsRequest;
}

function isAuthorizedIncomingMessage(msg) {
  const incomingChatId = String(msg.chat?.id || "");
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null;
  const chatType = msg.chat?.type || "unknown";

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log("telegram_warn", "Ignoring inbound Telegram messages because TELEGRAM_CHAT_ID is not configured. Auto-registration is disabled for safety.");
      _warnedMissingChatId = true;
    }
    return false;
  }

  if (incomingChatId !== chatId) return false;

  if (chatType !== "private" && ALLOWED_USER_IDS.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log("telegram_warn", "Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.");
      _warnedMissingAllowedUsers = true;
    }
    return false;
  }

  if (ALLOWED_USER_IDS.size > 0) {
    if (!senderUserId || !ALLOWED_USER_IDS.has(senderUserId)) return false;
  }

  return true;
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled() {
  return !!TOKEN;
}

export function shouldRetryTelegramRequest(status, error = null) {
  if (status === 429 || status >= 500) return true;
  if (!error) return false;
  if (error.beforeTls === true && error.code === 'ECONNRESET') return true;
  const retryableCodes = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
  ]);
  const codes = [
    error?.code,
    error?.cause?.code,
    ...(Array.isArray(error?.cause?.errors) ? error.cause.errors.map((item) => item?.code) : []),
  ];
  return codes.some((code) => retryableCodes.has(code));
}

function telegramErrorDetail(error) {
  const codes = [
    error?.code,
    error?.cause?.code,
    ...(Array.isArray(error?.cause?.errors) ? error.cause.errors.map((item) => item?.code) : []),
  ].filter(Boolean);
  return codes.length > 0 ? `${error.message} (${[...new Set(codes)].join(",")})` : error.message;
}

async function requestTelegram(method, body, { attempts = 3, retryServerErrors = true } = {}) {
  let lastError = null;
  const maxAttempts = Math.max(1, Math.min(attempts, TELEGRAM_RETRY_DELAYS_MS.length + 1));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let retryDelayMs = TELEGRAM_RETRY_DELAYS_MS[attempt] || 0;
    try {
      const res = await _telegramTransport(`${BASE}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const payload = await res.json();
        if (payload?.ok === true) return payload;
        lastError = `${method} unconfirmed: Telegram code ${payload?.error_code ?? 'unknown'}`;
        break;
      }

      const errorBody = await res.text();
      lastError = `${method} ${res.status}: ${errorBody.slice(0, 200)}`;
      if (res.status === 429) {
        try {
          const retryAfter = Number(JSON.parse(errorBody)?.parameters?.retry_after);
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            retryDelayMs = Math.min(retryAfter * 1000, TELEGRAM_MAX_RETRY_AFTER_MS);
          }
        } catch { /* use default retry delay */ }
      }
      const retryableStatus = shouldRetryTelegramRequest(res.status)
        && (res.status < 500 || retryServerErrors);
      if (!retryableStatus || attempt === maxAttempts - 1) break;
    } catch (error) {
      lastError = `${method} failed: ${telegramErrorDetail(error)}`;
      if (!shouldRetryTelegramRequest(0, error) || attempt === maxAttempts - 1) break;
    }
    log("telegram_warn", `${lastError}; retrying (${attempt + 2}/${maxAttempts})`);
    await sleep(retryDelayMs);
  }
  log("telegram_error", lastError || `${method} failed`);
  return null;
}

async function postTelegram(method, body) {
  if (!TOKEN || !chatId) return null;
  return requestTelegram(method, { chat_id: chatId, ...body }, {
    retryServerErrors: method !== "sendMessage",
  });
}

async function postTelegramRaw(method, body) {
  if (!TOKEN) return null;
  return requestTelegram(method, body, { attempts: method === "answerCallbackQuery" ? 1 : 3 });
}

export async function sendMessage(text) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: String(text).slice(0, 4096) });
}

export function splitTelegramMessage(text, maxLength = 4096) {
  const source = String(text ?? "");
  if (!source) return [];
  const chunks = [];
  let remaining = source;
  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength + 1);
    let splitAt = window.lastIndexOf("\n\n", maxLength);
    if (splitAt < Math.floor(maxLength / 2)) splitAt = window.lastIndexOf("\n", maxLength);
    if (splitAt < Math.floor(maxLength / 2)) splitAt = maxLength;
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export async function sendMessageChunks(text) {
  const chunks = splitTelegramMessage(text);
  const deliveries = [];
  for (const chunk of chunks) {
    const result = await sendMessage(chunk);
    if (!result?.result?.message_id) return null;
    deliveries.push(result);
  }
  return deliveries;
}

export async function sendMessageWithButtons(text, inlineKeyboard) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", {
    text: String(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function sendHTML(html) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: html.slice(0, 4096), parse_mode: "HTML" });
}

export async function editMessage(text, messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: String(text).slice(0, 4096),
  });
}

export async function editMessageWithButtons(text, messageId, inlineKeyboard) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: String(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!TOKEN || !callbackQueryId) return null;
  return postTelegramRaw("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 200) } : {}),
  });
}

export function hasActiveLiveMessage() {
  return _liveMessageDepth > 0;
}

function createTypingIndicator() {
  if (!TOKEN || !chatId) {
    return { stop() {} };
  }

  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    await postTelegram("sendChatAction", { action: "typing" });
    if (stopped) return;
    timer = setTimeout(() => {
      tick().catch(() => null);
    }, 4000);
  }

  tick().catch(() => null);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function toolLabel(name) {
  const labels = {
    get_token_info: "get token info",
    get_token_narrative: "get token narrative",
    get_token_holders: "get token holders",
    get_top_candidates: "get top candidates",
    get_pool_detail: "get pool detail",
    get_active_bin: "get active bin",
    deploy_position: "deploy position",
    close_position: "close position",
    claim_fees: "claim fees",
    swap_token: "swap token",
    update_config: "update config",
    get_my_positions: "get positions",
    get_wallet_balance: "get wallet balance",
    check_smart_wallets_on_pool: "check smart wallets",
    study_top_lpers: "study top LPers",
    get_top_lpers: "get top LPers",
    search_pools: "search pools",
    discover_pools: "discover pools",
  };
  return labels[name] || name.replace(/_/g, " ");
}

function summarizeToolResult(name, result) {
  if (!result) return "";
  if (result.error) return result.error;
  if (result.reason && result.blocked) return result.reason;
  switch (name) {
    case "deploy_position":
      return result.position ? `position ${String(result.position).slice(0, 8)}...` : "submitted";
    case "close_position":
      return result.success ? "closed" : (result.reason || "failed");
    case "claim_fees":
      return result.claimed_amount != null ? `claimed ${result.claimed_amount}` : "done";
    case "update_config":
      return Object.keys(result.applied || {}).join(", ") || "updated";
    case "get_top_candidates":
      return `${result.candidates?.length ?? 0} candidates`;
    case "get_my_positions":
      return `${result.total_positions ?? result.positions?.length ?? 0} positions`;
    case "get_wallet_balance":
      return `${result.sol ?? "?"} SOL`;
    case "study_top_lpers":
    case "get_top_lpers":
      return `${result.lpers?.length ?? 0} LPers`;
    default:
      return result.success === false ? "failed" : "done";
  }
}

export async function createLiveMessage(title, intro = "Starting...") {
  if (!TOKEN || !chatId) return null;
  const typing = createTypingIndicator();

  const state = {
    title,
    intro,
    toolLines: [],
    footer: "",
    messageId: null,
    flushTimer: null,
    flushPromise: Promise.resolve(false),
    flushRequested: false,
  };

  function render() {
    const sections = [state.title];
    if (state.intro) sections.push(state.intro);
    if (state.toolLines.length > 0) sections.push(state.toolLines.join("\n"));
    if (state.footer) sections.push(state.footer);
    return sections.join("\n\n").slice(0, 4096);
  }

  async function flushNow({ fallbackToNew = false } = {}) {
    state.flushTimer = null;
    state.flushRequested = false;
    const text = render();
    if (!state.messageId) {
      const sent = await sendMessage(text);
      state.messageId = sent?.result?.message_id ?? null;
      return Boolean(state.messageId);
    }
    const edited = await editMessage(text, state.messageId);
    if (edited) return true;
    if (!fallbackToNew) return false;

    state.messageId = null;
    const sent = await sendMessage(text);
    state.messageId = sent?.result?.message_id ?? null;
    return Boolean(state.messageId);
  }

  function queueFlush(options = {}) {
    state.flushPromise = state.flushPromise
      .catch(() => false)
      .then(() => flushNow(options));
    return state.flushPromise;
  }

  function scheduleFlush(delay = 300) {
    if (state.flushTimer) {
      state.flushRequested = true;
      return;
    }
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      queueFlush();
    }, delay);
  }

  async function upsertToolLine(name, icon, suffix = "") {
    const label = toolLabel(name);
    const line = `${icon} ${label}${suffix ? ` ${suffix}` : ""}`;
    const idx = state.toolLines.findIndex((entry) => entry.includes(` ${label}`));
    if (idx >= 0) state.toolLines[idx] = line;
    else state.toolLines.push(line);
    scheduleFlush();
  }

  _liveMessageDepth += 1;
  await queueFlush();

  return {
    async toolStart(name) {
      await upsertToolLine(name, "ℹ️", "...");
    },
    async toolFinish(name, result, success) {
      const icon = success ? "✅" : "❌";
      const summary = summarizeToolResult(name, result);
      await upsertToolLine(name, icon, summary ? `— ${summary}` : "");
    },
    async note(text) {
      state.intro = text;
      scheduleFlush();
    },
    async finalize(finalText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      await state.flushPromise;
      state.footer = finalText;
      const delivered = await queueFlush({ fallbackToNew: true });
      if (!delivered) log("telegram_error", "Final live message delivery failed after retries and fallback");
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
      return delivered;
    },
    async finalizeAndNotify(finalText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      await state.flushPromise;
      state.footer = finalText;
      if (state.messageId) await queueFlush();
      const notification = await sendMessage(`${state.title}\n\n${finalText}`);
      const delivered = Boolean(notification?.result?.message_id);
      if (!delivered) log("telegram_error", "Final cycle notification failed after retries");
      else log("telegram", `Final cycle notification delivered: ${state.title} message_id=${notification.result.message_id}`);
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
      return delivered;
    },
    async fail(errorText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      await state.flushPromise;
      state.footer = `❌ ${errorText}`;
      const delivered = await queueFlush({ fallbackToNew: true });
      if (!delivered) log("telegram_error", "Failed live message delivery failed after retries and fallback");
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
      return delivered;
    },
  };
}


// ─── Long polling ────────────────────────────────────────────────
async function poll(onMessage) {
  while (_polling) {
    try {
      const res = await _telegramTransport(
        `${BASE}/getUpdates?offset=${_offset}&timeout=30`,
        { timeoutMs: 35_000 }
      );
      if (!res.ok) { await sleep(5000); continue; }
      const data = await res.json();
      for (const update of data.result || []) {
        _offset = update.update_id + 1;
        const callback = update.callback_query;
        if (callback?.data && callback?.message) {
          const callbackMsg = {
            chat: callback.message.chat,
            from: callback.from,
            text: callback.data,
          };
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue;
          await onMessage({
            ...callbackMsg,
            isCallback: true,
            callbackQueryId: callback.id,
            callbackData: callback.data,
            messageId: callback.message.message_id,
          });
          continue;
        }
        const msg = update.message;
        if (!msg?.text) continue;
        if (!isAuthorizedIncomingMessage(msg)) continue;
        await onMessage(msg);
      }
    } catch (e) {
      if (!e.message?.includes("aborted")) {
        log("telegram_error", `Poll error: ${e.message}`);
      }
      await sleep(5000);
    }
  }
}

export function startPolling(onMessage) {
  if (!TOKEN) return;
  if (_polling) {
    log("telegram_warn", "Bot polling start ignored — polling already active");
    return;
  }
  _polling = true;
  poll(onMessage); // fire-and-forget
  log("telegram", "Bot polling started");
}

export function stopPolling() {
  _polling = false;
}

// ─── Notification helpers ────────────────────────────────────────

export function escapeHtml(text) {
  if (text == null) return "";
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function notifyDeploy({ pair, amountSol, strategy, position, tx, rangeCoverage, binStep, baseFee }) {
  const rangeCover = rangeCoverage
    ? `${fmtPct(rangeCoverage.downside_pct)} downside | ${fmtPct(rangeCoverage.upside_pct)} upside | ${fmtPct(rangeCoverage.width_pct)} total`
    : "?";
  await sendHTML(
    `🟢 <b>Position Opened</b> — ${escapeHtml(pair) || "?"}\n\n` +
    `🏦 Deployed: ${fmtSol(amountSol)}\n` +
    `📐 Strategy: ${escapeHtml(strategy) || "?"}\n` +
    `📊 Range cover: ${rangeCover}\n` +
    `🧱 Bin step / Base fee: ${binStep ?? "?"} / ${baseFee != null ? `${Number(baseFee).toFixed(2)}%` : "?"}\n` +
    `🆔 Position: <code>${fmtShortId(position)}</code>\n` +
    `🔗 Tx: <code>${fmtShortId(tx, 16)}</code>`
  );
}

export async function notifyClose({ pair, pnlUsd, pnlPct, feesEarnedUsd, deployedSol, strategy, minutesHeld, reason, triggerReason = null, triggerPnlPct = null, settledReason = null }) {
  const safePair = escapeHtml(pair);
  const safeReason = escapeHtml(reason);
  const pnlLine = `💵 PnL: ${fmtSignedUsd(pnlUsd)} USD (${fmtSignedPct(pnlPct)})`;
  const triggerLine = triggerReason
    ? `📍 Triggered: ${escapeHtml(triggerReason)}${triggerPnlPct != null ? ` (${fmtSignedPct(triggerPnlPct)})` : ""}`
    : null;
  const settledLine = settledReason && settledReason !== reason
    ? `🧾 Settled: ${escapeHtml(settledReason)}`
    : null;
  await sendHTML(
    `🔴 <b>Position Closed</b> — ${safePair || "?"}\n\n` +
    `${pnlLine}\n` +
    `💰 Fees earned: ${fmtUsd(feesEarnedUsd)}\n` +
    `🏦 Deployed: ${fmtSol(deployedSol)}\n` +
    `📐 Strategy: ${escapeHtml(strategy) || "?"}\n` +
    `⏱️ Hold time: ${fmtHoldTime(minutesHeld)}\n` +
    `${triggerLine ? `${triggerLine}\n` : ""}` +
    `${settledLine ? `${settledLine}\n` : ""}` +
    `📋 Reason: ${safeReason || "agent decision"}`
  );
}

export async function notifyClaim({ pair, claimedAmountUsd, position, autoSwapEnabled, tx }) {
  await sendHTML(
    `🟡 <b>Fees Claimed</b> — ${escapeHtml(pair) || "?"}\n\n` +
    `💰 Fees claimed: ${fmtUsd(claimedAmountUsd)}\n` +
    `🏦 Position: <code>${fmtShortId(position)}</code>\n` +
    `🔁 Auto-swap: ${autoSwapEnabled ? "yes (to SOL)" : "no"}\n` +
    `🔗 Tx: <code>${fmtShortId(tx, 16)}</code>`
  );
}

export async function notifySwap({ inputSymbol, outputSymbol, amountIn, amountOut, tx }) {
  await sendHTML(
    `🔄 <b>Swapped</b> ${escapeHtml(inputSymbol)} → ${escapeHtml(outputSymbol)}\n` +
    `In: ${escapeHtml(String(amountIn ?? "?"))} | Out: ${escapeHtml(String(amountOut ?? "?"))}\n` +
    `Tx: <code>${escapeHtml(String(tx?.slice(0, 16) ?? ""))}...</code>`
  );
}

export async function notifyOutOfRange({ pair, minutesOOR }) {
  await sendHTML(
    `⚠️ <b>Out of Range</b> ${escapeHtml(pair)}\n` +
    `Been OOR for ${escapeHtml(String(minutesOOR ?? "?"))} minutes`
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}

function fmtSignedPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function fmtUsd(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : "?";
}

function fmtSignedUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}

function fmtSol(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)} SOL` : "?";
}

function fmtHoldTime(value) {
  const totalMinutes = Number(value);
  if (!Number.isFinite(totalMinutes) || totalMinutes < 0) return "?";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = Math.floor(totalMinutes % 60);
  if (hours <= 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

function fmtShortId(value, keep = 8) {
  if (!value) return "?";
  return `${String(value).slice(0, keep)}...`;
}
