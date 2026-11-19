import assert from "node:assert/strict";
import fs from "node:fs";
for (const file of ["index.js", "tools/dlmm.js", "tools/executor.js", "base-mint-exposures.js", "user-config.json"]) {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.doesNotMatch(source, /authorizeDailyCap|checkDailyCapEntry|daily_profit_|dailyRealizedProfitCap|reserves_daily_cap/);
}
assert.equal(fs.existsSync(new URL("../daily-realized-profit-cap.js", import.meta.url)), false);
const startup = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
assert.doesNotMatch(startup, /await runPendingCloseRecovery\("startup/);
assert.equal(startup.match(/void runPendingCloseRecovery\("startup/g)?.length, 2);
console.log("Daily cap runtime removal verified");
