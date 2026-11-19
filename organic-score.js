// Base-token organic policy: validate raw evidence before rounding upward.
export function ceilOrganicScore(raw) {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? Math.ceil(value) : null;
}
