import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { fetchReplay, readReplay, replayState, tradeReader, type Trade, type Row } from "./post-close-history.js";
import { checkReplayPrices, needsPriceCheck, projectReplay } from "./post-close-quality.js";

export function postClose(root: string, request: typeof fetch = fetch, sleep?: (ms: number) => Promise<void>) {
  const cacheDir = path.join(root, "dashboard/data/post-close");
  const readTrades = tradeReader(root);
  const states = new Map<string, ReturnType<typeof replayState>>();
  const decimals = new Map<string,number>();
  const shutdown = new AbortController();
  const pause = sleep ?? ((ms:number) => wait(ms,undefined,{signal:shutdown.signal}));
  let records: Trade[] = [];
  let expires = 0;
  const pending = new Map<string, Promise<Row>>();
  const queued = new Set<string>();
  let worker: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let lastRequest = 0;
  let interval = 6000;
  let cooldownUntil = 0;
  let starts: number[] = [];
  let job: Row = { status: "idle", total: 0, done: 0, available: 0, partial: 0, failed: 0, requests: 0, rateLimits: 0 };
  const jobFile = path.join(cacheDir, "fetch-job.json");
  try {
    const prior = JSON.parse(fs.readFileSync(jobFile,"utf8"));
    if (prior.source) {
      job = prior;
      cooldownUntil = job.cooldownUntil ?? 0;
      if (job.status === "running") job.status = "interrupted";
    }
  } catch { /* First run. */ }
  const cacheFile = (position:string) => path.join(cacheDir, `${position}.json`);
  function persist(file:string, value:Row) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(`${file}.tmp`,JSON.stringify(value));
    fs.renameSync(`${file}.tmp`,file);
  }
  const persistJob = () => persist(jobFile,{...job,cooldownUntil});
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
        await pause(Math.max(0, lastRequest + interval - Date.now(), cooldownUntil - Date.now()));
        shutdown.signal.throwIfAborted();
        const started = Date.now();
        lastRequest = started;
        starts = starts.filter(t => started - t < 60000);
        starts.push(started);
        const provider = init?.method === "POST" ? "rpc" : url.startsWith("https://dlmm.datapi.meteora.ag/") ? "meteora" : "geckoterminal";
        let logged = false;
        try {
          const response = await request(url, { ...init, redirect:"error", signal: AbortSignal.any([shutdown.signal,AbortSignal.timeout(20000)]) });
          if (response.status === 429) {
            interval = Math.min(30000, interval * 2);
            const raw = response.headers.get("retry-after") ?? "";
            const delay = /^\d+$/.test(raw) ? Number(raw)*1000 : Date.parse(raw)-Date.now();
            cooldownUntil = Date.now()+Math.max(60000,Number.isFinite(delay) ? delay : 0);
          } else if (response.ok) interval = Math.max(6000,interval-1000);
          recordRequest({ provider, attempt: attempt + 1, httpStatus: response.status, latencyMs: Date.now() - started, rollingRequests60s: starts.length });
          logged = true;
          if (!response.ok) {
            await response.body?.cancel().catch(()=>{});
            const failure = Object.assign(new Error(`Provider HTTP ${response.status}`), { code: response.status === 429 ? "rate_limited" : "api_error", httpStatus: response.status });
            if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
              if (response.status !== 429) await pause(5000 * (attempt + 1));
              continue;
            }
            throw failure;
          }
          return await response.json();
        } catch (error) {
          shutdown.signal.throwIfAborted();
          if (!logged) recordRequest({ provider, attempt: attempt + 1, httpStatus: null, latencyMs: Date.now() - started, rollingRequests60s: starts.length, error: "transport_error" });
          if ((error as Row).httpStatus) throw error;
          if (attempt === 2) throw Error("Provider request failed");
          await pause(5000 * (attempt + 1));
        }
      }
      throw new Error("Provider request failed");
    });
    queue = task;
    return task;
  }
  function load(force = false) {
    if (!force && Date.now() < expires) return records;
    const previous = new Set(records);
    records = readTrades();
    for (const trade of records) {
      if (previous.has(trade)) continue;
      const saved = readReplay(cacheFile(trade.position),trade);
      states.set(trade.position,replayState(saved));
      if (Number.isInteger(saved?.decimals)) decimals.set(trade.mint,saved!.decimals);
    }
    expires = Date.now()+30000;
    return records;
  }
  function find(position:string) {
    const trade = load().find(t => t.position === position);
    if (!trade) throw Object.assign(Error("Closed post-close trade not found"),{statusCode:404});
    return trade;
  }
  async function decimalsFor(address:string) {
    if (decimals.has(address)) return decimals.get(address)!;
    const envFile = path.join(root,".env");
    const rpc = (fs.existsSync(envFile) && parseEnv(fs.readFileSync(envFile,"utf8")).RPC_URL) || process.env.RPC_URL;
    if (!rpc) throw Error("RPC unavailable for mint decimal verification.");
    const mint = await remote(rpc,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"getAccountInfo",params:[address,{encoding:"jsonParsed"}]})});
    const value = mint.result?.value?.data?.parsed?.info?.decimals;
    if (!Number.isInteger(value) || value < 0 || value > 255) throw Error("Cannot verify token decimals.");
    decimals.set(address,value);
    return value;
  }
  async function analyze(trade:Trade):Promise<Row> {
    const file = cacheFile(trade.position);
    const saved = readReplay(file,trade);
    if (saved?.complete && !needsPriceCheck(saved)) return projectReplay(saved);
    const result = saved?.complete ? saved : await fetchReplay(trade,saved,decimalsFor,remote);
    await checkReplayPrices(result,remote);
    const projected = projectReplay(result);
    if (!shutdown.signal.aborted) {
      persist(file,{...result,deepest:projected.deepest,firstReturn:projected.firstReturn,rawMetrics:projected.rawMetrics});
      states.set(trade.position,replayState(result));
    }
    return projected;
  }
  async function detail(position:string):Promise<Row> {
    const trade = find(position);
    // A user can bring a queued replay forward without causing a second
    // provider read when the batch later reaches it.
    if (queued.delete(position)) job.total--;
    if (!pending.has(position)) pending.set(position,analyze(trade).catch(() => {
      states.set(position,{ status:"unavailable",count:0,nextAt:null,missing:null,checkPrices:false });
      return {trade,points:[],status:"unavailable",reason:"Trade data or local cache unavailable."};
    }).finally(()=>pending.delete(position)));
    return pending.get(position)!;
  }
  function progress():Row {
    const coverage:Record<string,number> = {complete:0,partial:0,collecting:0,unavailable:0,pending:0};
    let nextCheckAt: number | null = null;
    for (const t of load()) {
      const state = states.get(t.position)!;
      coverage[state.status]++;
      if (state.nextAt && (nextCheckAt == null || state.nextAt < nextCheckAt)) nextCheckAt = state.nextAt;
    }
    return {...job,coverage,eligible:records.length,queued:queued.size,nextCheckAt,auto:!!timer,
      cooldownUntil:cooldownUntil > Date.now() ? cooldownUntil : null,
      configuredRpm:Math.floor(60000/interval),logPath:"dashboard/data/post-close/requests.jsonl"};
  }
  async function runBatch() {
    try {
      while (queued.size && !shutdown.signal.aborted) {
        // Re-select between trades, so a new close never waits behind the archive.
        const trade = records.find(t=>queued.has(t.position));
        if (!trade) { queued.clear(); job.total = job.done; break; }
        const {position,name} = trade;
        queued.delete(position);
        job.current = {position,name};
        persistJob();
        let result:Row;
        do {
          result = await detail(position);
          if (shutdown.signal.aborted) return;
        } while (result.diagnostics?.stopReason === "request_limit_reached" && !result.complete);
        const outcome = !result.points.length ? "failed" : result.complete ? "available" : result.completeWindow ? "partial" : "collecting";
        job[outcome]++;
        job.done++;
        job.recent = [{name,position,outcome,candles:result.points.length,reason:result.diagnostics?.stopReason ?? result.reason},
          ...job.recent.filter((r:Row)=>r.position !== position)].slice(0,5);
        job.current = null;
        persistJob();
      }
      job.status = "completed";
    } catch {
      job.status = "failed";
      job.error = "Fetch interrupted. Saved candles will be reused.";
      queued.clear();
    } finally {
      if (shutdown.signal.aborted) job.status = "interrupted";
      job.finishedAt = new Date().toISOString();
      job.current = null;
      try { persistJob(); } catch { job.status = "failed"; }
    }
  }
  function schedule(manual:boolean) {
    if (shutdown.signal.aborted) return;
    if (manual && job.status === "running") return;
    const due = load(true).filter(({position}) => {
      if (queued.has(position) || pending.has(position) || (position === job.current?.position && job.status === "running")) return false;
      const state = states.get(position)!;
      return state.checkPrices || (state.status !== "complete" && (manual || (state.nextAt != null && state.nextAt <= Date.now())));
    });
    if (!due.length && !manual) return;
    const running = job.status === "running";
    if (!running) {
      const startedAt = new Date().toISOString();
      job = {id:startedAt,startedAt,source:manual ? "manual" : "automatic",status:"running",total:0,done:0,
        available:0,partial:0,collecting:0,failed:0,requests:0,rateLimits:0,recent:[]};
    }
    for (const t of due) queued.add(t.position);
    job.total += due.length;
    if (!running) worker = runBatch();
  }
  return {
    list: () => ({trades:load().map(t=>({...t,history:states.get(t.position),queued:queued.has(t.position) || pending.has(t.position)}))}),
    detail, progress,
    cached(position:string):Row {
      const trade = find(position);
      const saved = readReplay(cacheFile(position),trade);
      return {...(saved ? projectReplay(saved) : {trade,points:[],status:"pending"}),
        queued:queued.has(position) || pending.has(position), history:states.get(position)};
    },
    start() { schedule(true); return progress(); },
    tick() { schedule(false); },
    listen() {
      if (timer) return;
      const scan = () => {
        try { schedule(false); } catch { job.error = "Unable to scan trade history. Retrying in 30 seconds."; }
      };
      timer = setInterval(scan,30000);
      timer.unref();
      scan();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      shutdown.abort();
      await worker;
    },
  };
}
