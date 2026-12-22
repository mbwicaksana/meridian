import { randomUUID, createHash } from "crypto";
import { ceilOrganicScore } from "../organic-score.js";
import { feePriority, feeWithinBounds, poolEntryBlock, poolEntryMetrics, poolGuardsEnabled } from "../pool-entry-policy.js";
import { checkGuards } from '../guard-evidence.js';
import { fileURLToPath } from "node:url";
import { setDefaultResultOrder } from "dns";
import { config } from "../config.js";
import { log } from "../logger.js";
import { fetchChartIndicatorsForMint } from "./chart-indicators.js";
import { indicatorFailureReason } from "../indicator-evidence.js";
import { closed15mEnd, fromClosedCandles } from '../fallback-indicators.js';
import { normalizeGmgnTokenAgeEvidence } from "../deploy-sizing.js";
import { createGmgnAdmission, parseGmgnCooldown } from "../gmgn-admission.js";

// Force IPv4 — GMGN OpenAPI does not support IPv6
setDefaultResultOrder("ipv4first");

const METEORA_DLMM_API = "https://dlmm.datapi.meteora.ag";
const SUPPORTED_INTERVALS = new Set(["1m", "5m", "1h", "6h", "24h"]);

// Stage2 token-info cache — avoids re-fetching /v1/token/info for tokens already
// enriched recently. Keyed by mint address. Pattern follows okx.js serverEnrichmentCache.
const _tokenInfoCache = new Map();
const TOKEN_INFO_CACHE_MS = 5 * 60 * 1000; // 5 minutes
const GMGN_REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_GMGN_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const GMGN_WEIGHTS = Object.freeze({
  '/v1/market/token_kline': 2,
  "/v1/market/rank": 1,
  "/v1/token/info": 1,
  "/v1/market/token_top_holders": 5,
  "/v1/market/token_top_traders": 5,
});
const GMGN_BODY_LIMIT = 2 * 1024 * 1024;
const observations = new WeakMap();

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(transportError("gmgn_admission_cancelled")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function getApiKey() {
  const key = config.gmgn?.apiKey || process.env.GMGN_API_KEY;
  if (!key) throw new Error("GMGN_API_KEY is required when screeningSource=gmgn.");
  return key;
}

function oneLineText(value, maxLength, fallback, secrets = []) {
  if (typeof value !== "string") return fallback;
  const normalized = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\r\n\t\s]+/g, " ")
    .trim();
  const apiKey = config.gmgn?.apiKey || process.env.GMGN_API_KEY;
  if (
    !normalized ||
    /<!doctype|<\s*\/?\s*[a-z][^>]*>|cloudflare|https?:\/\/[^\s/@]+:[^\s/@]+@/i.test(normalized) ||
    [apiKey, ...secrets].some(key => typeof key === "string" && key && (value.includes(key) || normalized.includes(key)))
  ) return fallback;
  return normalized.slice(0, maxLength);
}

function safeGmgnDetail(value, secrets = []) {
  return oneLineText(value, 200, "", secrets);
}

function safeFilteredName(value, fallback = "unknown") {
  return oneLineText(value, 80, oneLineText(fallback, 80, "unknown"));
}

function safeFilteredReason(value) {
  return oneLineText(value, 240, "upstream error details omitted");
}

function safeGmgnError(message) {
  const error = new Error(message);
  error.gmgnSafe = true;
  return error;
}

function gmgnHttpError(pathname, status, statusText, payload, apiKey, getCurrentKey) {
  const secrets = [apiKey];
  try { secrets.push(getCurrentKey?.()); } catch { /* captured key still applies after removal */ }
  const detail = safeGmgnDetail(
    typeof payload?.message === "string" ? payload.message : payload?.error, secrets
  );
  const standardText = safeGmgnDetail(statusText, secrets);
  const suffix = detail ? `: ${detail}` : standardText ? ` (${standardText})` : "";
  return safeGmgnError(`GMGN ${pathname} HTTP ${status}${suffix}`);
}

function isTimeoutError(error) {
  return error?.name === "AbortError" || error?.name === "TimeoutError";
}

function normalizeInterval(value, fallback = "5m") {
  const normalized = String(value || fallback).trim();
  return SUPPORTED_INTERVALS.has(normalized) ? normalized : fallback;
}

export function evaluateSniperCount(value, maxValue, mode = "off") {
  const count = value == null || value === "" ? null : Number(value);
  const threshold = Number(maxValue);
  const normalizedMode = ["off", "live"].includes(String(mode).toLowerCase())
    ? String(mode).toLowerCase()
    : "off";
  const comparable = Number.isFinite(count) && Number.isFinite(threshold) && threshold >= 0;
  const wouldReject = comparable && count > threshold;
  return {
    mode: normalizedMode,
    count: Number.isFinite(count) ? count : null,
    threshold: Number.isFinite(threshold) ? threshold : null,
    would_reject: wouldReject,
    reject: normalizedMode === "live" && wouldReject,
  };
}



function appendParams(url, params = {}) {
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const entry of value.filter((item) => item != null && item !== "")) {
        url.searchParams.append(key, String(entry));
      }
    } else {
      url.searchParams.set(key, String(value));
    }
  }
}

function transportError(code) {
  return Object.assign(safeGmgnError(`GMGN ${code}`), { code });
}

function admissionError(error) {
  if (error?.code === "gmgn_admission_superseded") {
    return transportError("deferred_superseded");
  }
  if (error?.code === "deferred_rate_limit") {
    error.gmgnRateLimited = true;
    error.cooldown_source = error.source;
    if (typeof error.retry_at === "number" && Number.isFinite(error.retry_at) && error.retry_at >= 0 && error.retry_at <= 8.64e15) {
      error.retry_at = new Date(error.retry_at).toISOString();
    }
    error.gmgnSafe = true;
  }
  return error;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
}

function rateLimitedResponse(status, payload) {
  const fields = [payload, payload?.error, payload?.data, payload?.data?.error];
  return status === 429 || fields.some(field =>
    [field?.code, field?.error_code, field?.status, typeof field === "string" ? field : null]
      .some(code => code === "RATE_LIMIT_EXCEEDED" || code === "RATE_LIMIT_BANNED") ||
    [field?.message, typeof field?.error === "string" ? field.error : null]
      .some(message => typeof message === "string" && /temporarily banned/i.test(message))
  );
}

