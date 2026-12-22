import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const walletDate = (now) => new Date(now + 7 * 3600000).toISOString().slice(0, 10);
export const WALLET_CALENDAR_FILE = new URL('./wallet-snapshots.json', import.meta.url);

// The latest successful observation is the anchor, not the report date, a
// pending retry, an adjusted daily delta or another wallet's balance.
export function readWalletBaseline(wallet, now = Date.now(), file = WALLET_CALENDAR_FILE, asOf = now) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!wallet || !Number.isFinite(now) || !Number.isFinite(asOf) || asOf>now || data?.version !== 1 || !Array.isArray(data.days)) return null;
    let latest;
    for (const day of data.days) {
      if (day?.status !== 'captured' || day.wallet !== wallet) continue;
      const at = Date.parse(day.captured_at);
      if (!Number.isSafeInteger(at) || at <= 0 || at > now || new Date(at).toISOString() !== day.captured_at) return null;
      if (at > asOf) continue;
      if (latest?.at === at && latest.lamports !== day.lamports) return null;
      if (!latest || at > latest.at) latest = { at, captured_at:day.captured_at, lamports:day.lamports, wallet };
    }
    return Number.isSafeInteger(latest?.lamports) && latest.lamports >= 0 ? Object.freeze(latest) : null;
  } catch { return null; }
}

export function fixedSlotSettings(raw = {enabled:false}) {
  if (!raw || typeof raw.enabled !== 'boolean' || (raw.baseline !== undefined && raw.baseline !== 'wallet_calendar') ||
      Object.keys(raw).some(k=>!['enabled','baseline'].includes(k))) throw Error('Invalid fixedSlotAllocation');
  return {enabled:raw.enabled,baseline:'wallet_calendar'};
}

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
      const time = now(), today = walletDate(time);
      if (today < "2026-11-04") return;
      const data = load();
      // Resume the last unfinished report even across midnight or a restart.
      // Never reopen historical gaps or create a second report from one balance.
      let day = data.days.at(-1);
      if (!day?.report_date || !['checking', 'open_positions', 'unavailable'].includes(day.status)) {
        const start = Date.parse(`${today}T21:00:00+07:00`);
        if (time < start || data.days.some(d => d.report_date === today || Date.parse(d.captured_at) >= start)) return;
        day = { date: today, report_date: today };
        data.days.push(day);
      }
      if (day.next_attempt_at && time < Date.parse(day.next_attempt_at)) return;
      day.last_attempt_at = new Date(time).toISOString();
      day.next_attempt_at = new Date(time + 600000).toISOString();
      day.status = "checking";
      save(data);
      try {
        const result = await observe();
        const capturedAt = now();
        if (result.status !== "ready") day.status = result.status;
        else if (!result.wallet || !Number.isSafeInteger(result.lamports) || result.lamports < 0) day.status = "unavailable";
        else {
          const previous = [...data.days].reverse().find((d) => d.status === "captured" && d.wallet === result.wallet);
          const initial = data.days.find((d) => d.status === "captured" && d.wallet === result.wallet);
          Object.assign(day, { date: walletDate(capturedAt), status: "captured", wallet: result.wallet, lamports: result.lamports,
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
