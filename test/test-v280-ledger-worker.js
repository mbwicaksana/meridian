import { loadLessons } from "./test-v280-ledger-helper.js";

const [file, index, mode] = process.argv.slice(2);
if (mode === "fail") process.exit(1);
const lessons = loadLessons(file);
const result = lessons.beginPerformancePending(`position-${Number(index) + 10}`, `attempt-${Number(index) + 10}`, "2026-07-25T00:00:00.000Z");
if (!result.success || result.created !== true) throw new Error(JSON.stringify(result));