async function boundedGmgnBody(res, signal) {
  // Never call unbounded text()/json(); cancellation must settle before releasing the lease.
  if (!res.body?.getReader) return null;
  const reader = res.body.getReader();
  let size = 0;
  let text = "";
  const decoder = new TextDecoder();
  let cancellation;
  const cancel = () => { cancellation ||= Promise.resolve(reader.cancel()).catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw transportError("gmgn_admission_cancelled");
      if (done) break;
      size += value.byteLength;
      if (size > GMGN_BODY_LIMIT) {
        cancel();
        throw safeGmgnError("GMGN response body limit exceeded");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    try { return JSON.parse(text); } catch { return null; }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (cancellation) await cancellation;
    reader.releaseLock();
  }
}

export function getGmgnObservation(payload) {
  return payload && typeof payload === "object" ? observations.get(payload) || null : null;
}

// Injection creates a separate context, never a switch that disables the production gate.
export function createGmgnTransport({
  admission = null, fetchImpl = (...args) => fetch(...args), now = Date.now,
  monotonic = null,
  wait = sleep, setTimer = setTimeout, clearTimer = clearTimeout,
  getSettings = () => config.gmgn, getKey = getApiKey,
} = {}) {
  const gates = new Map();
  const flights = new Set();
  let subscribers = 0;
  function settings() {
    const g = getSettings();
    const delay = g.requestDelayMs === undefined ? 2500 : g.requestDelayMs;
    const retries = g.maxRetries === undefined ? 2 : g.maxRetries;
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0 ||
        typeof retries !== "number" || !Number.isSafeInteger(retries) || retries < 0) {
      throw transportError("gmgn_admission_config");
    }
    let base;
    try { base = new URL(g.baseUrl || "https://openapi.gmgn.ai"); }
    catch { throw transportError("gmgn_admission_config"); }
    if (base.username || base.password || base.search || base.hash || base.pathname !== "/" ||
        base.protocol !== "https:") throw transportError("gmgn_admission_config");
    const key = getKey();
    const partition = createHash("sha256").update(JSON.stringify([base.origin, key])).digest("hex");
    let gate = admission || gates.get(partition);
    if (!gate) {
      if (gates.size >= 8) throw transportError("gmgn_admission_queue_full");
      gate = createGmgnAdmission({ rootDir: fileURLToPath(new URL("../", import.meta.url)), partition });
      gates.set(partition, gate);
    }
    return { base: base.origin, key, partition, gate, delay, retries };
  }
  const finish = (flight, error, payload) => {
    for (const subscriber of [...flight.subscribers]) subscriber.finish(error, payload);
  };
  const getDeadlineAt = flight => {
    for (const subscriber of [...flight.subscribers]) {
      if (subscriber.remaining() <= 0) subscriber.finish(transportError("gmgn_admission_deadline"));
    }
    const remaining = Math.max(0, ...[...flight.subscribers].map(subscriber => subscriber.remaining()));
    return Number.isFinite(remaining) ? now() + remaining : undefined;
  };
  async function execute(flight, cfg, pathname, options, params, body, method, retries) {
    const pause = options.wait || wait;
    let retryLease;
    try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      getDeadlineAt(flight);
      if (flight.controller.signal.aborted) throw transportError("gmgn_admission_cancelled");
      // A queued generation can absorb stricter consumers until its first dispatch.
      while (now() < flight.minRequestedAt) {
        await pause(Math.min(1000, flight.minRequestedAt - now()), flight.controller.signal);
        if (flight.controller.signal.aborted) throw transportError("gmgn_admission_cancelled");
      }
      const admissionOptions = { weight: GMGN_WEIGHTS[pathname], minDelayMs: cfg.delay,
        signal: flight.controller.signal, caller: options.consumer, expectedEpoch: options.expectedEpoch,
        getDeadlineAt: () => getDeadlineAt(flight) };
      const lease = retryLease || await cfg.gate.acquire(admissionOptions);
      if (retryLease) await lease.retry(admissionOptions);
      getDeadlineAt(flight);
      if (flight.controller.signal.aborted || now() < flight.minRequestedAt) {
        await lease.release({ type: retryLease ? "cancelled" : "not_dispatched" });
        retryLease = null;
        if (flight.controller.signal.aborted) throw transportError("gmgn_admission_cancelled");
        attempt--;
        continue;
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      flight.controller.signal.addEventListener("abort", abort, { once: true });
      let timeoutSignal;
      let timer;
      let settlementTimer;
      let timeoutTask;
      let attemptTimedOut = false;
      let outcome = "failure";
      let failure;
      let retryable = false;
      let rateHeaders;
      let bodyTask;
      let bodySettled = false;
      flight.deferBeforeCancel = null;
      try {
        const timedOut = () => timeoutTask ||= (async () => {
          attemptTimedOut = true;
          controller.abort();
          if (rateHeaders) {
            try {
              await lease.defer(parseGmgnCooldown({ headers: rateHeaders, now: now() }));
              await cfg.gate.preflight();
            } catch (error) {
              finish(flight, admissionError(error));
              return;
            }
          }
          // Cooperative cancellation can retry. A stuck dependency releases callers,
          // but its lease stays occupied until real transport/body settlement.
          settlementTimer = setTimer(() => finish(flight, outcome === "auth"
            ? transportError("gmgn_auth_blocked") : safeGmgnError(`GMGN ${pathname} request timed out`)), 1000);
        })();
        timer = setTimer(timedOut, GMGN_REQUEST_TIMEOUT_MS);
        timeoutSignal = options.signalFactory?.();
        timeoutSignal?.addEventListener("abort", timedOut, { once: true });
        flight.timeoutListener = timedOut;
        if (timeoutSignal?.aborted) timedOut();
        if (controller.signal.aborted) {
          outcome = retryLease ? "cancelled" : "not_dispatched";
          throw transportError("gmgn_admission_cancelled");
        }
        const url = new URL(`${cfg.base}${pathname}`);
        const requestedAt = now();
        flight.requestedAt = requestedAt;
        appendParams(url, { ...params, timestamp: Math.floor(requestedAt / 1000), client_id: randomUUID() });
        const res = await fetchImpl(url, { method, headers: { "X-APIKEY": cfg.key, "Content-Type": "application/json" },
          body, signal: controller.signal, redirect: "manual" });
        // Header evidence survives unread/failed bodies. Only parsed exceptions override it.
        if (res.status === 401 || res.status === 403) outcome = "auth";
        // Own the body before persistence can throw. Every exit must settle it.
        bodyTask = boundedGmgnBody(res, controller.signal);
        bodyTask.then(() => { bodySettled = true; }, () => { bodySettled = true; });
        if (res.status >= 300 && res.status < 400) throw transportError("gmgn_redirect_disallowed");
        // Header-only 429 is recorded even if the body stalls or exceeds its bound.
        if (res.status === 429) {
          _tokenInfoCache.clear();
          outcome = "rate_limit";
          rateHeaders = res.headers;
          flight.deferBeforeCancel = () => lease.defer(parseGmgnCooldown({ headers: res.headers, now: now() }));
          const reset = parseGmgnCooldown({ headers: res.headers, now: now() });
          if (reset.source !== "local_fallback") {
            try { await lease.defer(reset); } catch (error) {
              controller.abort();
              const parsed = await bodyTask.catch(() => null);
              // Parsing may have finished while SQLite was busy. Retain a later body
              // reset in the lease even if the second persistence attempt also fails.
              await lease.defer(parseGmgnCooldown({ headers: res.headers, body: parsed, now: now() })).catch(() => {});
              throw error;
            }
          }
        }
        let payload;
        try { payload = await bodyTask; }
        catch (error) { if (res.status !== 429) throw error; }
        if (rateLimitedResponse(res.status, payload)) {
          _tokenInfoCache.clear();
          outcome = "rate_limit";
          await lease.defer(parseGmgnCooldown({ headers: res.headers, body: payload, now: now() }));
          try { await cfg.gate.preflight(); } catch (error) { throw admissionError(error); }
          throw admissionError(Object.assign(transportError("deferred_rate_limit"), {
            ...parseGmgnCooldown({ headers: res.headers, body: payload, now: now() }),
          }));
        }
        const detail = safeGmgnDetail(payload?.message || payload?.error);
        const timestampExpired = res.status === 401 && /timestamp expired/i.test(detail);
        if (timestampExpired) outcome = "failure";
        getDeadlineAt(flight);
        if (controller.signal.aborted) throw transportError("gmgn_admission_cancelled");
        const validJson = payload !== null && typeof payload === "object";
        const jsonFailure = payload?.success === false || payload?.ok === false || !!payload?.error ||
          (payload?.code != null && ![0, "0", 200, "200", "SUCCESS"].includes(payload.code));
        if (res.ok && validJson && !jsonFailure) {
          outcome = "success";
          observations.set(payload, Object.freeze({ requestedAt: new Date(requestedAt).toISOString(), receivedAt: new Date(now()).toISOString(), cooldown_epoch: lease.cooldown_epoch }));
          return payload;
        }
        retryable = (res.ok && !validJson) || RETRYABLE_GMGN_STATUSES.has(res.status) || timestampExpired;
        failure = res.ok && !validJson ? safeGmgnError(`GMGN ${pathname} invalid JSON response`)
          : gmgnHttpError(pathname, res.status, res.statusText, payload, cfg.key, getKey);
        if (outcome === "auth") failure.code = "gmgn_auth_blocked";
      } catch (error) {
        const coded = typeof error?.code === "string" && (error.code.startsWith("gmgn_") || error.code === "deferred_rate_limit");
        failure = error?.gmgnSafe || coded
          ? admissionError(error) : safeGmgnError(`GMGN ${pathname} ${isTimeoutError(error) ? "request timed out" : "network error"}`);
        retryable = !error?.gmgnSafe && !coded;
        if (attemptTimedOut && outcome === "failure" && !flight.controller.signal.aborted) {
          failure = safeGmgnError(`GMGN ${pathname} request timed out`);
          retryable = true;
        }
        if (outcome === "auth") {
          failure = transportError("gmgn_auth_blocked");
          retryable = false;
        }
        if (flight.controller.signal.aborted && outcome === "failure") outcome = "cancelled";
      } finally {
        if (bodyTask && !bodySettled) {
          controller.abort();
          await bodyTask.catch(() => {});
        }
        clearTimer(timer);
        if (timeoutTask) await timeoutTask;
        clearTimer(settlementTimer);
        timeoutSignal?.removeEventListener("abort", flight.timeoutListener);
        flight.controller.signal.removeEventListener("abort", abort);
        // Not a Promise.race finally: occupancy survives an abort-ignoring fetch/body.
        if (lease.probe && outcome === "failure" && retryable && attempt < retries && !flight.controller.signal.aborted) {
          retryLease = lease;
        } else {
          retryLease = null;
          await lease.release({ type: outcome });
        }
        flight.deferBeforeCancel = null;
      }
      if (!retryable || attempt >= retries || flight.controller.signal.aborted) throw failure;
      await pause(Math.min(30_000, 3000 * 2 ** attempt), flight.controller.signal);
    }
    } finally {
      if (retryLease) await retryLease.release({ type: flight.controller.signal.aborted ? "cancelled" : "failure" });
    }
  }
  return {
    now,
    cacheScope() { return settings().partition; },
    async status() { return settings().gate.status(); },
    async assertAvailable() {
      try { return await settings().gate.preflight(); } catch (error) { throw admissionError(error); }
    },
    async fetch(pathname, options = {}) {
      if (!Object.hasOwn(GMGN_WEIGHTS, pathname)) throw transportError("gmgn_admission_config");
      const cfg = settings();
      const method = String(options.method || "GET").toUpperCase();
      const retries = options.maxRetriesOverride == null ? cfg.retries : options.maxRetriesOverride;
      if (!Number.isSafeInteger(retries) || retries < 0) throw transportError("gmgn_admission_config");
      if (options.expectedEpoch !== undefined && (!Number.isSafeInteger(options.expectedEpoch) || options.expectedEpoch < 0)) throw transportError("gmgn_admission_config");
      for (const value of [options.deadlineAt, options.minRequestedAt]) {
        if (value != null && (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 8.64e15)) {
          throw transportError("gmgn_admission_config");
        }
      }
      if (options.signal?.aborted) throw transportError("gmgn_admission_cancelled");
      if (options.deadlineAt != null && options.deadlineAt <= now()) throw transportError("gmgn_admission_deadline");
      const monoNow = monotonic || cfg.gate.monotonic || (() => performance.now());
      const deadlineMono = options.deadlineAt == null ? Infinity : monoNow() + options.deadlineAt - now();
      const remaining = () => options.deadlineAt == null ? Infinity : Math.min(options.deadlineAt - now(), deadlineMono - monoNow());
      const query = new URL("https://identity.invalid");
      appendParams(query, options.params);
      query.searchParams.delete("timestamp");
      query.searchParams.delete("client_id");
      query.searchParams.sort();
      for (const key of ["filters", "platforms", "tags"]) {
        const values = query.searchParams.getAll(key).sort();
        query.searchParams.delete(key);
        for (const value of values) query.searchParams.append(key, value);
      }
      const params = Object.create(null);
      for (const key of new Set(query.searchParams.keys())) {
        const values = query.searchParams.getAll(key);
        params[key] = values.length === 1 ? values[0] : values;
      }
      const body = options.body == null ? null : JSON.stringify(stableValue(options.body));
      // Idle-only reads may fail fast. Never let them own a live subscriber.
      const shadow = ['price_shadow','volume_shadow'].includes(options.consumer);
      const identity = createHash("sha256").update(JSON.stringify([cfg.partition, method, pathname, params, body, retries, cfg.delay, options.expectedEpoch, shadow])).digest("hex");
      const minRequestedAt = options.minRequestedAt ?? -Infinity;
      let flight = ["GET", "HEAD"].includes(method) ? [...flights].find(entry => entry.identity === identity &&
        entry.wait === options.wait && entry.signalFactory === options.signalFactory &&
        !entry.controller.signal.aborted && (entry.requestedAt == null || entry.requestedAt >= minRequestedAt)) : null;
      if (subscribers >= 1024 || flight?.subscribers.size >= 64 || (!flight && flights.size >= 256)) {
        throw transportError("gmgn_admission_queue_full");
      }
      const fresh = !flight;
      if (fresh) {
        flight = { identity, wait: options.wait, signalFactory: options.signalFactory, requestedAt: null, minRequestedAt, controller: new AbortController(), subscribers: new Set() };
        flights.add(flight);
      } else if (flight.requestedAt == null) flight.minRequestedAt = Math.max(flight.minRequestedAt, minRequestedAt);
      const result = new Promise((resolve, reject) => {
        let timer;
        const subscriber = { remaining, finish(error, payload) {
          if (!flight.subscribers.delete(subscriber)) return;
          subscribers--;
          clearTimer(timer);
          options.signal?.removeEventListener("abort", abort);
          if (!flight.subscribers.size) flight.controller.abort();
          if (!error && remaining() <= 0) error = transportError("gmgn_admission_deadline");
          if (error && flight.deferBeforeCancel) {
            // Known HTTP 429 must reach shared state before a subscriber exits,
            // even when its deadline interrupts an as-yet unread reset body.
            flight.deferBeforeCancel().then(() => reject(admissionError(error)), failure => reject(admissionError(failure)));
          } else error ? reject(admissionError(error)) : resolve(payload);
        } };
        const abort = () => subscriber.finish(transportError("gmgn_admission_cancelled"));
        flight.subscribers.add(subscriber);
        subscribers++;
        options.signal?.addEventListener("abort", abort, { once: true });
        const deadline = () => {
          const left = remaining();
          if (left <= 0) subscriber.finish(transportError("gmgn_admission_deadline"));
          else timer = setTimer(deadline, Math.min(left, 2 ** 31 - 1));
        };
        if (options.deadlineAt != null) deadline();
        if (options.signal?.aborted) abort();
      });
      if (fresh) {
        execute(flight, cfg, pathname, options, params, body, method, retries).then(
          payload => { flights.delete(flight); finish(flight, null, payload); },
          error => { flights.delete(flight); finish(flight, admissionError(error)); }
        );
      }
      return result;
    },
  };
}

