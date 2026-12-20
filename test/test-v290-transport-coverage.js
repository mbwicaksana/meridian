import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createGmgnAdmission, parseGmgnCooldown } from "../gmgn-admission.js";
import { candidateFixture, EPOCH } from "./v290-candidate-fixture.js";
import * as entryPolicy from "../pool-entry-policy.js";
import * as guardEvidence from '../guard-evidence.js';
import * as entryRisk from '../token-entry-risk.js';
import * as entryChecks from "../entry-tightening.js";
import * as organicScore from "../organic-score.js";
import * as indicatorEvidence from "../indicator-evidence.js";
import * as fallbackIndicators from "../fallback-indicators.js";
import * as volumes from '../volume-shadow.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 2));
async function until(check) {
  for (let i = 0; i < 2000; i++) { if (await check()) return; await tick(); }
  assert.fail("integration did not settle");
}
const plain = value => JSON.parse(JSON.stringify(value));

async function fixture(t, { count = 20, hold, holdPost = false, mutate } = {}) {
  assert.equal(process.cwd(), "/work", "source-only isolated runner required");
  const rootDir = await fs.mkdtemp("/tmp/v290-coverage-");
  const data = candidateFixture(count, false, 0);
  data.config.gmgn.limit = Math.min(100, count);
  mutate?.(data);
  const selected = [...data.ranked].sort((a, b) => b.volume - a.volume).map(token => token.address);
  const records = new Map(data.records.map(record => [record.mint, record]));
  const details = new Map(data.records.flatMap(record => record.details.map(detail => [detail.pool_address, detail])));
  const timers = new Map();
  const gates = [];
  const calls = [];
  let elapsed = 0;
  let stalled;
  const now = () => EPOCH + elapsed;
  const advance = ms => {
    elapsed += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now() && timers.delete(id)) timer.fn();
  };
  const setTimer = (fn, ms) => { const id = {}; timers.set(id, { fn, at: now() + ms }); return id; };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now()])); }
    static now() { return now(); }
  }
  const fetchImpl = async (input, { signal } = {}) => {
    const url = new URL(input);
    const mint = url.searchParams.get("address");
    const call = { path: url.pathname, mint, signal };
    calls.push(call);
    if (hold?.(call, selected) && !stalled) {
      await new Promise(resolve => { stalled = { ...call, release: resolve }; });
    }
    let payload;
    if (url.pathname === "/v1/market/rank") payload = { data: { rank: data.ranked } };
    else if (url.pathname === "/v1/token/info") payload = { data: records.get(mint).info };
    else if (url.pathname.endsWith("token_top_holders")) payload = { data: { list: records.get(mint).holders } };
    else if (url.pathname.endsWith("token_top_traders")) payload = { data: { list: records.get(mint).traders } };
    else if (url.hostname === "dlmm.datapi.meteora.ag") payload = { data: records.get(url.searchParams.get("query")).pools };
    else if (url.hostname === "pool-discovery-api.datapi.meteora.ag") payload = { data: [details.get(url.searchParams.get("filter_by").replace("pool_address=", ""))] };
    else if (url.hostname === "datapi.jup.ag") payload = [];
    else assert.fail(`unreviewed network boundary: ${url.pathname}`);
    return new Response(JSON.stringify(payload));
  };
  const context = vm.createContext({ Date: FakeDate, URL, Response, Headers, AbortController, AbortSignal,
    TextDecoder, structuredClone, setTimeout: setTimer, clearTimeout: id => timers.delete(id), fetch: fetchImpl });
  const dependencies = {
    crypto: { createHash, randomUUID }, "node:url": { fileURLToPath }, dns: { setDefaultResultOrder() {} },
    "../pool-entry-policy.js": entryPolicy, "../entry-tightening.js": entryChecks,
    '../guard-evidence.js': guardEvidence,
    '../token-entry-risk.js': entryRisk,
    "../volume-shadow.js": volumes,
    "../organic-score.js": organicScore, "../indicator-evidence.js": indicatorEvidence,
    "../fallback-indicators.js": fallbackIndicators,
    "../config.js": { config: data.config }, "../logger.js": { log() {} },
    "../gmgn-admission.js": { parseGmgnCooldown, createGmgnAdmission: options => {
      // Only clock/persistence location are injected; admission and transport are production code.
      const gate = createGmgnAdmission({ ...options, rootDir, pollMs: 1000,
        clock: { now, monotonic: () => elapsed, bootId: "coverage-test", sleep: async ms => advance(ms) } });
      gates.push(gate);
      return gate;
    } },
    "../deploy-sizing.js": { normalizeGmgnTokenAgeEvidence() { assert.fail("unexpected age request"); } },
    "../token-blacklist.js": { isBlacklisted: () => false },
    "../dev-blocklist.js": { isDevBlocked: () => false, getBlockedDevs: () => ({}) },
    "../pool-memory.js": { load: () => ({}) },
    "./chart-indicators.js": {
      fetchChartIndicatorsForMint: async mint => records.get(mint).chart,
      confirmIndicatorPreset: async ({ mint }) => records.get(mint).confirmation,
    },
    "./dlmm.js": { getMyPositions: async () => ({ positions: [] }) },
    "./okx.js": { getAdvancedInfo: async () => {
      if (holdPost && !stalled) await new Promise(resolve => { stalled = { release: resolve }; });
      return null;
    }, getPriceInfo: async () => null,
      getClusterList: async () => [], getRiskFlags: async () => null },
  };
  const modules = new Map();
  const link = async id => {
    if (modules.has(id)) return modules.get(id);
    assert.ok(dependencies[id], `unreviewed module: ${id}`);
    const exports = dependencies[id];
    const module = new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
    modules.set(id, module);
    await module.link(link);
    await module.evaluate();
    return module;
  };
  const load = async name => {
    // Entire files, unmodified: no mocked discovery, callback, subscriber or transport implementation.
    const module = new vm.SourceTextModule(await fs.readFile(`/work/tools/${name}.js`, "utf8"), {
      context, initializeImportMeta: meta => { meta.url = `file:///work/tools/${name}.js`; }, importModuleDynamically: link,
    });
    modules.set(`./${name}.js`, module);
    await module.link(link);
    await module.evaluate();
    return module.namespace;
  };
  const gmgn = await load("gmgn");
  const workflow = await load("screening");
  t.after(async () => {
    stalled?.release();
    for (const gate of gates) {
      await until(async () => { const status = await gate.status(); return !status.active && !status.queued; });
      await gate.close();
    }
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  return { gmgn, workflow, selected, calls, gates, now, advance, get stalled() { return stalled; } };
}

test("coverage callback emits detached frozen progress before reads and ignores throws/rejections", async t => {
  const h = await fixture(t, { count: 3 });
  const snapshots = [];
  const result = await h.gmgn.discoverGmgnPools({ limit: 3, onCoverage(snapshot) {
    snapshots.push(snapshot);
    if (snapshots.length % 3 === 0) return Promise.reject(new Error("observer must not abort"));
    if (snapshots.length % 3 === 1) return new Promise(() => {});
    snapshot.stage_counts.s1 = 999;
  } });
  assert.equal(result.pools.length, 3);
  for (const snapshot of snapshots) {
    assert.ok(Object.isFrozen(snapshot));
    assert.ok(Object.isFrozen(snapshot.stage_counts));
    assert.ok(Object.isFrozen(snapshot.cohort_mints));
    assert.ok(Object.isFrozen(snapshot.pending_mints));
  }
  assert.deepEqual(plain(result.stage_counts), { s1: 3, s2: 3, s3: 3, s4: 3, s5: 3 });
  assert.equal(snapshots[0].total, null);
  const stage2 = snapshots.find(snapshot => snapshot.stage === 2);
  assert.deepEqual(plain(stage2.cohort_mints), h.selected);
  assert.deepEqual(plain(stage2.pending_mints), h.selected);
  assert.equal(stage2.stage_counts.s3, undefined, "earlier snapshot must not change with progress");
  assert.equal(snapshots.at(-1).status, "complete");
  assert.equal(snapshots.at(-1).incomplete, false);
  assert.equal(snapshots.at(-1).pending_count, 0);
  assert.strictEqual(result.coverage, snapshots.at(-1));
  assert.deepEqual([...new Set(snapshots.map(snapshot => snapshot.stage))], [1, 2, 3, 4, 5]);
  assert.doesNotMatch(JSON.stringify(snapshots), /apiKey|"stat"|holders|synthetic-offline/);
});

for (const [path, stage, passed] of [["/v1/token/info", 2, 2], ["/v1/market/token_top_traders", 3, 2]]) {
  test(`AC09 real workflow deadline retains cohort while ${path} ignores abort`, async t => {
    const h = await fixture(t, { hold: (call, selected) => call.path === path && call.mint === selected[passed] });
    const deadlineAt = h.now() + 120000;
    const result = h.workflow.getTopCandidates({ limit: 20, deadlineAt }).catch(error => error);
    await until(() => h.stalled);
    h.advance(deadlineAt - h.now());
    const error = await result;
    assert.equal(error.code, "deferred_deadline");
    assert.equal(error.coverage.status, "incomplete");
    assert.equal(error.coverage.stage, stage);
    assert.equal(error.coverage.total, 20);
    assert.equal(error.coverage.cohort_count, 20);
    assert.equal(error.coverage.pending_count, 18);
    assert.equal(error.coverage.stage_counts[`s${stage}`], passed);
    assert.deepEqual(plain(error.coverage.cohort_mints), h.selected);
    assert.deepEqual(plain(error.coverage.pending_mints), h.selected.slice(passed));
    assert.ok(error.coverage.generation);
    assert.equal(error.coverage.continuation, "supersede_and_revalidate");
    assert.equal(h.stalled.signal.aborted, true);
    assert.equal((await h.gates[0].status()).active, true, "caller exits before stalled real transport releases its lease");
    assert.equal(error.candidates, undefined);
    const pending = [...error.coverage.pending_mints];
    h.stalled.release();
    await until(async () => !(await h.gates[0].status()).active);
    assert.deepEqual([...error.coverage.pending_mints], pending, "late settlement cannot rewrite returned accounting");
  });
}

for (const stop of ["cancel", "deadline"]) test(`real workflow ${stop} has progress but does not abort another subscriber`, async t => {
  const h = await fixture(t, { hold: (call, selected) => call.path.endsWith("token_top_holders") && call.mint === selected[1] });
  const controller = new AbortController();
  const deadlineAt = h.now() + 25000;
  const first = h.workflow.getTopCandidates({ limit: 20, signal: controller.signal, deadlineAt }).catch(error => error);
  const second = h.workflow.getTopCandidates({ limit: 20 });
  await until(() => h.stalled);
  if (stop === "cancel") controller.abort();
  else h.advance(deadlineAt - h.now());
  const error = await first;
  assert.equal(error.code, stop === "cancel" ? "deferred_cancelled" : "deferred_deadline");
  assert.equal(error.coverage.cohort_count, 20);
  assert.equal(error.coverage.pending_count, 19);
  assert.deepEqual(plain(error.coverage.pending_mints), h.selected.slice(1));
  assert.equal(h.stalled.signal.aborted, false);
  h.stalled.release();
  const success = await second;
  assert.equal(success.coverage.status, "complete");
  assert.equal(success.coverage.cohort_count, 20, "workflow preserves completed cohort into post-enrichment");
  assert.equal(h.calls.filter(call => call.path.endsWith("/rank")).length, 1);
  assert.equal(h.calls.filter(call => call.path.endsWith("token_top_holders")).length, 20);
});

test("real workflow post-enrichment deadline retains completed GMGN cohort", async t => {
  const h = await fixture(t, { holdPost: true });
  const deadlineAt = h.now() + 120000;
  const result = h.workflow.getTopCandidates({ limit: 20, deadlineAt }).catch(error => error);
  await until(() => h.stalled);
  h.advance(deadlineAt - h.now());
  const error = await result;
  assert.equal(error.code, "deferred_deadline");
  assert.equal(error.coverage.status, "incomplete");
  assert.equal(error.coverage.stage, "post_enrichment");
  assert.equal(error.coverage.cohort_count, 20);
  assert.deepEqual(plain(error.coverage.cohort_mints), h.selected);
  assert.equal(error.coverage.stage_counts.s5, 20);
  assert.equal((await h.gates[0].status()).active, false);
  h.stalled.release();
});

test("direct discovery deadline throws the last published bounded cohort without raw risk", async t => {
  const h = await fixture(t, { count: 3, hold: call => call.path.endsWith("/info"), mutate(data) {
    data.ranked[0].symbol = "private-risk-name";
    data.ranked[0].address = "<script>private-risk</script>";
  } });
  const snapshots = [];
  const deadlineAt = h.now() + 5000;
  const result = h.gmgn.discoverGmgnPools({ limit: 3, deadlineAt, onCoverage: snapshot => snapshots.push(snapshot) }).catch(error => error);
  await until(() => h.stalled);
  assert.equal(snapshots.at(-1).stage, 2);
  assert.equal(snapshots.at(-1).cohort_count, 3);
  h.advance(deadlineAt - h.now());
  const error = await result;
  assert.equal(error.code, "gmgn_admission_deadline");
  assert.strictEqual(error.gmgnCoverage, snapshots.at(-1));
  assert.equal(error.gmgnCoverage.status, "deferred");
  assert.equal(error.gmgnCoverage.pending_count, 3);
  assert.equal(error.gmgnCoverage.cohort_mints.length, 2);
  assert.doesNotMatch(JSON.stringify(snapshots), /script|private-risk|synthetic-offline/);
  h.stalled.release();
});

test("oversized provider cohort retains counts while published IDs stay bounded", async t => {
  const h = await fixture(t, { count: 205, hold: call => call.path.endsWith("/info"), mutate(data) {
    data.records.forEach((record, index) => { record.token.volume = 10000 - index; });
  } });
  const controller = new AbortController();
  const snapshots = [];
  const result = h.gmgn.discoverGmgnPools({ limit: 205, signal: controller.signal,
    onCoverage: snapshot => snapshots.push(snapshot) }).catch(error => error);
  await until(() => h.stalled);
  const progress = snapshots.at(-1);
  assert.equal(progress.total, 205);
  assert.equal(progress.cohort_count, 205);
  assert.equal(progress.pending_count, 205);
  assert.equal(progress.cohort_mints.length, 200);
  assert.equal(progress.pending_mints.length, 200);
  assert.deepEqual(plain(progress.cohort_mints), h.selected.slice(0, 200));
  controller.abort();
  assert.equal((await result).code, "gmgn_admission_cancelled");
  h.stalled.release();
});
