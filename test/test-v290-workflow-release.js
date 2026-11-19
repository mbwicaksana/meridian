// Run only through scripts/run-isolated-tests.cjs. No live provider or PM2 calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

assert.equal(process.cwd(), "/work");
const checks = [
  ["workflow", ["node", "--experimental-vm-modules", "--test", "test/test-v290-workflow-discovery.js", "test/test-v290-workflow-entry.js"]],
  ["full-root", ["npm", "test"]],
  ["release-regression", ["npm", "run", "test:v280"]],
  ["dashboard", ["npm", "--prefix", "dashboard", "test"]],
  ["typecheck", ["npm", "--prefix", "dashboard", "run", "typecheck"]],
  ["build", ["npm", "--prefix", "dashboard", "run", "build"]],
];
let failed = false;
for (const [name, command] of checks) {
  const started = Date.now();
  const result = spawnSync(command[0], command.slice(1), { encoding: "utf8", timeout: 600000, maxBuffer: 32 * 1024 * 1024 });
  console.log(JSON.stringify({ check: name, exit: result.status, signal: result.signal, duration_ms: Date.now() - started }));
  if (result.status !== 0) {
    failed = true;
    console.log(result.stdout);
    console.error(result.stderr);
  }
}
process.exitCode = failed ? 1 : 0;
