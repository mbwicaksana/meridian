import fs from "node:fs";
import path from 'node:path';
import { jupiterJourney } from './jupiter-journey.js';
import { postClose } from "./post-close.js";
import { walletFlows } from "./wallet-flows.js";
import { createHeliusUsage, heliusCredentials } from "./helius.js";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { ServerConfig } from "./config.js";
import { datedLog, listSlice, readJson, readResource, readTail } from "./files.js";
import { LifecycleController, type LifecycleAction } from "./lifecycle.js";
import { HistoricalExtrema, historicalExtremaPath } from "./historical-extrema.js";
import { TradeReadModel, WIB_OFFSET_MINUTES, type TradeQuery } from "./read-model.js";
import { redact } from "./security.js";
import type { RuntimeStatus } from "./status.js";
import { readTradePath } from "./trade-path.js";

interface BuildOptions {
  config: ServerConfig;
  readModel?: TradeReadModel;
  lifecycle?: LifecycleController;
}

function productivityRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw Object.assign(new Error("Invalid integer query parameter"), { statusCode: 400 });
  return parsed;
}

function number(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw Object.assign(new Error("Invalid numeric query parameter"), { statusCode: 400 });
  return parsed;
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) throw Object.assign(new Error("Invalid query parameter"), { statusCode: 400 });
  return value as T;
}

function currency(query: unknown) {
  const unit = (query as Record<string,unknown>).currency;
  return unit === undefined ? undefined : enumValue(unit,['SOL','USD'] as const,'USD');
}