const gmgnTransport = createGmgnTransport();

export async function gmgnFetch(pathname, options = {}) {
  return (options.transport || gmgnTransport).fetch(pathname, options);
}

export async function getGmgnAvailability({ transport = gmgnTransport } = {}) {
  return transport.status();
}

export async function assertGmgnAvailable({ transport = gmgnTransport } = {}) {
  return transport.assertAvailable();
}

function isGmgnDeferred(error) {
  return error?.gmgnRateLimited || error?.code === "deferred_rate_limit" || error?.code === "deferred_superseded" ||
    (typeof error?.code === "string" && error.code.startsWith("gmgn_admission_")) || error?.code === "gmgn_auth_blocked";
}

function checkContext(context) {
  if (context.signal?.aborted) throw transportError("gmgn_admission_cancelled");
  if (context.deadlineAt != null && context.deadlineAt <= (context.transport?.now || Date.now)()) {
    throw transportError("gmgn_admission_deadline");
  }
}

async function contextRead(operation, context) {
  checkContext(context);
  const controller = new AbortController();
  const abort = () => controller.abort();
  context.signal?.addEventListener("abort", abort, { once: true });
  const remaining = context.deadlineAt == null ? GMGN_REQUEST_TIMEOUT_MS
    : Math.max(0, context.deadlineAt - (context.transport?.now || Date.now)());
  const timer = setTimeout(abort, Math.min(GMGN_REQUEST_TIMEOUT_MS, remaining));
  let onAbort;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise((_, reject) => {
        onAbort = () => reject(transportError(context.signal?.aborted ? "gmgn_admission_cancelled" : "gmgn_admission_deadline"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    context.signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", onAbort);
  }
}

export function gmgnPriceEvidence(info, mint) {
  if (!mint || info?.address !== mint || (info.chain != null && info.chain !== 'sol')) return null;
  const price = requiredNum(info.price?.price ?? info.price);
  const ath = requiredNum(info.ath_price);
  const pct = price > 0 && ath > 0 ? price / ath * 100 : null;
  return { price, ath, priceVsAthPct: Number.isFinite(pct) && pct > 0 ? pct : null };
}

export async function fetchFreshGmgnTokenAgeEvidence(expectedBaseMint, options = {}) {
  const payload = await gmgnFetch("/v1/token/info", { ...options,
    minRequestedAt: options.minRequestedAt ?? (options.transport?.now || Date.now)(),
    params: { chain: "sol", address: expectedBaseMint } });
  const { requestedAt, receivedAt, cooldown_epoch:cooldownEpoch } = getGmgnObservation(payload);
  const info = (payload && typeof payload === "object" && payload.data?.data) || payload?.data || payload;
  const responseMint = typeof info?.address === "string" ? info.address.trim() : null;
  const { price, priceVsAthPct } = gmgnPriceEvidence(info, expectedBaseMint) ?? {};
  const supply = requiredNum(info?.circulating_supply);
  const botRate = requiredNum(info?.stat?.bot_degen_rate);
  return Object.freeze({
    requestedAt,
    receivedAt,
    responseMint,
    cooldownEpoch,
    priceVsAthPct: priceVsAthPct ?? null,
    botDegenPct: responseMint === expectedBaseMint && (!info.chain || info.chain==='sol') && botRate != null && botRate>=0 && botRate<=1
      ? botRate*100 : null,
    bundlerPct: responseMint === expectedBaseMint && (!info.chain || info.chain==='sol') && requiredNum(info.stat?.top_bundler_trader_percentage)!=null
      ? ratioPct(info.stat.top_bundler_trader_percentage) : null,
    volume5m: requiredNum(info?.price?.volume_5m),
    marketCap: price > 0 && supply > 0 ? price * supply : null,
    identityMismatch: (responseMint != null && responseMint !== expectedBaseMint) || (info?.chain != null && info.chain!=='sol'),
    evidence: normalizeGmgnTokenAgeEvidence(info, { expectedBaseMint, requestedAt, receivedAt }),
  });
}

function addFiltered(filtered, stage, name, reason, fallbackName = "unknown") {
  filtered.push({
    stage,
    name: safeFilteredName(name, fallbackName),
    reason: safeFilteredReason(reason),
  });
}

function unwrapList(payload, keys = ["list", "rank", "data"], required = false) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    if (Array.isArray(payload?.[key])) return payload[key];
    if (Array.isArray(payload?.data?.[key])) return payload.data[key];
    if (Array.isArray(payload?.data?.data?.[key])) return payload.data.data[key];
  }
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.data)) return payload.data.data;
  if (required) throw safeGmgnError("GMGN required list evidence unavailable");
  return [];
}

export function uniqueGmgnRankTokens(payload) {
  const seen = new Set();
  return unwrapList(payload, ["rank", "list", "data"]).filter(token => {
    const mint = typeof token?.address === "string" ? token.address.trim() : "";
    if (!mint || seen.has(mint)) return false;
    seen.add(mint);
    return true;
  });
}

