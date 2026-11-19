import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { LifecycleController, type CommandRunner, type LifecycleAction } from "../src/lifecycle.js";
import type { RuntimeStatus } from "../src/status.js";

const runtime: RuntimeStatus = { running: true, pid: 1234, source: "pm2", state: "online", managed: true,
  restarts: 2, started_at: 1_767_225_600_000, warning: null };
const actions = ["start", "stop", "restart"] as const;

function fixture(t: TestContext, enabled: boolean, runner: CommandRunner) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new LifecycleController(enabled, root, "/nonexistent/pm2", runner);
}

test("disabled lifecycle rejects every mutation without invoking the runner", async (t) => {
  const runner = t.mock.fn(async () => { throw new Error("must not invoke"); });
  const controller = fixture(t, false, runner);
  assert.deepEqual(controller.status(), { enabled: false, configured: true, provider: "pm2", reason: "Lifecycle control is disabled." });
  for (const action of actions) await assert.rejects(controller.execute(action), { statusCode: 403 });
  assert.equal(runner.mock.callCount(), 0);
});

test("execute accepts only the lifecycle action allowlist", async (t) => {
  const runner = t.mock.fn(async () => { throw new Error("must not invoke"); });
  const controller = fixture(t, true, runner);
  for (const action of ["status", "save", "delete", "start meridian", "restart; id", "", "START"]) {
    await assert.rejects(controller.execute(action as LifecycleAction), { statusCode: 400 });
  }
  assert.equal(runner.mock.callCount(), 0);
  assert.equal(controller.status().reason, null);
});

test("runtime routes status even when controls are disabled; actions return the runner DTO", async (t) => {
  const runner = t.mock.fn(async (action: Parameters<CommandRunner>[0]) => action === "status" ? runtime : { action, runtime });
  const controller = fixture(t, true, runner);
  assert.deepEqual(controller.status(), { enabled: true, configured: true, provider: "pm2", reason: null });
  assert.deepEqual(await controller.runtime(), runtime);
  for (const action of actions) assert.deepEqual(await controller.execute(action), { action, runtime });
  assert.deepEqual(await fixture(t, false, runner).runtime(), runtime);
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments), [["status"], ["start"], ["stop"], ["restart"], ["status"]]);
});

test("concurrent mutations return 409 while status remains readable", async (t) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const runner = t.mock.fn(async (action: Parameters<CommandRunner>[0]) => {
    if (action === "status") return runtime;
    await pending;
    return { action, runtime };
  });
  const controller = fixture(t, true, runner);
  const operation = controller.execute("start");
  try {
    assert.equal(controller.status().reason, "A lifecycle operation is in progress.");
    for (const action of actions) await assert.rejects(controller.execute(action), { statusCode: 409 });
    assert.deepEqual(await controller.runtime(), runtime);
    assert.deepEqual(runner.mock.calls.map((call) => call.arguments), [["start"], ["status"]]);
  } finally { release(); }
  assert.deepEqual(await operation, { action: "start", runtime });
  assert.equal(controller.status().reason, null);
  assert.deepEqual(await controller.execute("stop"), { action: "stop", runtime });
});

test("busy clears after a failed mutation and the next mutation can run", async (t) => {
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_resolve, reject) => { fail = reject; });
  const failure = Object.assign(new Error("synthetic PM2 failure"), { statusCode: 503 });
  const runner = t.mock.fn(async (action: Parameters<CommandRunner>[0]) => action === "restart" ? pending : { action, runtime });
  const controller = fixture(t, true, runner);
  const operation = assert.rejects(controller.execute("restart"), (error) => error === failure);
  try {
    await assert.rejects(controller.execute("stop"), { statusCode: 409 });
    assert.equal(runner.mock.callCount(), 1);
  } finally { fail(failure); }
  await operation;
  assert.equal(controller.status().reason, null);
  assert.deepEqual(await controller.execute("start"), { action: "start", runtime });
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments), [["restart"], ["start"]]);
});

test("unavailable status fails closed with a generic DTO and can recover", async (t) => {
  const runner = t.mock.fn(async () => runtime);
  runner.mock.mockImplementationOnce(async () => { throw new Error("SYNTHETIC_PM2_SECRET /private/registry.json"); });
  const controller = fixture(t, true, runner);
  assert.deepEqual(await controller.runtime(), { running: null, pid: null, source: "pm2", state: "unknown", managed: false,
    restarts: null, started_at: null, warning: "PM2 runtime status is unavailable; controls are disabled." });
  assert.deepEqual(await controller.runtime(), runtime);
  assert.equal(controller.status().reason, null);
  assert.deepEqual(runner.mock.calls.map((call) => call.arguments), [["status"], ["status"]]);
});