export function buildApp(options: BuildOptions): FastifyInstance {
  const app = Fastify({ logger: true, bodyLimit: 16_384 });
  const { config } = options;
  const trades = options.readModel ?? new TradeReadModel(config.meridianRoot, config.databasePath);
  const historicalExtrema = new HistoricalExtrema(historicalExtremaPath(config.meridianRoot));
  const lifecycle = options.lifecycle ?? new LifecycleController(config.lifecycleEnabled, config.meridianRoot, config.pm2Bin);
  const currentRuntime = () => lifecycle.runtime();

  app.addHook("onClose", async () => trades.close());
  app.setErrorHandler((error, _request, reply) => {
    const failure = error instanceof Error ? error : new Error("Unknown server error");
    const status = "statusCode" in failure && typeof failure.statusCode === "number" ? failure.statusCode : 500;
    if (status >= 500) app.log.error(error);
    reply.code(status).send({ error: status >= 500 ? "Internal server error" : failure.message, statusCode: status });
  });

  app.get("/health", async () => ({ ok: true }));
  const journeys = jupiterJourney(config.meridianRoot,path.dirname(config.databasePath));
  let sampler: NodeJS.Timeout;
  let shadowTimer: NodeJS.Timeout;
  app.addHook('onListen', async () => {
    const run = () => journeys.tick().catch(err=>app.log.error(err,'Jupiter recorder'));
    sampler=setInterval(run,5000); sampler.unref(); void run();
    const shadow=()=>journeys.syncShadow().catch(err=>app.log.error(err,'Shadow replay'));
    shadowTimer=setInterval(shadow,15000);shadowTimer.unref();void shadow();
  });
  app.addHook('onClose',async()=>{clearInterval(sampler);clearInterval(shadowTimer); await journeys.stop();});
  app.get('/api/jupiter-journeys',async()=>journeys.list());
  app.get<{Querystring:{search?:string;status?:string;offset?:number}}>('/api/jupiter-journeys/page',async ({query})=>journeys.page(String(query.search??'').slice(0,200),enumValue(query.status,['All','Open','Closed'] as const,'All'),integer(query.offset,0,0,Number.MAX_SAFE_INTEGER)));
  app.get<{Params:{id:string};Querystring:{after?:number}}>('/api/jupiter-journeys/:id',async req=>journeys.detail(integer(req.params.id,0,1,Number.MAX_SAFE_INTEGER),integer(req.query.after,0,0,Number.MAX_SAFE_INTEGER)));
  app.get<{Params:{id:string;at:string}}>('/api/jupiter-journeys/:id/samples/:at',async req=>journeys.snapshot(integer(req.params.id,0,1,Number.MAX_SAFE_INTEGER),integer(req.params.at,0,1,Number.MAX_SAFE_INTEGER)));
  const replays = postClose(config.meridianRoot);
  app.get("/api/post-close", async () => replays.list());
  app.get("/api/post-close-fetch", async () => replays.progress());
  app.post("/api/post-close-fetch", async () => replays.start());
  app.get<{ Params: { position: string } }>("/api/post-close/:position", async request => replays.detail(request.params.position));
  const flows = walletFlows(config.meridianRoot);
  app.get("/api/wallet-calendar", async () => flows.read());
  app.post<{ Body: { signature?: unknown } }>("/api/wallet-calendar/flows", async (request) => flows.add(request.body?.signature));
  const heliusUsage = createHeliusUsage(() => heliusCredentials(config.meridianRoot));
  app.get("/api/helius-usage", async () => heliusUsage());
  app.get("/api/meta", async () => {
    const meridianPackage = readJson(config.meridianRoot, "package.json") as { version?: string };
    const dashboardPackage = readJson(config.meridianRoot, "dashboard/package.json") as { version?: string };
    const {solMode} = readJson(config.meridianRoot,'user-config.json') as {solMode?:boolean};
    return { meridianVersion: meridianPackage.version ?? "unknown", dashboardVersion: dashboardPackage.version ?? "unknown", solMode };
  });
  function mandate() {
    const user = readJson(config.meridianRoot, "user-config.json") as { dryRun?: boolean | string };
    return {
      mode: user.dryRun === true || user.dryRun === "true" ? "DRY RUN" : "LIVE",
      lifecycle_provider: "pm2",
      runtime_owner: "pm2",
    };
  }
  function lifecyclePayload(runtime: RuntimeStatus) {
    const status = lifecycle.status();
    const allowed = status.enabled && status.configured && !status.reason && runtime.running !== null;
    const unavailable = runtime.running === null ? "Runtime status is unavailable; lifecycle controls are disabled." : null;
    const canStart = ["missing", "stopped", "errored"].includes(runtime.state);
    const canStop = runtime.managed && ["online", "launching", "restarting", "stopping"].includes(runtime.state);
    const canRestart = runtime.managed && ["online", "launching", "restarting", "errored"].includes(runtime.state);
    const controls = {
      start: { enabled: allowed && canStart, reason: status.reason ?? unavailable ?? (canStart ? null : "Meridian is already running or recovering.") },
      stop: { enabled: allowed && canStop, reason: status.reason ?? unavailable ?? (canStop ? null : "Meridian is already stopped.") },
      restart: { enabled: allowed && canRestart, reason: status.reason ?? unavailable ?? (canRestart ? null : "Meridian is stopped; use Start instead.") },
    };
    return { ...status, controls };
  }
  function withPnlExtrema(item: Record<string, unknown>, tracked: Record<string, unknown> = {}) {
    const merged = { ...item };
    for (const field of ["initial_value_usd", "peak_pnl_pct", "peak_pnl_usd", "lowest_pnl_pct", "lowest_pnl_usd", "bin_range"]) {
      if ((merged[field] === null || merged[field] === undefined) && tracked[field] !== null && tracked[field] !== undefined) {
        merged[field] = tracked[field];
      }
    }
    const initialValue = Number(merged.initial_value_usd);
    for (const prefix of ["peak", "lowest"]) {
      const pctField = `${prefix}_pnl_pct`;
      const usdField = `${prefix}_pnl_usd`;
      const pctRaw = merged[pctField];
      const pctValue = pctRaw === null || pctRaw === undefined ? Number.NaN : Number(pctRaw);
      const usdValue = merged[usdField];
      if ((usdValue === null || usdValue === undefined || !Number.isFinite(Number(usdValue))) && Number.isFinite(initialValue) && Number.isFinite(pctValue)) {
        merged[usdField] = initialValue * pctValue / 100;
      }
    }
    return merged;
  }
  function sumPositionPnl(items: Record<string, unknown>[], fields: string[]) {
    return items.reduce((total, item) => {
      const value = fields.map((field) => item[field]).find((candidate) => candidate !== null && candidate !== undefined && Number.isFinite(Number(candidate)));
      return value === undefined ? total : total + Number(value);
    }, 0);
  }

  app.get("/api/overview", async () => {
    const state = readJson(config.meridianRoot, "state.json") as { positions?: Record<string, { closed?: boolean }> };
    const positions = Object.values(state.positions ?? {});
    return { trades: trades.overview(), positions: { total: positions.length, open: positions.filter((item) => !item.closed).length }, runtime: await currentRuntime() };
  });
  app.get("/api/status", async () => {
    const runtime = await currentRuntime();
    const running = typeof runtime.running === "boolean" ? runtime.running : null;
    const lifecycleState = lifecyclePayload(runtime);
    return {
      status: running === null ? "unknown" : running ? "running" : runtime.state === "missing" ? "stopped" : runtime.state,
      runtime,
      mandate: mandate(),
      lifecycle: lifecycleState,
      controls: lifecycleState.controls,
      tradeIndex: { count: trades.count() },
    };
  });

  app.get("/api/trades", async (request) => {
    const query = request.query as Record<string, unknown>;
    const input: TradeQuery = {
      currency: currency(query),
      q: typeof (query.q ?? query.search) === "string" ? String(query.q ?? query.search).slice(0, 200) : undefined,
      outcome: typeof query.outcome === "string" ? query.outcome.slice(0, 80) : undefined,
      strategy: typeof query.strategy === "string" ? query.strategy.slice(0, 80) : undefined,
      settlementStatus: typeof query.settlementStatus === "string" ? query.settlementStatus.slice(0, 80) : undefined,
      from: typeof query.from === "string" ? query.from : undefined,
      to: typeof query.to === "string" ? query.to : undefined,
      minPnl: number(query.minPnl), maxPnl: number(query.maxPnl),
      sort: enumValue(query.sort, ["recorded_at", "pnl_pct", "pnl_usd", "pair"] as const, "recorded_at"),
      order: enumValue(query.order, ["asc", "desc"] as const, "desc"),
      limit: integer(query.limit, 50, 1, 200), offset: integer(query.offset, 0, 0, 1_000_000),
    };
    const result = trades.query(input);
    if (input.currency) return result;
    const state = readJson(config.meridianRoot, "state.json") as { positions?: Record<string, Record<string, unknown>> };
    return { ...result, items: result.items.map((item) => {
      const row = item as Record<string, unknown>;
      const position = String(row.position);
      const enriched = withPnlExtrema(row, { ...historicalExtrema.get(position), ...state.positions?.[position] });
      return enriched;
    }) };
  });
  // v2.7.0: the bounded P&L path for one closed trade, read from the agent's
  // own tick stream. A missing snapshot log is a legitimate unavailable state.
  app.get<{ Params: { position: string } }>("/api/trades/:position/path", async (request, reply) => {
    if (!/^[A-Za-z0-9]{20,100}$/.test(request.params.position)) return reply.code(400).send({ error: "Invalid position" });
    const detail = productivityRecord(trades.detail(request.params.position));
    if (!Object.keys(detail).length) return reply.code(404).send({ error: "Trade not found" });
    const record = productivityRecord(detail.record);
    const summary = productivityRecord(detail.summary);
    const deployedAt = productivityRecord(record.deploy).deployed_at ?? summary.deployed_at;
    const closedAt = productivityRecord(record.close).recorded_at ?? summary.recorded_at;
    return redact(await readTradePath(config.meridianRoot, request.params.position, deployedAt, closedAt));
  });

  app.get<{ Params: { position: string } }>("/api/trades/:position", async (request, reply) => {
    if (!/^[A-Za-z0-9]{20,100}$/.test(request.params.position)) return reply.code(400).send({ error: "Invalid position" });
    const detail = trades.detail(request.params.position,currency(request.query));
    if (!detail) return reply.code(404).send({ error: "Trade not found" });
    return detail;
  });

  app.get("/api/configuration", async () => readResource(config.meridianRoot, "configuration"));
  app.get("/api/config", async () => readResource(config.meridianRoot, "configuration"));
  app.get("/api/state", async () => readResource(config.meridianRoot, "state"));
  app.get("/api/positions", async (request) => {
    const query = request.query as Record<string, unknown>;
    const state = readJson(config.meridianRoot, "state.json") as { positions?: Record<string, unknown> };
    let live: { captured_at?: string; positions?: Record<string, unknown>[] } = {};
    try { live = readJson(config.meridianRoot, "live-positions.json") as typeof live; } catch { /* No runtime snapshot yet. */ }
    const liveByPosition = new Map((live.positions ?? []).map((item) => [item.position, item]));
    let items = Object.values(state.positions ?? {}).map((item) => {
      const stored = item as Record<string, unknown>;
      return withPnlExtrema({ peak_pnl_pct: 0, lowest_pnl_pct: 0, ...stored, ...(liveByPosition.get(stored.position) ?? {}), live_captured_at: live.captured_at ?? null });
    });
    if (query.open === "true") items = items.filter((item) => !(item as { closed?: boolean }).closed);
    const limit = integer(query.limit, 50, 1, 200); const offset = integer(query.offset, 0, 0, 1_000_000);
    const summary = {
      total_unrealized_pnl_usd: sumPositionPnl(items, ["pnl_true_usd", "pnl_usd", "net_pnl_usd"]),
      total_peak_unrealized_pnl_usd: sumPositionPnl(items, ["peak_pnl_usd"]),
      total_lowest_unrealized_pnl_usd: sumPositionPnl(items, ["lowest_pnl_usd"]),
    };
    let inventoryGuard: Record<string, unknown> = { available: false };
    try {
      const user = readJson(config.meridianRoot, "user-config.json");
      const modulePath = `${config.meridianRoot}/inventory-guard.js`;
      const { inventoryGuardConfig } = await import(modulePath);
      inventoryGuard = { available: true, source: "configuration", ...inventoryGuardConfig(user) };
    } catch { /* Missing/unreadable policy is unavailable, not inactive. */ }
    return { items: redact(items.slice(offset, offset + limit)), total: items.length, limit, offset, summary, inventoryGuard };
  });
  app.get("/api/signal-weights", async () => readResource(config.meridianRoot, "signal-weights"));
  app.get("/api/automation", async () => {
    const user = readJson(config.meridianRoot, "user-config.json") as Record<string, unknown>;
    const keys = Object.keys(user).filter((key) => /enabled|interval|cron|poll|refresh/i.test(key));
    return { settings: redact(Object.fromEntries(keys.map((key) => [key, user[key]]))), smartWalletRefreshes: listSlice(readJson(config.meridianRoot, "smart-wallet-refresh-history.json"), "runs", 10, 0) };
  });
  for (const route of ['/api/performance','/api/performance/summary']) {
    app.get(route, async request => currency(request.query)==='SOL' ? trades.nativeReport() : trades.performance());
  }
  // v2.6.2: per-day P&L on the operator's local calendar (WIB, fixed UTC+7).
  app.get("/api/performance/calendar", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const month = query.month === undefined
      ? new Date(Date.now() + WIB_OFFSET_MINUTES * 60_000).toISOString().slice(0, 7)
      : query.month;
    if (typeof month !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) {
      return reply.code(400).send({ error: "Invalid month; expected YYYY-MM" });
    }
    return currency(query)==='SOL' ? trades.nativeReport(month) : trades.calendar(month);
  });
  app.get<{ Params: { date: string } }>("/api/performance/calendar/:date", async (request, reply) => {
    if (!/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(request.params.date)) {
      return reply.code(400).send({ error: "Invalid date; expected YYYY-MM-DD" });
    }
    return currency(request.query)==='SOL' ? trades.nativeReport(request.params.date) : trades.calendarDay(request.params.date);
  });
  app.get("/api/screening", async () => {
    const decisions = readJson(config.meridianRoot, "decision-log.json") as { decisions?: unknown[] };
    const candidates = (decisions.decisions ?? []).filter((entry) => {
      const value = entry as Record<string, unknown>;
      return value.actor === "SCREENER" || value.type === "deploy" || value.type === "skip";
    }).slice(0, 100).map((entry) => {
      const value = entry as Record<string, unknown>;
      const reason = typeof value.reason === "string" ? value.reason : "";
      return {
        ...value,
        reason_length: reason.length,
        reason_truncated_at_source: reason.length === 500,
      };
    });
    return { items: redact(candidates), coverage: "Durable decisions only; rejected candidate snapshots are not fully persisted by Meridian." };
  });

  app.get("/api/decisions", async (request) => {
    const query = request.query as Record<string, unknown>; const limit = integer(query.limit, 50, 1, 200); const offset = integer(query.offset, 0, 0, 1_000_000);
    return listSlice(readJson(config.meridianRoot, "decision-log.json"), "decisions", limit, offset);
  });
  app.get("/api/actions", async (request) => {
    const query = request.query as Record<string, unknown>; const limit = integer(query.limit, 100, 1, 500);
    const file = datedLog(config.meridianRoot, "actions", typeof query.date === "string" ? query.date : undefined);
    if (!file) return { items: [], total: 0 };
    const items = readTail(file, limit).flatMap((line) => { try { return [redact(JSON.parse(line))]; } catch { return [{ raw: line }]; } });
    return { items, total: items.length };
  });
  app.get("/api/logs", async (request) => {
    const query = request.query as Record<string, unknown>; const limit = integer(query.limit, 200, 1, 1000);
    const file = datedLog(config.meridianRoot, "agent", typeof query.date === "string" ? query.date : undefined);
    return { lines: file ? readTail(file, limit) : [], source: file ? file.split("/").pop() : null };
  });
  app.get("/api/errors", async (request) => {
    const query = request.query as Record<string, unknown>; const limit = integer(query.limit, 100, 1, 500);
    const file = datedLog(config.meridianRoot, "agent", typeof query.date === "string" ? query.date : undefined);
    const lines = file ? readTail(file, Math.min(limit * 20, 5000)).filter((line) => /\b(error|failed|failure|exception|fatal)\b/i.test(line)).slice(-limit) : [];
    const items = lines.map((line, index) => {
      const match = line.match(/^\[([^\]]+)] \[([^\]]+)] (.*)$/);
      return match
        ? { id: `${match[1]}-${index}`, timestamp: match[1], component: match[2], severity: /fatal|error/i.test(match[2]) ? "error" : "warning", message: match[3], raw: line }
        : { id: `line-${index}`, timestamp: null, component: "runtime", severity: "error", message: line, raw: line };
    });
    return { items, total: items.length };
  });

  app.get("/api/logs/live", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const file = datedLog(config.meridianRoot, "agent", typeof query.date === "string" ? query.date : undefined);
    reply.hijack();
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    let offset = file ? fs.statSync(file).size : 0;
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ source: file?.split("/").pop() ?? null })}\n\n`);
    const timer = setInterval(() => {
      if (!file || reply.raw.destroyed) return;
      try {
        const size = fs.statSync(file).size;
        if (size < offset) offset = 0;
        if (size > offset) {
          const length = Math.min(size - offset, 128_000); const buffer = Buffer.alloc(length); const fd = fs.openSync(file, "r");
          try { fs.readSync(fd, buffer, 0, length, offset); } finally { fs.closeSync(fd); }
          offset += length;
          for (const line of buffer.toString("utf8").split(/\r?\n/).filter(Boolean)) reply.raw.write(`data: ${JSON.stringify(redact(line))}\n\n`);
        } else reply.raw.write(": keepalive\n\n");
      } catch { reply.raw.write("event: unavailable\ndata: {}\n\n"); }
    }, 2000);
    request.raw.on("close", () => clearInterval(timer));
  });
  app.get("/api/cli/stream", async (request, reply) => {
    const file = datedLog(config.meridianRoot, "agent");
    reply.hijack();
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    let offset = file ? fs.statSync(file).size : 0;
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ source: file?.split("/").pop() ?? null })}\n\n`);
    const timer = setInterval(() => {
      if (!file || reply.raw.destroyed) return;
      try {
        const size = fs.statSync(file).size;
        if (size < offset) offset = 0;
        if (size > offset) {
          const length = Math.min(size - offset, 128_000); const buffer = Buffer.alloc(length); const fd = fs.openSync(file, "r");
          try { fs.readSync(fd, buffer, 0, length, offset); } finally { fs.closeSync(fd); }
          offset += length;
          for (const line of buffer.toString("utf8").split(/\r?\n/).filter(Boolean)) reply.raw.write(`data: ${JSON.stringify(redact(line))}\n\n`);
        } else reply.raw.write(": keepalive\n\n");
      } catch { reply.raw.write("event: unavailable\ndata: {}\n\n"); }
    }, 2_000);
    request.raw.on("close", () => clearInterval(timer));
  });

  app.post<{ Params: { action: LifecycleAction } }>("/api/lifecycle/:action", async (request) => {
    const action = request.params.action;
    const lifecycleStatus = lifecycle.status();
    if (!lifecycleStatus.enabled || !lifecycleStatus.configured) return lifecycle.execute(action);
    if (!["start", "stop", "restart"].includes(action)) return lifecycle.execute(action);
    const before = await currentRuntime();
    const controls = lifecyclePayload(before).controls;
    if (controls[action]?.enabled !== true) {
      throw Object.assign(new Error(controls[action]?.reason ?? "Lifecycle action is unavailable"), { statusCode: 409 });
    }
    // PM2 acknowledges the operation; the polled status reports startup/backoff honestly.
    return lifecycle.execute(action);
  });

  if (fs.existsSync(config.clientDistPath)) {
    app.register(fastifyStatic, { root: config.clientDistPath, prefix: "/", wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api/")) return reply.sendFile("index.html");
      return reply.code(404).send({ error: "Not found" });
    });
  }
  return app;
}