export async function fetchBoundedGmgnRank(params, {
  request = gmgnFetch,
  emit = log,
  minimumUniqueMints = 20,
  ...context
} = {}) {
  minimumUniqueMints = Math.min(minimumUniqueMints, Math.max(1, Number(params?.limit || minimumUniqueMints)));
  const firstPayload = await request("/v1/market/rank", { ...context, params });
  const first = uniqueGmgnRankTokens(firstPayload);
  const firstObservation = getGmgnObservation(firstPayload);
  if (firstObservation) observations.set(first, firstObservation);
  if (first.length >= minimumUniqueMints) return first;

  let second = null;
  let retryError = null;
  try {
    const secondPayload = await request("/v1/market/rank", { ...context, params, maxRetriesOverride: 0 });
    second = uniqueGmgnRankTokens(secondPayload);
    const secondObservation = getGmgnObservation(secondPayload);
    if (secondObservation) observations.set(second, secondObservation);
  } catch (error) {
    retryError = error;
  }
  const selected = second && second.length > first.length ? second : first;
  try {
    emit("gmgn_rank_retry", JSON.stringify({
      event: "GMGN_RANK_SHORT_RESPONSE_RETRY",
      threshold: minimumUniqueMints,
      requested_limit: params.limit,
      first_unique_mints: first.length,
      second_unique_mints: second?.length ?? null,
      selected_attempt: selected === second ? 2 : 1,
      selected_unique_mints: selected.length,
      outcome: retryError?.gmgnRateLimited
        ? "rate_limited"
        : retryError
          ? "retry_failed_first_retained"
          : selected === second ? "second_selected" : "first_retained",
    }));
  } catch { /* telemetry only */ }
  if (isGmgnDeferred(retryError)) throw retryError;
  return selected;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function optionalNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function requiredNum(value) {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function scoreMetric(value) {
  if (value == null) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function boolish(value) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true" || String(value).toLowerCase() === "yes";
}

function ratioPct(value) {
  const n = optionalNum(value);
  if (n == null) return null;
  return Number((n * 100).toFixed(2));
}

function trimPct(value) {
  const n = optionalNum(value);
  if (n == null) return "unknown";
  const pct = ratioPct(n);
  return `${parseFloat(pct.toFixed(2))}%`;
}

function fmtUsd(value) {
  const n = optionalNum(value);
  if (n == null) return "unknown";
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function fmtSol(value) {
  const n = optionalNum(value);
  if (n == null) return "unknown";
  return `${parseFloat(n.toFixed(4))} SOL`;
}

function fmtNum(value, decimals = 2) {
  const n = optionalNum(value);
  if (n == null) return "unknown";
  return parseFloat(n.toFixed(decimals));
}

function hasTag(entry, tag) {
  const tags = []
    .concat(entry?.tags || [])
    .concat(entry?.maker_token_tags || [])
    .map((value) => String(value || "").toLowerCase());
  return tags.includes(tag);
}

function entryName(entry) {
  return String(entry?.name || entry?.twitter_username || entry?.username || entry?.label || entry?.address || entry || "").trim();
}

function entryAmountPct(entry) {
  const raw = entry?.amount_percentage ?? entry?.balance_percentage ?? entry?.amount_cur_percentage;
  const n = optionalNum(raw);
  if (n == null) return 0;
  return n > 1 ? n : n * 100;
}

function isPreferredKol(entry) {
  const preferred = config.gmgn.preferredKolNames
    .map((name) => String(name || "").trim().toLowerCase())
    .filter(Boolean);
  if (!preferred.length) return false;
  const normalized = entryName(entry).toLowerCase();
  return preferred.some((preferredName) => normalized.includes(preferredName));
}

function isDumpKol(entry) {
  const dump = (config.gmgn.dumpKolNames || [])
    .map((name) => String(name || "").trim().toLowerCase())
    .filter(Boolean);
  if (!dump.length) return false;
  const normalized = entryName(entry).toLowerCase();
  return dump.some((dumpName) => normalized.includes(dumpName));
}

export function passBasicRankFilter(token) {
  const g = config.gmgn;
  const reasons = [];
  const tokenAgeHours = num(token.creation_timestamp) > 0
    ? (Date.now() / 1000 - num(token.creation_timestamp)) / 3600
    : null;
  
  // Log token age verification for monitoring
  const tokenSymbol = token.symbol || token.address?.slice(0, 8) || "unknown";
  if (tokenAgeHours != null) {
    log("gmgn", `[AGE_CHECK] ${tokenSymbol}: age=${tokenAgeHours.toFixed(2)}h, min=${g.minTokenAgeHours}h, max=${g.maxTokenAgeHours || "none"}h, creation_ts=${token.creation_timestamp}`);
  } else {
    log("gmgn", `[AGE_CHECK] ${tokenSymbol}: age=null (no creation_timestamp), min=${g.minTokenAgeHours}h - rejecting unverifiable age`);
  }
  
  if (num(token.market_cap) < g.minMcap) reasons.push(`mcap ${fmtUsd(token.market_cap)} < min ${fmtUsd(g.minMcap)}`);
  if (g.maxMcap != null && num(token.market_cap) > g.maxMcap) reasons.push(`mcap ${fmtUsd(token.market_cap)} > max ${fmtUsd(g.maxMcap)}`);
  if (num(token.bundler_rate) > g.maxBundlerRate) reasons.push(`bundler ${trimPct(token.bundler_rate)} > max ${trimPct(g.maxBundlerRate)}`);
  if ((g.minTokenAgeHours != null || g.maxTokenAgeHours != null) && tokenAgeHours == null) {
    reasons.push("age unavailable while age filter is required");
  }
  if (g.minTokenAgeHours != null && tokenAgeHours != null && tokenAgeHours < g.minTokenAgeHours) {
    reasons.push(`age ${fmtNum(tokenAgeHours)}h < min ${g.minTokenAgeHours}h`);
  }
  if (g.maxTokenAgeHours != null && tokenAgeHours != null && tokenAgeHours > g.maxTokenAgeHours) {
    reasons.push(`age ${fmtNum(tokenAgeHours)}h > max ${g.maxTokenAgeHours}h`);
  }
  if (num(token.volume) < g.minVolume) reasons.push(`volume ${fmtUsd(token.volume)} < min ${fmtUsd(g.minVolume)}`);
  const sniperEvaluation = evaluateSniperCount(token.sniper_count, g.maxSniperCount, g.sniperCountMode);
  if (sniperEvaluation.reject) {
    reasons.push(`snipers ${sniperEvaluation.count} > max ${sniperEvaluation.threshold}`);
  }
  
  // Log final result
  if (reasons.length === 0) {
    log("gmgn", `[AGE_CHECK] ${tokenSymbol}: PASS (age=${tokenAgeHours?.toFixed(2) || "null"}h)`);
  } else {
    log("gmgn", `[AGE_CHECK] ${tokenSymbol}: REJECT - ${reasons.join(", ")}`);
  }
  
  return { pass: reasons.length === 0, reasons };
}

function analyzeSecurity(security = {}) {
  const g = config.gmgn;
  const reasons = [];
  if (security.renounced_mint != null && !boolish(security.renounced_mint)) reasons.push("mint not renounced");
  if (security.renounced_freeze_account != null && !boolish(security.renounced_freeze_account)) reasons.push("freeze not renounced");
  if (String(security.is_honeypot || "").toLowerCase() === "yes") reasons.push("honeypot");
  if (boolish(security.is_wash_trading)) reasons.push("wash trading");
  if (String(security.creator_token_status || "").toLowerCase() === "creator_hold") reasons.push("creator still holding");
  if (num(security.rug_ratio) > g.maxRugRatio) reasons.push(`rug ratio ${ratioPct(security.rug_ratio)}%`);
  if (num(security.top_10_holder_rate) > g.maxTop10HolderRate) reasons.push(`top10 ${ratioPct(security.top_10_holder_rate)}%`);
  if (num(security.bundler_trader_amount_rate) > g.maxBundlerRate) reasons.push(`bundler ${ratioPct(security.bundler_trader_amount_rate)}%`);
  if (num(security.rat_trader_amount_rate) > g.maxRatTraderRate) reasons.push(`insider ${ratioPct(security.rat_trader_amount_rate)}%`);
  if (num(security.sniper_count) > g.maxSniperCount) reasons.push(`snipers ${num(security.sniper_count)}`);
  return { passed: reasons.length === 0, reasons };
}

function analyzeTokenInfo(info = {}, mint) {
  const g = config.gmgn;
  const stat = info.stat || {};
  const tags = info.wallet_tags_stat || {};
  const reasons = [];
  const requiredRisk = Object.fromEntries([
    "top_10_holder_rate",
    "dev_team_hold_rate",
    "bot_degen_rate",
    "fresh_wallet_rate",
    "top_bundler_trader_percentage",
    "top_rat_trader_percentage",
  ].map((field) => {
    const value = requiredNum(stat[field]);
    if (value == null) reasons.push(`${field} evidence unavailable`);
    return [field, value];
  }));
  const smartWallets = num(tags.smart_wallets);
  const kolWallets = num(tags.renowned_wallets);
  const tradeFeeSol = num(info.trade_fee);
  const prices = gmgnPriceEvidence(info, mint);
  if (!prices) reasons.push('token info identity mismatch');
  const priceVsAthPct = prices?.priceVsAthPct ?? null;
  const athFilter = g.athFilterPct;
  if (athFilter != null && priceVsAthPct == null) reasons.push('ATH evidence unavailable');
  if (athFilter != null && priceVsAthPct != null) {
    const threshold = 100 + Number(athFilter);
    if (priceVsAthPct > threshold) reasons.push(`price ${fmtNum(priceVsAthPct)}% of ATH > max ${fmtNum(threshold)}%`);
  }
  const totalFeeSol = num(info.total_fee);
  if (num(info.holder_count) < g.minHolders) reasons.push(`holders ${num(info.holder_count)} < min ${g.minHolders}`);
  if (totalFeeSol < g.minTotalFeeSol) reasons.push(`total fee ${fmtSol(totalFeeSol)} < min ${fmtSol(g.minTotalFeeSol)}`);
  if (requiredRisk.top_10_holder_rate > g.maxTop10HolderRate) reasons.push(`top10 ${trimPct(requiredRisk.top_10_holder_rate)} > max ${trimPct(g.maxTop10HolderRate)}`);
  if (g.maxDevTeamHoldRate != null && requiredRisk.dev_team_hold_rate > g.maxDevTeamHoldRate) reasons.push(`dev team ${trimPct(requiredRisk.dev_team_hold_rate)} > max ${trimPct(g.maxDevTeamHoldRate)}`);
  if (requiredRisk.bot_degen_rate > g.maxBotDegenRate) reasons.push(`bot degen ${trimPct(requiredRisk.bot_degen_rate)} > max ${trimPct(g.maxBotDegenRate)}`);
  if (g.maxFreshWalletRate != null && requiredRisk.fresh_wallet_rate > g.maxFreshWalletRate) reasons.push(`fresh wallets ${trimPct(requiredRisk.fresh_wallet_rate)} > max ${trimPct(g.maxFreshWalletRate)}`);
  if (requiredRisk.top_bundler_trader_percentage > g.maxBundlerRate) reasons.push(`bundler ${trimPct(requiredRisk.top_bundler_trader_percentage)} > max ${trimPct(g.maxBundlerRate)}`);
  if (requiredRisk.top_rat_trader_percentage > g.maxRatTraderRate) reasons.push(`insider ${trimPct(requiredRisk.top_rat_trader_percentage)} > max ${trimPct(g.maxRatTraderRate)}`);
  return {
    passed: reasons.length === 0,
    reasons,
    smartWallets,
    kolWallets,
    priceVsAthPct,
    tradeFeeSol,
    totalFeeSol,
    top10HolderPct: ratioPct(requiredRisk.top_10_holder_rate),
    devTeamHoldPct: ratioPct(requiredRisk.dev_team_hold_rate),
    botDegenCount: num(stat.bot_degen_count),
    botDegenPct: ratioPct(requiredRisk.bot_degen_rate),
    freshWalletPct: ratioPct(requiredRisk.fresh_wallet_rate),
    bundlerPct: ratioPct(requiredRisk.top_bundler_trader_percentage),
    insiderPct: ratioPct(requiredRisk.top_rat_trader_percentage),
    sniperWallets: num(tags.sniper_wallets),
    bundlerWallets: num(tags.bundler_wallets),
    whaleWallets: num(tags.whale_wallets),
    freshWallets: num(tags.fresh_wallets),
  };
}

export function analyzeHoldersAndTraders(holders = [], traders = []) {
  const g = config.gmgn;
  const hasEvidenceRecord = (entry) => entry && typeof entry === "object" && !Array.isArray(entry) &&
    typeof entry.address === "string" && entry.address.trim() &&
    (Array.isArray(entry.tags) || Array.isArray(entry.maker_token_tags));
  const reasons = [];
  if (!holders.length || !holders.every(hasEvidenceRecord)) reasons.push("holder evidence unavailable");
  if (!traders.length || !traders.every(hasEvidenceRecord)) reasons.push("trader evidence unavailable");
  const combined = [...holders, ...traders];
  const kolHolders = holders.filter((entry) => hasTag(entry, "kol") && !entry.end_holding_at);
  const kolHolding = kolHolders.length;
  const smartHolding = holders.filter((entry) => hasTag(entry, "smart_degen") && !entry.end_holding_at).length;
  const kolTraders = traders.filter((entry) => hasTag(entry, "kol"));
  const smartTraders = traders.filter((entry) => hasTag(entry, "smart_degen"));
  const smartAccumulating = smartTraders.filter((entry) => num(entry.buy_volume_cur) > num(entry.sell_volume_cur)).length;
  const smartExiting = smartTraders.filter((entry) => num(entry.sell_volume_cur) > num(entry.buy_volume_cur)).length;
  const mostlyExited = combined.filter((entry) =>
    (hasTag(entry, "kol") || hasTag(entry, "smart_degen")) &&
    num(entry.sell_amount_percentage) >= 0.8
  ).length;
  const preferredKolHolders = kolHolders.filter((entry) =>
    isPreferredKol(entry) && entryAmountPct(entry) >= g.preferredKolMinHoldPct
  );
  const dumpKolThreshold = g.dumpKolMinHoldPct ?? 0.5;
  const dumpKolHoldersAll = [...kolHolders, ...kolTraders.filter((e) => !e.end_holding_at)].filter(isDumpKol);
  const dumpKolSignificant = dumpKolHoldersAll.filter((e) => entryAmountPct(e) >= dumpKolThreshold);
  const dumpKolMinor = dumpKolHoldersAll.filter((e) => entryAmountPct(e) < dumpKolThreshold);
  const bundlerTopHolders = holders.filter((entry) => hasTag(entry, "bundler"));
  const sniperTopHolders = holders.filter((entry) => hasTag(entry, "sniper"));
  const sniperHoldRate = holders.length > 0 ? sniperTopHolders.length / holders.length : 0;
  if (sniperHoldRate > g.maxSniperHoldRate) reasons.push(`sniper top-holder rate ${(sniperHoldRate * 100).toFixed(1)}%`);
  return {
    passed: reasons.length === 0,
    reasons,
    kolHolding,
    kolHolderNames: kolHolders.map((entry) => entryName(entry)).filter(Boolean).slice(0, 12),
    kolProfitNames: kolTraders
      .sort((a, b) => num(b.profit) - num(a.profit))
      .map((entry) => entryName(entry))
      .filter(Boolean)
      .slice(0, 12),
    preferredKolHolding: preferredKolHolders.length,
    preferredKolHolders: preferredKolHolders.map((entry) => ({
      name: entryName(entry),
      amountPct: Number(entryAmountPct(entry).toFixed(2)),
    })),
    dumpKolSignificantCount: dumpKolSignificant.length,
    dumpKolMinorCount: dumpKolMinor.length,
    dumpKolHolders: dumpKolSignificant.map((entry) => ({
      name: entryName(entry),
      amountPct: Number(entryAmountPct(entry).toFixed(2)),
    })),
    smartHolding,
    smartAccumulating,
    smartExiting,
    mostlyExited,
    bundlerTopHolderCount: bundlerTopHolders.length,
    sniperTopHolderCount: sniperTopHolders.length,
    sniperHoldRate,
  };
}


async function fetchTopMeteoraDlmmPoolsForMint(mint, minTvl = 0, limit = 2, context = {}) {
  const filterBy = minTvl > 0 ? `&filter_by=${encodeURIComponent(`tvl>${minTvl}`)}` : "";
  const url = `${METEORA_DLMM_API}/pools?query=${encodeURIComponent(mint)}&sort_by=${encodeURIComponent("tvl:desc")}${filterBy}`;
  const data = await contextRead(async signal => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Meteora pool search ${res.status}`);
    return res.json();
  }, context);
  const pools = Array.isArray(data?.data) ? data.data : [];
  return pools
    .filter((pool) => {
      // pool_type and dlmm_params are always undefined on this endpoint — DLMM is
      // inferred from the presence of pool_config.bin_step
      const baseMatches = pool?.token_x?.address === mint || pool?.token_x_mint === mint;
      const quoteIsSol =
        pool?.token_y?.address === config.tokens.SOL ||
        pool?.token_y_mint === config.tokens.SOL ||
        pool?.token_y?.symbol === "SOL";
      return baseMatches && quoteIsSol;
    })
    .slice(0, limit);
}

async function fetchPoolDetailDirect(poolAddress, context = {}) {
  // Always use Meteora's public Pool Discovery API — the server-side endpoint
  // (api.agentmeridian.xyz) returns stale/fee=0 data for some pools.
  const discoveryBase = "https://pool-discovery-api.datapi.meteora.ag";
  const url = `${discoveryBase}/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=30m`;
  const data = await contextRead(async signal => {
    const res = await fetch(url, { signal });
    return res.ok ? res.json() : null;
  }, context);
  if (!data) return null;
  const pool = (data?.data || [])[0] ?? null;
  if (pool && pool.pool_address !== poolAddress) return null;
  if (pool) pool.volumeObservedAt = new Date().toISOString();

  // Fallback: if volatility=0 at 30m (no trades in window), escalate to 1h
  if (pool && (pool.volatility == null || Number(pool.volatility) === 0)) {
    try {
      const url1h = `${discoveryBase}/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=1h`;
      const data1h = await contextRead(async signal => {
        const res1h = await fetch(url1h, { signal });
        return res1h.ok ? res1h.json() : null;
      }, context);
      if (data1h) {
        const pool1h = (data1h?.data || [])[0] ?? null;
        if (pool1h?.pool_address === poolAddress && Number(pool1h.volatility) > 0) {
          pool.volatility = pool1h.volatility;
          pool.volatility_timeframe = "1h";
        }
      }
    } catch (error) { if (isGmgnDeferred(error)) throw error; /* keep 30m data as-is */ }
  }

  return pool;
}

function rankTokenAgeHours(token) {
  const created = requiredNum(token.creation_timestamp);
  return created > 0 ? Math.floor((Date.now() / 1000 - created) / 3600) : null;
}

async function pickBestPool(pools, token, context = {}, infoCheck) {
  const details = await Promise.all(
    pools.map((pool) =>
      fetchPoolDetailDirect(pool.address || pool.pool_address, context).catch(error => {
        if (isGmgnDeferred(error)) throw error;
        return null;
      })
    )
  );
  if (pools.length <= 1) return { pool: pools[0] ?? null, detail: details[0] ?? null };
  const s = config.screening;
  const policyActive = poolGuardsEnabled(s) || s.feeActiveTvlPriorityEnabled;
  const age = rankTokenAgeHours(token);
  const scored = pools.map((pool, i) => {
    const d = details[i];
    const metrics = poolEntryMetrics(d, age, pool.pool_config?.base_fee_pct);
    const activeTvl = num(d?.active_tvl ?? pool.active_tvl ?? pool.tvl ?? pool.liquidity);
    const feeActiveTvlRatio = metrics.fee_active_tvl_ratio ?? 0;
    if (!policyActive) return { pool, detail: d, feeActiveTvlRatio, activeTvl };
    const bin = requiredNum(pool.pool_config?.bin_step ?? d?.dlmm_params?.bin_step);
    const tvl = requiredNum(d?.tvl ?? pool.tvl ?? pool.liquidity);
    const volatility = requiredNum(d?.volatility);
    const organic = ceilOrganicScore(d?.token_x?.organic_score);
    const basic = feeWithinBounds(metrics.fee_active_tvl_ratio, s)
      && bin > 0 && bin >= (s.minBinStep ?? 0) && bin <= (s.maxBinStep ?? Infinity)
      && tvl >= Math.max(config.gmgn.minTvl ?? 0, s.minTvl ?? 0) && (s.maxTvl == null || tvl <= s.maxTvl)
      && volatility > 0 && volatility >= (s.minVolatility ?? 0) && (!(s.maxVolatility > 0) || volatility <= s.maxVolatility)
      && (!(s.minOrganic > 0) || organic >= s.minOrganic)
      && (!(s.minPoolVolume > 0) || metrics.volume_window >= s.minPoolVolume);
    const block = basic ? poolEntryBlock(metrics, s) : null;
    if (block) log("gmgn", `[${block.block_code}] ${pool.address || pool.pool_address}: ${block.reason}`);
    return { pool, detail: d, feeActiveTvlRatio, activeTvl, eligible:basic && !block, blocked:!!block, metrics, organic };
  });
  // Don't discard a viable pool for this mint in favour of an ineligible priority pool.
  scored.sort((a, b) => (policyActive && Number(a.blocked) - Number(b.blocked))
    || (policyActive && Number(b.eligible) - Number(a.eligible))
    || feePriority(b.feeActiveTvlRatio, s) - feePriority(a.feeActiveTvlRatio, s)
    || b.feeActiveTvlRatio - a.feeActiveTvlRatio || b.activeTvl - a.activeTvl);
  // Resolve only contenders, in rank order. If all contenders are vetoed or
  // deferred, never hand one back to screening for a second try this cycle.
  let lastBlock;
  for (const {pool,detail,eligible,metrics,organic} of scored) {
    if (!eligible || detail?.token_x?.address !== token.address) continue;
    checkContext(context);
    const address = pool.address || pool.pool_address;
    const decision = await checkGuards({...metrics,pool:address,mint:token.address,
      organic_score:organic,gmgn_token_info_bundler_pct:infoCheck?.bundlerPct},s,
      {stage:'pool_selection',signal:context.signal,log,gmgnRequest:gmgnFetch,expectedEpoch:context.expectedEpoch,transport:context.transport});
    checkContext(context);
    if (!decision?.block) return {pool,detail};
    lastBlock = decision.block;
    log('gmgn', `[${lastBlock.block_code}] ${address}: ${lastBlock.reason}`);
  }
  if (lastBlock) return {pool:null,detail:null,reason:lastBlock.reason};
  return { pool: scored[0].pool, detail: scored[0].detail };
}

// Derive organic score with multi-source fallback + track source for debugging.
// Returns { score: number|null, source: "meteora"|"gmgn_info"|"derived"|"missing" }.
// Fix for bug where GMGN path recorded organic_score=0/null for pools that
// actually have organic_score 56-73 on Meteora (e.g. UAP 63, Bear 73, PROG 66).
function deriveOrganicScore({ token, poolDetail, info, holdersAnalysis }) {
  // Priority 1: Meteora Pool Discovery organic_score (most reliable when available)
  const meteoraScore = poolDetail?.token_x?.organic_score;
  if (ceilOrganicScore(meteoraScore) != null) {
    return { score: ceilOrganicScore(meteoraScore), raw: Number(meteoraScore), source: "meteora" };
  }

  // Priority 2: GMGN token info organic_score (if GMGN exposes it)
  const gmgnScore = info?.organic_score ?? info?.stat?.organic_score;
  if (ceilOrganicScore(gmgnScore) != null) {
    return { score: ceilOrganicScore(gmgnScore), raw: Number(gmgnScore), source: "gmgn_info" };
  }

  // Priority 3: Derive conservative score from GMGN holder signals.
  // Smart money + KOL presence is strong positive signal for organic activity.
  const smartCount = num(holdersAnalysis?.smartHolding) + num(holdersAnalysis?.smartAccumulating);
  const kolCount = num(holdersAnalysis?.kolHolding);
  const preferredKolCount = num(holdersAnalysis?.preferredKolHolding);
  if (preferredKolCount > 0) return { score: 70, source: "derived" };
  if (smartCount >= 2 && kolCount >= 1) return { score: 65, source: "derived" };
  if (smartCount >= 1 || kolCount >= 1) return { score: 55, source: "derived" };

  // No reliable signal — mark missing, caller decides how to handle.
  const tokenLabel = token?.symbol || token?.address?.slice(0, 8) || "unknown";
  log("gmgn", `[ORGANIC_MISSING] ${tokenLabel}: no organic score from any source (meteora=null, info=null, derived=insufficient signals)`);
  return { score: null, source: "missing" };
}

function condenseGmgnCandidate({ token, pool, poolDetail, security, info, infoAnalysis, holdersAnalysis, indicatorSignal, indicatorStatus }) {
  const poolAddress = pool.address || pool.pool_address;
  // Stage 5 Pool Discovery provides active_tvl and fee_active_tvl_ratio
  // Stage 3 Meteora search provides tvl and bin_step/base_fee_pct via pool_config
  const tvl = num(poolDetail?.tvl ?? pool.tvl ?? pool.liquidity);
  const metrics = poolEntryMetrics(poolDetail, rankTokenAgeHours(token), pool.pool_config?.base_fee_pct);
  // Preserve exact boundaries for active policies. Never use token volume or total TVL in R/B.
  if (!poolGuardsEnabled(config.screening) && !config.screening.feeActiveTvlPriorityEnabled) {
    metrics.active_tvl = round(num(poolDetail?.active_tvl ?? pool.active_tvl ?? tvl));
    metrics.volume_window = round(metrics.volume_window);
    metrics.fee_active_tvl_ratio = metrics.fee_active_tvl_ratio == null ? null : Number(metrics.fee_active_tvl_ratio.toFixed(4));
  }
  const kolCount = (holdersAnalysis.kolHolding ?? num(token.renowned_count) ?? num(info?.wallet_tags_stat?.renowned_wallets)) ?? 0;
  const smartCount = ((holdersAnalysis.smartHolding ?? 0) + (holdersAnalysis.smartAccumulating ?? 0)) || num(token.smart_degen_count) || num(info?.wallet_tags_stat?.smart_wallets) || 0;
  const organicResult = deriveOrganicScore({ token, poolDetail, info, holdersAnalysis });
  const sniperEvaluation = evaluateSniperCount(token.sniper_count, config.gmgn.maxSniperCount, config.gmgn.sniperCountMode);
  const tokenSymbol = token?.symbol || token?.address?.slice(0, 8) || "unknown";
  log("gmgn", `[ORGANIC] ${tokenSymbol}: score=${organicResult.score} source=${organicResult.source} raw=${organicResult.raw ?? organicResult.score} rounding=ceil`);
  const gmgnScore =
    num(token.volume) / 100 +
    num(token.smart_degen_count) * 50 +
    kolCount * 35 +
    num(holdersAnalysis?.preferredKolHolding) * 75 -
    num(holdersAnalysis?.dumpKolSignificantCount) * 100 -
    num(holdersAnalysis?.dumpKolMinorCount) * 20 +
    num(metrics.fee_active_tvl_ratio) * 1000 +
    Math.max(0, 100 - num(security?.rug_ratio) * 100) * 5;

  return {
    pool: poolAddress,
    name: pool.name || `${token.symbol || info.symbol || "?"}-SOL`,
    base: {
      symbol: token.symbol || info.symbol || pool.token_x?.symbol,
      mint: token.address || info.address || pool.token_x?.address,
      organic: organicResult.score,
      warnings: 0,
    },
    quote: {
      symbol: pool.token_y?.symbol || "SOL",
      mint: pool.token_y?.address || config.tokens.SOL,
    },
    pool_type: "dlmm",
    // Stage 3 Meteora search: pool_config.bin_step / base_fee_pct
    bin_step: pool.pool_config?.bin_step ?? poolDetail?.dlmm_params?.bin_step ?? null,
    // Stage 5 Pool Discovery: active_tvl, fee_active_tvl_ratio, volatility, volume, positions
    tvl: round(tvl),
    ...metrics,
    volatility: poolDetail?.volatility != null ? Number(Number(poolDetail.volatility).toFixed(2)) : null,
    unique_lps: scoreMetric(poolDetail?.unique_lps),
    positions_created: scoreMetric(poolDetail?.positions_created),
    active_positions: scoreMetric(poolDetail?.active_positions),
    active_pct: poolDetail?.active_positions_pct != null ? Number(Number(poolDetail.active_positions_pct).toFixed(1)) : null,
    organic_score: organicResult.score,
    organic_source: organicResult.source,
    // Stage 1 GMGN rank: token-level metrics
    holders: num(token.holder_count || info.holder_count),
    mcap: round(num(token.market_cap || (num(info.price?.price ?? info.price) * num(info.circulating_supply)))),
    mint_created_at_ms: info.address === token.address && Number.isSafeInteger(info.creation_timestamp)
      ? info.creation_timestamp * 1000 : null,
    dev: info.dev?.creator_address || null,
    price: num(info.price?.price ?? info.price ?? token.price),
    price_change_pct: num(token.price_change_percent5m ?? token.price_change_percent),
    volume: num(token.volume ?? 0),
    swap_count: token.swaps ?? null,
    gmgn: true,
    gmgn_score: Number(gmgnScore.toFixed(2)),
    gmgn_total_fee_sol: num(infoAnalysis?.totalFeeSol ?? info.total_fee),
    gmgn_trade_fee_sol: num(infoAnalysis?.tradeFeeSol ?? info.trade_fee),
    gmgn_smart_wallets: smartCount,
    gmgn_kol_wallets: kolCount,
    gmgn_kol_names: holdersAnalysis?.kolHolderNames || [],
    gmgn_kol_profit_names: holdersAnalysis?.kolProfitNames || [],
    gmgn_preferred_kol_matches: num(holdersAnalysis?.preferredKolHolding),
    gmgn_preferred_kol_holders: holdersAnalysis?.preferredKolHolders || [],
    gmgn_dump_kol_significant: num(holdersAnalysis?.dumpKolSignificantCount),
    gmgn_dump_kol_minor: num(holdersAnalysis?.dumpKolMinorCount),
    gmgn_dump_kol_holders: holdersAnalysis?.dumpKolHolders || [],
    gmgn_top10_holder_pct: ratioPct(security?.top_10_holder_rate ?? token.top_10_holder_rate),
    gmgn_bundler_pct: ratioPct(security?.bundler_trader_amount_rate ?? token.bundler_rate),
    gmgn_insider_pct: ratioPct(security?.rat_trader_amount_rate ?? token.rat_trader_amount_rate),
    gmgn_bot_degen_pct: ratioPct(info?.stat?.bot_degen_rate ?? token.bot_degen_rate),
    gmgn_token_info_top10_pct: infoAnalysis?.top10HolderPct ?? null,
    gmgn_dev_team_hold_pct: infoAnalysis?.devTeamHoldPct ?? null,
    gmgn_fresh_wallet_pct: infoAnalysis?.freshWalletPct ?? null,
    gmgn_bot_degen_count: infoAnalysis?.botDegenCount ?? null,
    gmgn_token_info_bundler_pct: infoAnalysis?.bundlerPct ?? null,
    gmgn_token_info_insider_pct: infoAnalysis?.insiderPct ?? null,
    gmgn_sniper_wallets: infoAnalysis?.sniperWallets ?? null,
    gmgn_bundler_wallets: infoAnalysis?.bundlerWallets ?? null,
    gmgn_whale_wallets: infoAnalysis?.whaleWallets ?? null,
    gmgn_fresh_wallets: infoAnalysis?.freshWallets ?? null,
    gmgn_sniper_count: security?.sniper_count != null || token.sniper_count != null
      ? num(security?.sniper_count ?? token.sniper_count)
      : null,
    gmgn_sniper_count_mode: sniperEvaluation.mode,
    gmgn_sniper_count_threshold: sniperEvaluation.threshold,
    gmgn_sniper_count_would_reject: sniperEvaluation.would_reject,
    gmgn_kol_holding: holdersAnalysis.kolHolding,
    gmgn_smart_holding: holdersAnalysis.smartHolding,
    gmgn_smart_accumulating: holdersAnalysis.smartAccumulating,
    gmgn_smart_exiting: holdersAnalysis.smartExiting,
    gmgn_mostly_exited: holdersAnalysis.mostlyExited,
    price_vs_ath_pct: infoAnalysis?.priceVsAthPct ?? null,
    ath: info.ath_price || null,
    launchpad: token.launchpad_platform || info.launchpad_platform || info.launchpad || null,
    indicators: indicatorSignal ?? null,
    indicator_status: indicatorStatus ?? null,
  };
}

// SOL deployed in bins BELOW current price.
// Token dumps down through bins (fees collected) then bounces back up (more fees).
// Need: (1) token not already at bottom — needs room to dump into range,
//        (2) overall bullish trend — guarantees the bounce back.
async function checkBounceSetup(mint, context = {}, entry) {
  const interval = String(config.gmgn.indicatorInterval || "15_MINUTE").trim().toUpperCase();
  let payload, source='meridian', reason=null;
  try { payload=await contextRead(signal => fetchChartIndicatorsForMint(mint, { ...context, interval, signal, closedEntry: true }), context); }
  catch(error) {
    if(isGmgnDeferred(error)||error?.code==='INDICATOR_CONFIG_INVALID'||interval!=='15_MINUTE'||!entry) throw error;
    reason=indicatorFailureReason(error);
    const end=closed15mEnd(), length=config.indicators.rsiLength??2;
    try {
      entry.selectedPool=await pickBestPool(entry.topPools,entry.token,context,entry.infoCheck);
      if (entry.selectedPool.reason) return {passed:false,reasons:[entry.selectedPool.reason]};
      const pool=entry.selectedPool.pool;
      const addr=pool?.address||pool?.pool_address;
      if(!addr) throw Error('missing pool');
      const body=await contextRead(async signal=>{
        const res=await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(addr)}/ohlcv/minute?aggregate=15&currency=token&token=base&limit=298`,{signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
        if(!res.ok) throw Error(`Gecko HTTP ${res.status}`);
        return res.json();
      },context);
      if(body.meta?.base?.address!==mint || body.meta?.quote?.address!=='So11111111111111111111111111111111111111112') throw Error('Gecko pair mismatch');
      source='gecko';payload=fromClosedCandles(body.data.attributes.ohlcv_list,end,length,config.indicators);
    } catch(e) {
      if(isGmgnDeferred(e)) throw e;
      reason+=`; Gecko: ${safeFilteredReason(e.message)}`;
      source='gmgn';
      try {
        const raw=await gmgnFetch('/v1/market/token_kline',{...context,params:{chain:'sol',address:mint,resolution:'15m',from:(end-298*900)*1000,to:end*1000}});
        const rows=unwrapList(raw,['list'],true).map(x=>[Number(x.time)>1e12?Number(x.time)/1000:Number(x.time),x.open,x.high,x.low,x.close]);
        payload=fromClosedCandles(rows,end,length,config.indicators);
      } catch(last) {
        log('gmgn',JSON.stringify({mint,source,reason,lastCandle:null,count:null,decision:'defer',error:safeFilteredReason(last.message)}));throw last;
      }
    }
  }
  const latest = payload?.latest || {};
  if (interval === '15_MINUTE' && config.indicators?.adaptiveBollingerEnabled === true &&
      latest.candle?.time !== closed15mEnd() - 900) {
    throw Object.assign(new Error('Indicator window changed'), {code: 'INDICATOR_RESPONSE_INVALID'});
  }
  const st = latest?.supertrend || {};
  const stValue = Number(st.value) || 0;
  const stDirection = String(st.direction || "").toLowerCase();
  const stBreakUp = !!latest?.states?.supertrendBreakUp;
  const close = Number(latest?.candle?.close) || 0;
  const rsiValue = Number(latest?.rsi?.value);
  const bb = latest?.bollinger || {};
  const upperBand = Number(bb.upper) || 0;
  const lowerBand = Number(bb.lower) || 0;
  const oversold = Number(config.indicators?.rsiOversold ?? 35);

  const isBullish = stDirection === "bullish" || stBreakUp;
  const alreadyAtBottom =
    Number.isFinite(rsiValue) && rsiValue < oversold &&
    close > 0 && lowerBand > 0 && close < lowerBand;
  const priceAboveSupertrend = close > 0 && stValue > 0 && close >= stValue;

  let bbPosition = "inside";
  if (close > 0 && upperBand > 0 && close > upperBand) bbPosition = "above";
  else if (close > 0 && lowerBand > 0 && close < lowerBand) bbPosition = "below";

  let rsiLabel = null;
  if (Number.isFinite(rsiValue)) {
    if (rsiValue < 35) rsiLabel = "oversold";
    else if (rsiValue > 65) rsiLabel = "overbought";
    else rsiLabel = "neutral";
  }

  const rules = config.gmgn.indicatorRules || {};
  const reasons = [];

  if (rules.requireBullishSupertrend !== false && !isBullish)
    reasons.push(`no bounce support: ${stDirection} supertrend (required bullish)`);

  if (rules.rejectAlreadyAtBottom !== false && alreadyAtBottom)
    reasons.push(`already at bottom: RSI ${fmtNum(rsiValue)} < oversold ${oversold}, close ${close} < lower BB ${lowerBand} — dump done`);

  if (rules.requireAboveSupertrend && !priceAboveSupertrend)
    reasons.push(`close ${close} < required supertrend ${stValue}`);

  if (rules.minRsi != null && Number.isFinite(rsiValue) && rsiValue < rules.minRsi)
    reasons.push(`RSI ${fmtNum(rsiValue)} < min ${rules.minRsi}`);

  if (rules.maxRsi != null && Number.isFinite(rsiValue) && rsiValue > rules.maxRsi)
    reasons.push(`RSI ${fmtNum(rsiValue)} > max ${rules.maxRsi}`);

  if (rules.requireBbPosition != null && bbPosition !== rules.requireBbPosition)
    reasons.push(`BB position ${bbPosition} != required ${rules.requireBbPosition}`);

  log('gmgn',JSON.stringify({mint,source,reason,lastCandle:latest.candle?.time,count:payload.candles?.length,bollingerPeriod:bb.period,decision:reasons.length?'reject':'pass'}));
  return {
    passed: reasons.length === 0,
    reasons,
    signal: {
      interval,
      rsi: Number.isFinite(rsiValue) ? Number(rsiValue.toFixed(1)) : null,
      rsiLabel,
      bbPosition,
      supertrendDirection: stDirection || null,
      supertrendBreakUp: stBreakUp,
      aboveSupertrend: close > 0 && stValue > 0 ? close >= stValue : null,
    },
  };
}

export async function discoverGmgnPools({ onCoverage, ...options } = {}) {
  const coverage = { total: null, stage_counts: {}, stage: 1, cohort: [], pending: [] };
  const publish = (status = "incomplete") => {
    const ids = tokens => Object.freeze(tokens.slice(0, 200).map(token => token.address)
      .filter(mint => typeof mint === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(mint)));
    // Detached allowlisted metadata only; observers cannot change discovery or risk evidence.
    const snapshot = Object.freeze({
      incomplete: status !== "complete", status,
      total: coverage.total, stage_counts: Object.freeze({ ...coverage.stage_counts, ...coverage.partial }), stage: coverage.stage,
      cohort_count: coverage.cohort.length, cohort_mints: ids(coverage.cohort),
      pending_count: coverage.pending.length, pending_mints: ids(coverage.pending),
      continuation: status === "complete" ? null : "supersede_and_revalidate",
    });
    if (typeof onCoverage === "function") {
      try { Promise.resolve(onCoverage(snapshot)).catch(() => {}); } catch { /* telemetry cannot abort the scan */ }
    }
    return snapshot;
  };
  publish();
  try {
    const result = await discoverGmgnPoolsImpl(options, coverage, publish);
    result.coverage = publish("complete");
    return result;
  } catch (error) {
    error.gmgnCoverage = publish(isGmgnDeferred(error) ? "deferred" : "incomplete");
    throw error;
  }
}

async function discoverGmgnPoolsImpl({ limit = 10, configOverride = null, ...context } = {}, coverage, publish) {
  const g = configOverride || config.gmgn;
  const filtered = [];
  const stageCounts = coverage.stage_counts;
  checkContext(context);
  const { cooldown_epoch: epoch } = await assertGmgnAvailable(context);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw transportError("gmgn_admission_state");
  context.expectedEpoch = epoch;
  const cacheScope = (context.transport || gmgnTransport).cacheScope();

  // ── Stage 1: rank filter ──────────────────────────────────────────────────
  const rankParams = {
    chain: "sol",
    interval: normalizeInterval(g.interval),
    order_by: g.orderBy || "volume",
    direction: g.direction || "desc",
    limit: Math.min(100, Math.max(1, Number(g.limit || 100))),
    filters: g.filters || [],
    platforms: g.platforms || [],
  };
  const ranked = await fetchBoundedGmgnRank(rankParams, context);
  coverage.total = ranked.length;
  const s1 = ranked.filter((token) => {
    const check = passBasicRankFilter(token);
    if (!check.pass) {
      addFiltered(filtered, 1, token.symbol || token.address, check.reasons.join(", "), token.address);
      return false;
    }
    return true;
  }).sort((a, b) => num(b.volume) - num(a.volume))
    .slice(0, Math.max(limit, Number(g.enrichLimit || 20)));
  stageCounts.s1 = s1.length;
  coverage.cohort = s1;
  coverage.stage = 2;
  coverage.pending = [...s1];
  publish();
  log("gmgn", `Stage1 rank: ${ranked.length} → ${s1.length} pass`);

  // ── Stage 2: token info filter (with 5m cache) ───────────────────────────
  const s2 = [];
  for (const token of s1) {
    coverage.pending = s1.slice(s1.indexOf(token));
    coverage.partial = { s2: s2.length };
    publish();
    const mint = token.address;
    try {
      checkContext(context);
      // Check cache first — skip API call + rate-limit delay if cached
      const cached = _tokenInfoCache.get(mint);
      if (cached && cached.scope === cacheScope && cached.epoch === epoch && Date.now() - cached.at < TOKEN_INFO_CACHE_MS &&
          (context.minRequestedAt == null || cached.requestedAt >= context.minRequestedAt)) {
        const { info } = cached;
        const infoCheck = analyzeTokenInfo(info, mint);
        if (!infoCheck.passed) {
          addFiltered(filtered, 2, token.symbol || mint, infoCheck.reasons.join(", "), mint);
          continue;
        }
        s2.push({ token, info, infoCheck, infoAt:cached.receivedAt });
        continue;
      }

      // Cache miss — fetch from GMGN API
      const infoPayload = await gmgnFetch("/v1/token/info", { ...context, params: { chain: "sol", address: mint } });
      const info = (infoPayload && typeof infoPayload === "object" && infoPayload.data?.data) || infoPayload?.data || infoPayload;
      if (!info || typeof info !== "object" || Array.isArray(info)) {
        addFiltered(filtered, 2, token.symbol || mint, "Stage2: invalid token info response", mint);
        continue;
      }
      const infoCheck = analyzeTokenInfo(info, mint);
      // Cache the result (both pass and fail — avoids re-fetching failed tokens too)
      if (_tokenInfoCache.size >= 200) {
        // Evict oldest entry to prevent unbounded growth
        const oldestKey = _tokenInfoCache.keys().next().value;
        if (oldestKey) _tokenInfoCache.delete(oldestKey);
      }
      const infoAt = getGmgnObservation(infoPayload)?.receivedAt;
      _tokenInfoCache.set(mint, { at: Date.now(), scope: cacheScope, epoch, requestedAt: Date.parse(getGmgnObservation(infoPayload)?.requestedAt), receivedAt:infoAt, info, infoCheck });
      if (!infoCheck.passed) {
        addFiltered(filtered, 2, token.symbol || mint, infoCheck.reasons.join(", "), mint);
        continue;
      }
      s2.push({ token, info, infoCheck, infoAt });
    } catch (error) {
      if (isGmgnDeferred(error)) throw error;
      const name = safeFilteredName(token.symbol || mint, mint);
      const reason = safeFilteredReason(error?.message);
      log("gmgn", `Stage2 skip ${name}: ${reason}`);
      // Evict cache on error so next cycle can retry
      _tokenInfoCache.delete(mint);
      addFiltered(filtered, 2, name, reason, mint);
    }
  }
  stageCounts.s2 = s2.length;
  coverage.partial = null;
  log("gmgn", `Stage2 info: ${s1.length} → ${s2.length} pass`);

  // ── Stage 3: holders/traders risk gate + Meteora pool ──
  const s3 = [];
  coverage.stage = 3;
  coverage.pending = s2.map(entry => entry.token);
  publish();
  const minTvl = num(g.minTvl ?? config.screening.minTvl ?? 0);
  for (const { token, info, infoCheck, infoAt } of s2) {
    coverage.pending = s2.slice(s2.findIndex(entry => entry.token === token)).map(entry => entry.token);
    coverage.partial = { s3: s3.length };
    publish();
    const mint = token.address;
    try {
      checkContext(context);
      const holdersPayload = await gmgnFetch("/v1/market/token_top_holders", {
        ...context,
        params: { chain: "sol", address: mint, limit: g.holdersLimit || 100, order_by: "amount_percentage", direction: "desc" },
      });
      const tradersPayload = await gmgnFetch("/v1/market/token_top_traders", {
        ...context,
        params: { chain: "sol", address: mint, limit: g.holdersLimit || 100, order_by: "profit", direction: "desc" },
      });
      const holders = unwrapList(holdersPayload, ["list", "holders", "data"], true);
      const traders = unwrapList(tradersPayload, ["list", "traders", "data"], true);
      const holdersCheck = analyzeHoldersAndTraders(holders, traders);
      if (!holdersCheck.passed) {
        addFiltered(filtered, 3, token.symbol || mint, holdersCheck.reasons.join(", "), mint);
        continue;
      }

      const topPools = await fetchTopMeteoraDlmmPoolsForMint(mint, minTvl, 2, context);
      if (topPools.length === 0) {
        addFiltered(filtered, 3, token.symbol || mint, `no SOL DLMM pool with TVL >= min ${fmtUsd(minTvl)}`, mint);
        continue;
      }
      s3.push({ token, info, infoCheck, infoAt, holdersCheck, topPools });
    } catch (error) {
      if (isGmgnDeferred(error)) throw error;
      const name = safeFilteredName(token.symbol || mint, mint);
      const reason = safeFilteredReason(error?.message);
      log("gmgn", `Stage3 skip ${name}: ${reason}`);
      addFiltered(filtered, 3, name, reason, mint);
    }
  }
  stageCounts.s3 = s3.length;
  coverage.partial = null;
  log("gmgn", `Stage3 pool: ${s2.length} → ${s3.length} pass`);

  // ── Stage 4: Meridian chart indicators ────────────────────────────────────
  const s4 = [];
  coverage.stage = 4;
  coverage.pending = s3.map(entry => entry.token);
  publish();
  if (g.indicatorFilter !== false) {
    for (const entry of s3) {
      coverage.pending = s3.slice(s3.indexOf(entry)).map(entry => entry.token);
      coverage.partial = { s4: s4.length };
      publish();
      const mint = entry.token.address;
      let indicatorCheck;
      try {
        indicatorCheck = await checkBounceSetup(mint, context, entry);
      } catch (error) {
        if (isGmgnDeferred(error)) throw error;
        const reason = indicatorFailureReason(error);
        log("gmgn", `Stage4 ${safeFilteredName(entry.token.symbol || mint, mint)}: ${reason} — candidate deferred (fail closed)`);
        indicatorCheck = { passed: false, reasons: [`${reason}; retry next screening`], status: "unavailable_fail_closed" };
      }
      if (!indicatorCheck.passed) {
        if (indicatorCheck.status !== "unavailable_fail_closed") log("gmgn", `Stage4 rejected ${safeFilteredName(entry.token.symbol || mint, mint)}: ${indicatorCheck.reasons.join(", ")}`);
        addFiltered(filtered, 4, entry.token.symbol || mint, indicatorCheck.reasons.join(", "), mint);
        continue;
      }
      s4.push({ ...entry, indicatorSignal: indicatorCheck.signal, indicatorStatus: indicatorCheck.status || "passed" });
    }
  } else {
    s4.push(...s3.map((entry) => ({ ...entry, indicatorStatus: "disabled" })));
  }
  stageCounts.s4 = s4.length;
  coverage.partial = null;
  log("gmgn", `Stage4 indicators: ${s3.length} → ${s4.length} pass`);

  // ── Stage 5: pick best pool ───────────────────────────────────────────────
  const pools = [];
  coverage.stage = 5;
  coverage.pending = s4.map(entry => entry.token);
  publish();
  for (const { token, info, infoCheck, infoAt, holdersCheck, topPools, selectedPool, indicatorSignal, indicatorStatus } of s4) {
    if (pools.length >= limit) break;
    coverage.pending = s4.slice(s4.findIndex(entry => entry.token === token)).map(entry => entry.token);
    coverage.partial = { s5: pools.length };
    publish();
    const mint = token.address;
    try {
      const { pool, detail: poolDetail, reason } = selectedPool ?? await pickBestPool(topPools, token, context, infoCheck);
      if (!pool) {
        addFiltered(filtered, 5, token.symbol || mint, reason || "pool selection failed", mint);
        continue;
      }
      const security = {};
      const candidate = condenseGmgnCandidate({ token, pool, poolDetail, security, info, infoAnalysis: infoCheck, holdersAnalysis: holdersCheck, indicatorSignal, indicatorStatus });
      const price = gmgnPriceEvidence(info,mint)?.price;
      const supply = requiredNum(info.circulating_supply);
      candidate.mint_market_cap_usd = price>0 && supply>0 ? price*supply : null;
      candidate.mint_market_cap_at = infoAt ?? null;
      if (config.screening.volumeRatioShadowEnabled || config.screening.volumeRatioLiveEnabled) {
        // Never relabel rank volume from another interval. Token info already carries an explicit 5m field.
        const rank5m = rankParams.interval === '5m';
        candidate.token_volume_5m_usd = rank5m ? requiredNum(token.volume)
          : info?.address === mint ? requiredNum(info?.price?.volume_5m) : null;
        candidate.token_volume_5m_source = rank5m ? 'gmgn_rank' : 'gmgn_info';
        candidate.token_volume_rank_at = rank5m ? getGmgnObservation(ranked)?.receivedAt ?? null : infoAt;
        candidate.pool_volume_observed_at = poolDetail?.token_x?.address === mint ? poolDetail.volumeObservedAt : null;
      }
      if (!candidate.pool || !candidate.base?.mint) {
        addFiltered(filtered, 5, token.symbol || mint, "incomplete pool mapping", mint);
        continue;
      }
      pools.push(candidate);
    } catch (error) {
      if (isGmgnDeferred(error)) throw error;
      const name = safeFilteredName(token.symbol || mint, mint);
      const reason = safeFilteredReason(error?.message);
      log("gmgn", `Stage5 skip ${name}: ${reason}`);
      addFiltered(filtered, 5, name, reason, mint);
    }
  }
  stageCounts.s5 = pools.length;
  coverage.partial = null;
  coverage.pending = [];
  publish();
  log("gmgn", `Stage5 final: ${s4.length} → ${pools.length} candidates`);

  checkContext(context);
  const current = await assertGmgnAvailable(context);
  if (current.cooldown_epoch !== epoch) throw transportError("deferred_superseded");
  const result = {
    total: ranked.length,
    requested_at: getGmgnObservation(ranked)?.requestedAt ?? null,
    received_at: new Date((context.transport?.now || Date.now)()).toISOString(),
    stage_counts: stageCounts,
    pools,
    filtered_examples: filtered,
  };
  Object.defineProperty(result, "cooldown_epoch", { value: epoch, enumerable: true });
  return result;
}

export function formatGmgnCandidateForPrompt(p) {
  const sym = p.name || p.base?.symbol || "?";
  const launchpad = p.launchpad || "unknown";
  const age = p.token_age_hours != null ? `age=${p.token_age_hours}h` : "";
  const mcap = p.mcap != null ? `mcap=$${(p.mcap / 1000).toFixed(0)}k` : "";
  const binStep = p.bin_step != null ? `bin_step=${p.bin_step}` : "";

  const tvl = p.tvl != null ? `tvl=$${(p.tvl / 1000).toFixed(1)}k` : p.active_tvl != null ? `tvl=$${(p.active_tvl / 1000).toFixed(1)}k` : "";
  const feeTvl = p.fee_active_tvl_ratio != null ? `fee/tvl=${p.fee_active_tvl_ratio}%` : "";
  const vol = p.volume_window != null ? `vol=$${(p.volume_window / 1000).toFixed(1)}k` : "";
  const volatility = Number.isFinite(Number(p.volatility)) && Number(p.volatility) > 0 ? `volatility=${p.volatility}` : "volatility=unknown";
  const ath = p.price_vs_ath_pct != null ? `price_vs_ath=${p.price_vs_ath_pct.toFixed(0)}%` : "";
  const organic = p.organic_score != null ? `organic=${p.organic_score}${p.organic_source ? ` (${p.organic_source})` : ""}` : "organic=unknown";

  const top10 = p.gmgn_token_info_top10_pct != null ? `top10=${p.gmgn_token_info_top10_pct}%` : (p.gmgn_top10_holder_pct != null ? `top10=${p.gmgn_top10_holder_pct}%` : "");
  const dev = p.gmgn_dev_team_hold_pct != null ? `dev=${p.gmgn_dev_team_hold_pct}%` : "";
  const bot = p.gmgn_bot_degen_pct != null ? `bot=${p.gmgn_bot_degen_pct}%` : "";
  const fresh = p.gmgn_fresh_wallet_pct != null ? `fresh=${p.gmgn_fresh_wallet_pct}%` : "";
  const bundler = p.gmgn_token_info_bundler_pct != null ? `bundler=${p.gmgn_token_info_bundler_pct}%` : (p.gmgn_bundler_pct != null ? `bundler=${p.gmgn_bundler_pct}%` : "");

  const holders = p.holders != null ? `holders=${p.holders.toLocaleString()}` : "";
  const fees = p.gmgn_total_fee_sol != null ? `fees=${p.gmgn_total_fee_sol.toFixed(0)}SOL` : "";
  const smart = p.gmgn_smart_wallets != null ? `smart=${p.gmgn_smart_wallets}` : "";
  const kol = p.gmgn_kol_wallets != null ? `kol=${p.gmgn_kol_wallets}` : "";

  let kolLine = "";
  if (p.gmgn_preferred_kol_holders?.length) {
    const pref = p.gmgn_preferred_kol_holders.map((k) => `${k.name} holding ${k.amountPct}%`).join(" | ");
    const prof = p.gmgn_kol_profit_names?.length ? ` | profit leaders: ${p.gmgn_kol_profit_names.slice(0, 3).join(", ")}` : "";
    kolLine = `\n  KOL: ${pref}${prof}`;
  } else if (p.gmgn_kol_names?.length) {
    const names = p.gmgn_kol_names.slice(0, 3).join(", ");
    const prof = p.gmgn_kol_profit_names?.length ? ` | profit leaders: ${p.gmgn_kol_profit_names.slice(0, 3).join(", ")}` : "";
    kolLine = `\n  KOL: ${names}${prof}`;
  }

  let dumpKolLine = "";
  if (p.gmgn_dump_kol_holders?.length) {
    const sig = p.gmgn_dump_kol_holders.map((k) => `${k.name} ${k.amountPct}%`).join(" | ");
    dumpKolLine = `\n  ⚠ DUMP KOL (significant): ${sig}`;
  } else if (p.gmgn_dump_kol_minor > 0) {
    dumpKolLine = `\n  ⚠ DUMP KOL (minor, <${config.gmgn.dumpKolMinHoldPct}%): ${p.gmgn_dump_kol_minor} wallet(s)`;
  }

  let indLine = "";
  if (p.indicators) {
    const ind = p.indicators;
    const interval = ind.interval ? `[${ind.interval}]` : "";
    const st = ind.supertrendDirection ? `supertrend=${ind.supertrendDirection}${ind.supertrendBreakUp ? " (breakup)" : ""}` : "";
    const rsi = ind.rsi != null ? `rsi=${ind.rsi} ${ind.rsiLabel || ""}`.trim() : "";
    const bb = ind.bbPosition ? `bb=${ind.bbPosition}` : "";
    const parts = [st, rsi, bb].filter(Boolean).join(" | ");
    if (parts) indLine = `\n  Indicators ${interval}: ${parts}`;
  }

  const header = [sym, launchpad, age, mcap, binStep].filter(Boolean).join(" | ");
  const pool = [tvl, feeTvl, vol, volatility, ath, organic].filter(Boolean).join(" | ");
  const risk = [top10, dev, bot, fresh, bundler].filter(Boolean).join(" | ");
  const traction = [holders, fees, smart, kol].filter(Boolean).join(" | ");

  return [
    `[${header}]`,
    pool ? `  Pool: ${pool}` : null,
    risk ? `  Risk: ${risk}` : null,
    traction ? `  Traction: ${traction}` : null,
    kolLine || null,
    dumpKolLine || null,
    indLine || null,
  ].filter(Boolean).join("\n");
}

function round(n) {
  return n != null ? Math.round(n) : null;
}
