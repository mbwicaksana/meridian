export type RecordValue = Record<string, unknown>;

export class ApiError extends Error {
  status: number;
  details: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

async function parseResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const payload = await parseResponse(response);
  if (!response.ok) {
    const body = asRecord(payload);
    throw new ApiError(String(body.message ?? body.error ?? `Request failed (${response.status})`), response.status, payload);
  }
  const envelope = asRecord(payload);
  return (Object.prototype.hasOwnProperty.call(envelope, "data") ? envelope.data : payload) as T;
}

export function asRecord(value: unknown): RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

export function asRows(value: unknown, keys: string[] = []): RecordValue[] {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === "object") as RecordValue[];
  const record = asRecord(value);
  for (const key of [...keys, "items", "results", "rows"]) {
    if (Array.isArray(record[key])) return record[key] as RecordValue[];
    const keyed = asRecord(record[key]);
    if (Object.keys(keyed).length) {
      return Object.entries(keyed).map(([id, item]) => ({ id, ...asRecord(item) }));
    }
  }
  return [];
}

export function queryString(values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => {
    if (value !== undefined && value !== "") params.set(key, String(value));
  });
  const result = params.toString();
  return result ? `?${result}` : "";
}

export function text(value: unknown, fallback = "—") {
  return value === null || value === undefined || value === "" ? fallback : String(value);
}

export function number(value: unknown, digits = 2) {
  const parsed = numeric(value);
  return Number.isFinite(parsed) ? parsed.toLocaleString(undefined, { maximumFractionDigits: digits }) : "—";
}

export function usd(value: unknown) {
  const parsed = numeric(value);
  return Number.isFinite(parsed) ? parsed.toLocaleString(undefined, { style: "currency", currency: "USD" }) : "—";
}

export function pct(value: unknown) {
  const parsed = numeric(value);
  return Number.isFinite(parsed) ? `${parsed > 0 ? "+" : ""}${parsed.toFixed(2)}%` : "—";
}

/**
 * v2.4.0 formatters.
 *
 * The audit found unitless quantities rendered with a percent sign. A normalized
 * kNN weight of 0.0591 was displayed as "+5.91%" under a header labelled
 * "Weight", and `continuation_rate` carried a signed `+` prefix implying a
 * return. Prices were either capped at 10 decimals, destroying roughly four
 * significant figures on small-cap pools, or passed through raw as
 * `1.3638706793716e-5`.
 */

/** A unitless share in [0,1], rendered as a decimal rather than a percentage. */
export function share(value: unknown, digits = 3) {
  const parsed = numeric(value);
  return Number.isFinite(parsed) ? parsed.toFixed(digits) : "—";
}

/** A rate expressed as a percentage, without a signed prefix implying a return. */
export function ratePct(value: unknown, digits = 3) {
  const parsed = numeric(value);
  return Number.isFinite(parsed) ? `${(parsed * 100).toFixed(digits)}%` : "—";
}

/** A difference in percentage points, labelled distinctly from a return. */
export function points(value: unknown, digits = 2) {
  const parsed = numeric(value);
  return Number.isFinite(parsed) ? `${parsed > 0 ? "+" : ""}${parsed.toFixed(digits)} pp` : "—";
}

/** A price rendered with significant digits appropriate to its magnitude. */
export function price(value: unknown, significant = 6) {
  const parsed = numeric(value);
  if (!Number.isFinite(parsed)) return "—";
  if (parsed === 0) return "0";
  const magnitude = Math.floor(Math.log10(Math.abs(parsed)));
  const digits = Math.min(Math.max(significant - 1 - magnitude, 0), 20);
  return parsed.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

/** A duration in milliseconds, rendered at human scale. */
export function duration(value: unknown) {
  const parsed = numeric(value);
  if (!Number.isFinite(parsed)) return "—";
  const ms = Math.abs(parsed);
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/** Humanize a machine reason code while keeping the raw value recoverable. */
export function humanizeCode(value: unknown) {
  if (value === null || value === undefined || value === "") return "—";
  return String(value).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^./, (character) => character.toUpperCase());
}

/** Humanize a list of reason codes. */
export function humanizeCodes(value: unknown) {
  if (!Array.isArray(value) || !value.length) return "—";
  return value.map((item) => humanizeCode(item)).join(" · ");
}

/** Render a numeric interval as a bounded range. */
export function range(value: unknown, format: (input: unknown) => string = usd) {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [low, high] = value;
  if (!Number.isFinite(numeric(low)) || !Number.isFinite(numeric(high))) return null;
  return `${format(low)} to ${format(high)}`;
}

export function dateTime(value: unknown) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(String(value));
  return Number.isNaN(date.valueOf()) ? text(value) : date.toLocaleString("en-GB", {
    timeZone: "Asia/Jakarta", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).replaceAll(".", ":") + " WIB";
}

export function timeOnly(value: unknown) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(String(value));
  return Number.isNaN(date.valueOf()) ? "—" : date.toLocaleTimeString("en-GB", {
    timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }) + " WIB";
}

/** Missing values and booleans are not numeric evidence. Explicit zero is. */
export function numeric(value: unknown): number {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) ? Number(value) : Number.NaN;
}
