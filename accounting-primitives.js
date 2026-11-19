// Shared accounting validation; independent of entry authorization.
const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;
function utcEpoch(year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}
export function parseRfc3339(value) {
  if (typeof value !== "string") return null;
  const match = RFC3339_PATTERN.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const millisecond = Number((match[7] || "").padEnd(3, "0").slice(0, 3));
  const offsetHour = Number(match[10] || 0);
  const offsetMinute = Number(match[11] || 0);
  if (year < 1 || month < 1 || month > 12 || day < 1 ||
      day > new Date(utcEpoch(year, month + 1, 0)).getUTCDate() ||
      hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const offsetSign = match[9] === "-" ? -1 : 1;
  const epochMs = utcEpoch(year, month, day, hour, minute, second, millisecond)
    - offsetSign * ((offsetHour * 60) + offsetMinute) * 60_000;
  return Number.isFinite(epochMs) ? epochMs : null;
}
export function usdToExactCents(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const scaled = value * 100;
  const cents = Math.round(scaled);
  if (!Number.isSafeInteger(cents) || Math.abs(scaled - cents) > 1e-9) return null;
  return cents;
}
