import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildApp } from "../src/app.js";
import { LifecycleController, type CommandRunner } from "../src/lifecycle.js";
import type { RuntimeStatus } from "../src/status.js";

const stopped: RuntimeStatus = { running: false, pid: null, source: "pm2", state: "stopped", managed: true,
  restarts: 2, started_at: 1_767_225_600_000, warning: null };
const runtimes = {
  online: { ...stopped, running: true, pid: 1234, state: "online" },
  missing: { ...stopped, state: "missing", managed: false, restarts: null, started_at: null },
  stopped,
  restarting: { ...stopped, state: "restarting", restarts: 3 },
  errored: { ...stopped, state: "errored", restarts: 100 },
  unknown: { ...stopped, running: null, state: "unknown", managed: false, restarts: null, started_at: null,
    warning: "PM2 registration could not be safely verified." },
} satisfies Record<string, RuntimeStatus>;
const actions = ["start", "stop", "restart"] as const;

function fixture(t: TestContext, runner: CommandRunner) {
  // Reject even swallowed subprocess attempts: these routes must use the injected controller, never tmux or PM2.
  const attempts: unknown[] = [];
  for (const method of ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"] as const) {
    t.mock.method(childProcess, method, (...args: unknown[]) => {
      attempts.push([method, ...args]);
      throw new Error("Subprocesses are forbidden in lifecycle route tests");
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(attempts, [], "no tmux, PM2 helper, shell, or other subprocess may be invoked");
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-lifecycle-api-"));
  fs.mkdirSync(path.join(root, "trade-history"));
  fs.writeFileSync(path.join(root, "trade-history/index.json"), JSON.stringify({ trades: [] }));
  fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ positions: {} }));
  fs.writeFileSync(path.join(root, "user-config.json"), JSON.stringify({ dryRun: false }));
  const app = buildApp({
    config: { host: "127.0.0.1", port: 0, meridianRoot: root, databasePath: path.join(root, "read.sqlite"),
      lifecycleEnabled: true, pm2Bin: "/nonexistent/pm2", clientDistPath: path.join(root, "absent") },
    lifecycle: new LifecycleController(true, root, "/nonexistent/pm2", runner),
  });
  t.after(async () => {
    try { await app.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return app;
}

for (const [state, status, enabled] of [
  ["online", "running", [false, true, true]],
  ["missing", "stopped", [true, false, false]],
  ["stopped", "stopped", [true, false, false]],
  ["restarting", "restarting", [false, true, true]],
  ["errored", "errored", [true, false, true]],
  ["unknown", "unknown", [false, false, false]],
] as const) {
  test(`PM2 ${state} status and overview use the injected runtime and gate controls`, async (t) => {
    const runner = t.mock.fn(async (action: Parameters<CommandRunner>[0]) => {
      assert.equal(action, "status", "disabled actions must not reach the runner");
      return runtimes[state];
    });
    const app = fixture(t, runner);
    const response = await app.inject({ method: "GET", url: "/api/status" });
    assert.equal(response.statusCode, 200);
    const payload = response.json();
    assert.equal(payload.status, status);
    assert.deepEqual(payload.runtime, runtimes[state]);
    assert.deepEqual(payload.mandate, { mode: "LIVE", lifecycle_provider: "pm2", runtime_owner: "pm2" });
    assert.deepEqual(payload.lifecycle, { enabled: true, configured: true, provider: "pm2", reason: null, controls: payload.controls });
    assert.deepEqual(actions.map((action) => payload.controls[action].enabled), enabled);
    assert.deepEqual(payload.tradeIndex, { count: 0 });
    const overview = await app.inject({ method: "GET", url: "/api/overview" });
    assert.equal(overview.statusCode, 200);
    assert.deepEqual(overview.json().runtime, runtimes[state]);
    for (const [index, action] of actions.entries()) {
      if (enabled[index]) {
        assert.equal(payload.controls[action].reason, null);
      } else {
        assert.equal(typeof payload.controls[action].reason, "string");
        const rejected = await app.inject({ method: "POST", url: `/api/lifecycle/${action}` });
        assert.equal(rejected.statusCode, 409);
        assert.deepEqual(rejected.json(), { error: payload.controls[action].reason, statusCode: 409 });
      }
    }
    assert.deepEqual(runner.mock.calls.map((call) => call.arguments),
      Array.from({ length: 2 + enabled.filter((value) => !value).length }, () => ["status"]));
  });
}

for (const [state, action] of [
  ["missing", "start"], ["stopped", "start"], ["errored", "start"],
  ["restarting", "stop"], ["online", "restart"],
] as const) {
  test(`${action} from PM2 ${state} returns the updated runtime without invoking tmux`, async (t) => {
    let current: RuntimeStatus = runtimes[state];
    const updated: RuntimeStatus = action === "stop" ? { ...runtimes.restarting, state: "stopped" }
      : { ...runtimes.online, pid: 5678, restarts: (current.restarts ?? 0) + 1, started_at: 1_767_225_660_000 };
    const runner = t.mock.fn(async (requested: Parameters<CommandRunner>[0]) => {
      if (requested === "status") return current;
      assert.equal(requested, action);
      current = updated;
      return { action: requested, runtime: current };
    });
    const app = fixture(t, runner);
    const before = await app.inject({ method: "GET", url: "/api/status" });
    assert.equal(before.statusCode, 200);
    assert.equal(before.json().controls[action].enabled, true);
    const result = await app.inject({ method: "POST", url: `/api/lifecycle/${action}` });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), { action, runtime: updated });
    const after = await app.inject({ method: "GET", url: "/api/status" });
    assert.equal(after.statusCode, 200);
    assert.deepEqual(after.json().runtime, updated);
    assert.equal(after.json().status, action === "stop" ? "stopped" : "running");
    assert.deepEqual(actions.map((name) => after.json().controls[name].enabled), action === "stop" ? [true, false, false] : [false, true, true]);
    if (action === "restart") assert.notEqual(after.json().runtime.pid, before.json().runtime.pid);
    assert.deepEqual(runner.mock.calls.map((call) => call.arguments), [["status"], ["status"], [action], ["status"]]);
  });
}

test("unavailable PM2 status exposes only a generic warning and refuses all mutations", async (t) => {
  const runner = t.mock.fn(async (action: Parameters<CommandRunner>[0]) => {
    assert.equal(action, "status");
    throw new Error("SYNTHETIC_PM2_SECRET /private/registry.json");
  });
  const app = fixture(t, runner);
  for (const url of ["/api/status", "/api/overview"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().runtime, { running: null, pid: null, source: "pm2", state: "unknown", managed: false,
      restarts: null, started_at: null, warning: "PM2 runtime status is unavailable; controls are disabled." });
    assert.doesNotMatch(response.body, /SYNTHETIC_PM2_SECRET|private|registry/);
    if (url === "/api/status") {
      assert.equal(response.json().status, "unknown");
      assert.deepEqual(actions.map((action) => response.json().controls[action].enabled), [false, false, false]);
    }
  }
  for (const action of actions) {
    const response = await app.inject({ method: "POST", url: `/api/lifecycle/${action}` });
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), { error: "Runtime status is unavailable; lifecycle controls are disabled.", statusCode: 409 });
  }
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments), Array.from({ length: 5 }, () => ["status"]));
});

test("lifecycle routes reject non-allowlisted actions before runtime lookup", async (t) => {
  const runner = t.mock.fn(async () => { throw new Error("must not invoke"); });
  const app = fixture(t, runner);
  for (const action of ["status", "save", "delete", "restart; id"]) {
    const response = await app.inject({ method: "POST", url: `/api/lifecycle/${encodeURIComponent(action)}` });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "Lifecycle action is not allowlisted", statusCode: 400 });
  }
  assert.equal(runner.mock.callCount(), 0);
});
