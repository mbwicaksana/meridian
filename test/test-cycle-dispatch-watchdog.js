import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "index.js"), "utf8");

assert.match(source, /dispatchHeartbeat = \{[\s\S]*management: performance\.now\(\),[\s\S]*screening: performance\.now\(\)/);
assert.match(source, /const mgmtTask = cron\.schedule\([\s\S]*dispatchManagement\(\)/);
assert.match(source, /const screenTask = cron\.schedule\([\s\S]*dispatchScreening\(\)/);
assert.match(source, /managementIntervalMs \* 2/);
assert.match(source, /screeningIntervalMs \* 2/);
assert.match(source, /Management scheduler silent[\s\S]*dispatchManagement\(\)/);
assert.match(source, /dispatchScreening\("scheduler_watchdog"\)/);
assert.match(source, /_cycleDispatchWatchdogInterval = cycleDispatchWatchdogInterval/);
assert.match(source, /clearInterval\(_cronTasks\._cycleDispatchWatchdogInterval\)/);

console.log("cycle dispatch watchdog tests passed");
