import assert from "node:assert/strict";
import test from "node:test";
import { redact, redactText, resolveInside } from "../src/security.js";

test("redact removes sensitive fields recursively without mutating input", () => {
  const input = { rpcUrl: "https://rpc.example/?api-key=secret", nested: { telegramBotToken: "abc", safe: "visible" }, list: [{ password: "pw" }] };
  const output = redact(input);
  assert.equal(output.rpcUrl, "[REDACTED]");
  assert.equal(output.nested.telegramBotToken, "[REDACTED]");
  assert.equal(output.nested.safe, "visible");
  assert.equal(output.list[0].password, "[REDACTED]");
  assert.equal(input.rpcUrl, "https://rpc.example/?api-key=secret");
});

test("redactText removes URL credentials and common token forms", () => {
  assert.equal(redactText("https://user:pass@example.test hm_1234567890"), "https://[REDACTED]@example.test [REDACTED]");
});

test("redact preserves shared references and still catches true cycles", () => {
  // v2.4.0 regression: a single traversal-wide visited set falsely reported
  // shared, acyclic references as [CIRCULAR]. Cycle detection must track only
  // the current ancestor path.
  const shared = { status: "calibrated", sample_count: 627 };
  const shape = redact({ estimate: { basis_calibration: shared }, provenance: { basis_calibration: shared } });
  assert.deepEqual(shape.estimate.basis_calibration, shared);
  assert.deepEqual(shape.provenance.basis_calibration, shared);

  const repeated = { value: 1 };
  assert.deepEqual(redact([repeated, repeated, repeated]), [{ value: 1 }, { value: 1 }, { value: 1 }]);

  const selfCycle: Record<string, unknown> = { name: "root" };
  selfCycle.self = selfCycle;
  assert.deepEqual(redact(selfCycle), { name: "root", self: "[CIRCULAR]" });

  const arrayCycle: unknown[] = [1];
  arrayCycle.push(arrayCycle);
  assert.deepEqual(redact(arrayCycle), [1, "[CIRCULAR]"]);

  const nested: { l1: { l2: Record<string, unknown> } } = { l1: { l2: {} } };
  nested.l1.l2.back = nested.l1;
  assert.deepEqual(redact(nested), { l1: { l2: { back: "[CIRCULAR]" } } });
});

test("resolveInside rejects traversal and absolute paths", () => {
  assert.equal(resolveInside("/tmp/root", "nested/file.json"), "/tmp/root/nested/file.json");
  assert.throws(() => resolveInside("/tmp/root", "../secret"));
  assert.throws(() => resolveInside("/tmp/root", "/etc/passwd"));
});
