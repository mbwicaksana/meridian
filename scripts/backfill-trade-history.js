import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const lessonsPath = process.env.MERIDIAN_LESSONS_PATH || path.join(root, "lessons.json");
const args = new Set(process.argv.slice(2));

let ledger;
try {
  ledger = JSON.parse(fs.readFileSync(lessonsPath, "utf8"));
} catch (error) {
  console.error(`Cannot read accounting ledger: ${error.message}`);
  process.exit(1);
}

if (!ledger || !Array.isArray(ledger.performance) || !Array.isArray(ledger.performance_pending)) {
  console.error("Accounting ledger schema is invalid");
  process.exit(1);
}

const { backfillTradeHistory, rebuildTradeHistoryViews, TRADE_HISTORY_PATH } = await import("../trade-history.js");

try {
  if (args.has("--rebuild")) {
    const result = rebuildTradeHistoryViews();
    console.log(JSON.stringify({ mode: "rebuild", path: TRADE_HISTORY_PATH, ...result }, null, 2));
  } else {
    const write = args.has("--write");
    if (write && ledger.performance_pending.length > 0) {
      throw new Error(`Refusing backfill while ${ledger.performance_pending.length} close accounting marker(s) are pending`);
    }
    const result = backfillTradeHistory(ledger.performance, { write });
    console.log(JSON.stringify({ mode: write ? "write" : "dry_run", path: TRADE_HISTORY_PATH, ...result }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
