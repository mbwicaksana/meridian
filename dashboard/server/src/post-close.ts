import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

type Row = Record<string, any>;
export function postClose(root: string, request: typeof fetch = fetch, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {
  const cacheDir = path.join(root, "dashboard/data/post-close");
  let records: Row[] = [];
  let expires = 0;
  const pending = new Map<string, Promise<Row>>();
  let queue: Promise<unknown> = Promise.resolve();
  let lastRequest = 0;
  let interval = 6000;
  let starts: number[] = [];
  let job: Row = { status: "idle", total: 0, done: 0, available: 0, partial: 0, failed: 0, requests: 0, rateLimits: 0 };
  const jobFile = path.join(cacheDir, "fetch-job.json");
  try { job = JSON.parse(fs.readFileSync(jobFile, "utf8")); if (job.status === "running") job.status = "interrupted"; } catch { /* First run. */ }
  function persistJob() {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(`${jobFile}.tmp`, JSON.stringify(job));
    fs.renameSync(`${jobFile}.tmp`, jobFile);
  }
  function recordRequest(entry: Row) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.appendFileSync(path.join(cacheDir, "requests.jsonl"), JSON.stringify({ at: new Date().toISOString(), jobId: job.status === "running" ? job.id : null, configuredRpm: Math.floor(60000 / interval), ...entry }) + "\n");
    if (job.status === "running") {
      job.requests++;
      if (entry.httpStatus === 429) job.rateLimits++;
      job.lastRequest = entry;
      persistJob();
    }
  }
  async function remote(url: string, init?: RequestInit) {
    const task = queue.catch(() => {}).then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await sleep(Math.max(0, interval - (Date.now() - lastRequest)));
        const started = Date.now();
        lastRequest = started;
        starts = starts.filter(t => started - t < 60000);
        starts.push(started);
        const provider = url.includes("api.geckoterminal.com/") ? "geckoterminal" : "rpc";
        let logged = false;
        try {
          const response = await request(url, { ...init, signal: AbortSignal.timeout(20000) });
          recordRequest({ provider, attempt: attempt + 1, httpStatus: response.status, latencyMs: Date.now() - started, rollingRequests60s: starts.length });
          logged = true;
          if (response.status === 429) interval = Math.min(30000, interval * 2);
          if (!response.ok) {
            const failure = Object.assign(new Error(`Provider HTTP ${response.status}`), { code: response.status === 429 ? "rate_limited" : "api_error", httpStatus: response.status });
            if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
              await sleep(Math.max(5000 * (attempt + 1), Math.min(60000, Number(response.headers.get("retry-after")) * 1000 || 0)));
              continue;
            }
            throw failure;
          }
          return await response.json();
        } catch (error) {
          if (!logged) recordRequest({ provider, attempt: attempt + 1, httpStatus: null, latencyMs: Date.now() - started, rollingRequests60s: starts.length, error: "transport_error" });
          if (attempt === 2 || (error as Row).httpStatus) throw error;
          await sleep(5000 * (attempt + 1));
        }
      }
      throw new Error("Provider request failed");
    });
    queue = task;
    return task;
  }
  function load() {
    if (Date.now() < expires) return records;
    const found: Row[] = [];
    function walk(dir: string) {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.endsWith(".json")) {
          try {
            const row = JSON.parse(fs.readFileSync(file, "utf8"));
            if (["STOP_LOSS", "RECOVERY_GUARD"].includes(row.close?.outcome_code) && row.status === "closed") found.push(row);
          } catch { /* Skip incomplete record writes. */ }
        }
      }
    }
    walk(path.join(root, "trade-history/records"));
    records = found.sort((a, b) => String(b.close.recorded_at).localeCompare(String(a.close.recorded_at)));
    expires = Date.now() + 30000;
    return records;
  }
  function summary(r: Row) {
    return { position: r.position, name: r.market?.pool_name, pool: r.market?.pool,
      outcome: r.close.outcome_code, opened: r.deploy?.deployed_at, closed: r.close.recorded_at,
      pnl: r.close.settlement?.settled_pnl_usd, pnlPct: r.close.settlement?.settled_pnl_pct,
      range: r.deploy?.bin_range, step: r.deploy?.bin_step, amount: r.deploy?.amount_sol };
  }
  async function analyze(r: Row): Promise<Row> {
    const trade = summary(r);
    const start = Date.parse(trade.opened) / 1000;
    const close = Date.parse(trade.closed) / 1000;
    const end = Math.min(close + 7200, Math.floor(Date.now() / 60000) * 60);
    if (![start, close, trade.range?.min, trade.range?.max, trade.step].every(Number.isFinite) || trade.step <= 0) throw new Error("Trade range or timestamps unavailable.");
    const cacheFile = path.join(cacheDir, `${trade.position}.json`);
    let saved: Row | undefined;
    try {
      saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (saved?.schema !== 2) saved = undefined;
      if (saved?.reachedStart && saved.completeWindow) return saved;
    } catch { /* Fetch uncached history. */ }
    const env = parseEnv(fs.readFileSync(path.join(root, ".env"), "utf8"));
    const rpc = env.RPC_URL || process.env.RPC_URL;
    if (!rpc) throw new Error("RPC unavailable for mint decimal verification.");
    const mint = await remote(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [r.market.base_mint, { encoding: "jsonParsed" }] }) });
    const decimals = mint.result?.value?.data?.parsed?.info?.decimals;
    if (!Number.isInteger(decimals)) throw new Error("Cannot verify token decimals.");
    const resume = saved?.end === end && saved?.canContinue;
    const candles = new Map<number, number[]>(resume ? saved?.candles : []);
    let before = resume ? saved?.nextBefore : Math.floor(end);
    let reachedStart = false;
    const pages: Row[] = resume ? [...(saved?.diagnostics?.pages ?? [])] : [];
    let stopReason = "request_limit_reached";
    let failure: string | undefined;
    // Bound provider work per click. Longer histories are explicitly partial.
    for (let page = 0; page < 6; page++) {
      const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(trade.pool)}/ohlcv/minute?aggregate=1&limit=1000&currency=token&token=base&before_timestamp=${before}`;
      let payload;
      try { payload = await remote(url); } catch (error) {
        stopReason = (error as Row).code ?? "api_error";
        failure = error instanceof Error ? error.message : "Request failed";
        pages.push({ before, checkedAt: new Date().toISOString(), httpStatus: (error as Row).httpStatus ?? null, error: failure });
        break;
      }
      if (payload.meta?.base?.address !== r.market.base_mint || payload.meta?.quote?.address !== "So11111111111111111111111111111111111111112") throw new Error("Historical pool token/SOL identity could not be verified.");
      const rows = payload.data?.attributes?.ohlcv_list;
      if (!Array.isArray(rows)) { stopReason = "invalid_response"; break; }
      pages.push({ before, checkedAt: new Date().toISOString(), httpStatus: 200, responseId: payload.data?.id, count: rows.length,
        oldest: rows.length ? Math.min(...rows.map((v: number[]) => v[0])) : null,
        newest: rows.length ? Math.max(...rows.map((v: number[]) => v[0])) : null,
        ...(rows.length ? {} : { response: payload }) });
      if (!rows.length) { stopReason = "provider_no_older_candles"; break; }
      for (const row of rows) if (Array.isArray(row) && row.slice(0, 5).every(Number.isFinite) && row.slice(1, 5).every((v: number) => v > 0) && row[0] >= Math.floor(start / 60) * 60 && row[0] + 60 <= end) candles.set(row[0], row);
      const earliest = Math.min(...rows.map((v: number[]) => v[0]));
      if (earliest <= start) { reachedStart = true; stopReason = "start_reached"; break; }
      if (!Number.isFinite(earliest) || earliest >= before) { stopReason = "pagination_stalled"; break; }
      before = earliest - 1;
    }
    const toBin = (p: number) => Math.log(p * 10 ** (9 - decimals)) / Math.log(1 + trade.step / 10000);
    const points = [...candles.values()].sort((a, b) => a[0] - b[0]).map(v => ({ time: v[0] * 1000, close: toBin(v[4]), low: toBin(v[3]), high: toBin(v[2]) })).filter(v => [v.close, v.low, v.high].every(Number.isFinite));
    const post = points.filter(p => p.time >= close * 1000);
    const gaps: Row[] = [];
    for (let i = 1; i < points.length; i++) if (points[i].time - points[i - 1].time > 60000) gaps.push({ from: points[i - 1].time + 60000, to: points[i].time - 60000, minutes: (points[i].time - points[i - 1].time) / 60000 - 1, classification: "missing_candles_unverified_no_trade" });
    const result = { schema: 2, end, nextBefore: before, candles: [...candles.entries()],
      canContinue: ["request_limit_reached", "rate_limited", "api_error"].includes(stopReason),
      diagnostics: { stopReason, pages, gaps, missingMinutes: gaps.reduce((sum, gap) => sum + gap.minutes, 0), gapMeaning: "Missing candles are not proof of no trades. No-trade status requires provider or swap evidence." },
      reason: failure ?? (points.length ? undefined : stopReason),
      trade, points, status: points.length ? "available" : "unavailable", reachedStart,
      completeWindow: Date.now() / 1000 >= close + 7200, targetEnd: close + 7200,
      fetchedAt: new Date().toISOString(), source: "GeckoTerminal · 1-minute token prices in SOL",
      deepest: post.length ? Math.min(...post.map(p => p.low)) : null,
      firstReturn: post.find(p => p.close >= trade.range.min && p.close <= trade.range.max)?.time ?? null };
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(`${cacheFile}.tmp`, JSON.stringify(result));
    fs.renameSync(`${cacheFile}.tmp`, cacheFile);
    return result;
  }
  const detail = async (position: string): Promise<Row> => {
      const r = load().find(r => r.position === position);
      if (!r) throw Object.assign(new Error("Closed SL/recovery trade not found"), { statusCode: 404 });
      if (!pending.has(position)) pending.set(position, analyze(r).catch(e => ({ trade: summary(r), points: [], status: "unavailable", reason: e instanceof Error ? e.message : "Historical data unavailable" })).finally(() => pending.delete(position)));
      return pending.get(position)!;
    };
  async function runBatch() {
    const trades = [...load()];
    try {
      for (const r of trades) {
        job.current = { position: r.position, name: r.market?.pool_name };
        persistJob();
        let result: Row;
        do {
          result = await detail(r.position);
          job.phase = result.diagnostics?.stopReason ?? result.reason ?? "loading";
          persistJob();
        } while (result.diagnostics?.stopReason === "request_limit_reached");
        const outcome = !result.points?.length ? "failed" : result.reachedStart && result.completeWindow ? "available" : "partial";
        job[outcome]++;
        job.done++;
        job.recent = [{ name: r.market?.pool_name, position: r.position, outcome, candles: result.points?.length ?? 0, reason: result.diagnostics?.stopReason ?? result.reason }, ...(job.recent ?? [])].slice(0, 5);
        persistJob();
      }
      job.status = "completed";
    } catch { job.status = "failed"; job.error = "Batch interrupted by an internal error; retry uses saved candle checkpoints."; }
    job.finishedAt = new Date().toISOString();
    job.current = null;
    persistJob();
  }
  return {
    list: () => ({ trades: load().map(summary) }), detail,
    progress: (): Row => ({ ...job, configuredRpm: Math.floor(60000 / interval), logPath: "dashboard/data/post-close/requests.jsonl" }),
    start: (): Row => {
      if (job.status === "running") return { ...job, configuredRpm: Math.floor(60000 / interval) };
      job = { id: new Date().toISOString(), startedAt: new Date().toISOString(), status: "running", total: load().length, done: 0, available: 0, partial: 0, failed: 0, requests: 0, rateLimits: 0, recent: [] };
      persistJob();
      void runBatch();
      return { ...job, configuredRpm: Math.floor(60000 / interval) };
    },
  };
}
