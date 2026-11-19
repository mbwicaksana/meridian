import { config } from "./config.js";

export const SCREENING_BLACKOUT_POLICY_ID = "SCREENING_BLACKOUT_CONFIG_V2";
export const SCREENING_BLACKOUT_TIMEZONE = config.screeningBlackout.timezone;
export const SCREENING_BLACKOUT_BLOCK_CODE = "screening_blackout_active";
export const SCREENING_BLACKOUT_INVALID_CODE = "screening_blackout_evaluation_invalid";

export function evaluateScreeningBlackout(now = new Date(), settings = config.screeningBlackout) {
  const base = {
    policy_id: SCREENING_BLACKOUT_POLICY_ID,
    enabled: settings.enabled,
    timezone: settings.timezone,
    window_start_local: settings.start,
    window_end_local: settings.end,
    evaluated_at: null, local_day: null, local_time: null, resumes_at: null,
  };
  if (settings.enabled === false) return Object.freeze({ ...base, valid: true, blocked: false, block_code: null });
  const invalid = () => Object.freeze({ ...base, valid: false, blocked: true, block_code: SCREENING_BLACKOUT_INVALID_CODE });
  const epochMs = now instanceof Date ? now.getTime() : typeof now === "number" ? now
    : typeof now === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(now) ? Date.parse(now) : NaN;
  if (!Number.isFinite(epochMs)) return invalid();
  try {
    const formatter = new Intl.DateTimeFormat("en-CA-u-ca-iso8601-nu-latn", {
      timeZone: settings.timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
    });
    const partsFor = ms => Object.fromEntries(formatter.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    const windows = settings.windows ?? [{ start: settings.start, end: settings.end }];
    if (!Array.isArray(windows) || !windows.length || windows.some(w => !w ||
      ![w.start, w.end].every(v => typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) || w.start === w.end)) return invalid();
    const matches = (p, w) => {
      const time = `${p.hour}:${p.minute}`;
      return w.start < w.end ? time >= w.start && time < w.end
        : time >= w.start || time < w.end;
    };
    const inside = p => windows.some(w => matches(p, w));
    const parts = partsFor(epochMs);
    const activeWindow = windows.find(w => matches(parts, w));
    base.windows = windows;
    if (activeWindow) {
      base.window_start_local = activeWindow.start;
      base.window_end_local = activeWindow.end;
    }
    const blocked = inside(parts);
    let resume = null;
    if (blocked) {
      // Walk actual UTC minutes so overnight windows and DST transitions agree
      // with the same local-time predicate used to authorize entry.
      for (let ms = Math.floor(epochMs / 60000) * 60000 + 60000; ms <= epochMs + 48 * 3600000; ms += 60000) {
        if (!inside(partsFor(ms))) { resume = new Date(ms).toISOString(); break; }
      }
      if (!resume) return invalid();
    }
    return Object.freeze({ ...base, valid: true, blocked,
      block_code: blocked ? SCREENING_BLACKOUT_BLOCK_CODE : null,
      evaluated_at: new Date(epochMs).toISOString(),
      local_day: `${parts.year}-${parts.month}-${parts.day}`,
      local_time: `${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}`,
      resumes_at: resume,
    });
  } catch { return invalid(); }
}

export function toScreeningBlackoutBlock(decision) {
  if (decision?.valid === true && decision.blocked !== true) return null;
  const blockCode = decision?.block_code === SCREENING_BLACKOUT_BLOCK_CODE
    ? SCREENING_BLACKOUT_BLOCK_CODE : SCREENING_BLACKOUT_INVALID_CODE;
  return { success: false, blocked: true, block_code: blockCode,
    reason: blockCode === SCREENING_BLACKOUT_BLOCK_CODE
      ? `Screening blackout active from ${decision.window_start_local} to ${decision.window_end_local} ${decision.timezone}`
      : "Screening blackout authorization unavailable",
  };
}

export function filterBlackoutEntryTools(toolDefinitions, blockedToolNames, now = new Date()) {
  if (!Array.isArray(toolDefinitions) || !(blockedToolNames instanceof Set)) return [];
  if (!evaluateScreeningBlackout(now).blocked) return toolDefinitions;
  return toolDefinitions.filter((tool) => !blockedToolNames.has(tool?.function?.name));
}
