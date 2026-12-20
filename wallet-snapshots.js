import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const walletDate = (now) => new Date(now + 7 * 3600000).toISOString().slice(0, 10);
export function createWalletSnapshots({ file, observe, now = Date.now }) {
  if (file instanceof URL) file = fileURLToPath(file);
  let busy = false;
  const load = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, days: [] };
  const save = (data) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const time = now(), date = walletDate(time);
      if (date < "2026-11-04" || time < Date.parse(`${date}T22:00:00+07:00`)) return;
      const data = load();
      // Legacy morning captures report the previous day. The first evening
      // capture can share their WIB capture date, but not their report date.
      let day = data.days.find((d) => d.report_date === date);
      if (day?.status === "captured" || (day?.next_attempt_at && time < Date.parse(day.next_attempt_at))) return;
      if (!day) { day = { date, report_date: date }; data.days.push(day); }
      day.last_attempt_at = new Date(time).toISOString();
      day.next_attempt_at = new Date(time + 600000).toISOString();
      day.status = "checking";
      save(data);
      try {
        const result = await observe();
        const capturedAt = now();
        if (result.status !== "ready") day.status = result.status;
        else if (!result.wallet || !Number.isSafeInteger(result.lamports) || result.lamports < 0) day.status = "unavailable";
        else if (walletDate(capturedAt) !== date) day.status = "missed";
        else {
          const previous = [...data.days].reverse().find((d) => d.status === "captured" && d.wallet === result.wallet);
          const initial = data.days.find((d) => d.status === "captured" && d.wallet === result.wallet);
          Object.assign(day, { status: "captured", wallet: result.wallet, lamports: result.lamports,
            captured_at: new Date(capturedAt).toISOString(), next_attempt_at: null,
            previous_date: previous?.date ?? null,
            previous_captured_at: previous?.captured_at ?? null,
            delta_lamports: previous ? result.lamports - previous.lamports : null,
            delta_pct: previous?.lamports > 0 ? (result.lamports - previous.lamports) / previous.lamports * 100 : null,
            cumulative_lamports: initial ? result.lamports - initial.lamports : 0 });
        }
      } catch { day.status = "unavailable"; }
      save(data);
    } finally { busy = false; }
  };
}
