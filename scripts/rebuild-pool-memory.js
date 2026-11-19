import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lessonsPath = process.env.MERIDIAN_LESSONS_PATH || path.join(root, "lessons.json");
const destination = process.env.MERIDIAN_POOL_MEMORY_PATH || path.join(root, "pool-memory.json");
const temporary = `${destination}.rebuild-${process.pid}`;

const ledger = JSON.parse(fs.readFileSync(lessonsPath, "utf8"));
if (!Array.isArray(ledger.performance) || !Array.isArray(ledger.performance_pending)) {
  throw new Error("Accounting ledger schema is invalid");
}
if (ledger.performance_pending.length > 0) {
  throw new Error(`Refusing pool-memory rebuild while ${ledger.performance_pending.length} close accounting marker(s) are pending`);
}

fs.writeFileSync(temporary, "{}\n", { mode: 0o600 });
process.env.MERIDIAN_POOL_MEMORY_PATH = temporary;
const { load, recordPoolDeploy } = await import("../pool-memory.js");

try {
  const rows = [...ledger.performance]
    .filter((row) => typeof row?.pool === "string" && row.pool)
    .sort((a, b) => String(a.recorded_at || "").localeCompare(String(b.recorded_at || "")) || String(a.position || "").localeCompare(String(b.position || "")));
  for (const row of rows) {
    recordPoolDeploy(row.pool, {
      ...row,
      closed_at: row.recorded_at,
      fee_earned_pct: Number(row.initial_value_usd) > 0
        ? (Number(row.fees_earned_usd || 0) / Number(row.initial_value_usd)) * 100
        : null,
    });
  }
  const rebuilt = load();
  const deployCount = Object.values(rebuilt).reduce((total, entry) => total + (Array.isArray(entry?.deploys) ? entry.deploys.length : 0), 0);
  if (deployCount !== rows.length) throw new Error(`Pool-memory rebuild count mismatch: expected ${rows.length}, got ${deployCount}`);
  fs.renameSync(temporary, destination);
  console.log(JSON.stringify({ pools: Object.keys(rebuilt).length, deploys: deployCount, destination }, null, 2));
} catch (error) {
  try { fs.rmSync(temporary, { force: true }); } catch { /* best effort cleanup */ }
  throw error;
}
