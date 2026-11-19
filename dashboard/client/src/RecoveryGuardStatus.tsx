import { asRecord, type RecordValue } from "./api";
import { StatusBadge } from "./components";

export function RecoveryGuardStatus({ position }: { position: RecordValue }) {
  const guard = asRecord(position.recovery_guard);
  const at = typeof guard.observed_at === "string" ? Date.parse(guard.observed_at) : NaN;
  if (!Number.isFinite(at) || Date.now() - at > 60_000) return <span>Recovery Guard · Runtime unavailable</span>;
  const active = guard.mode === "enforce" && guard.armed === true;
  return <StatusBadge value={active ? "LIVE: ACTIVE" : "LIVE: INACTIVE"} />;
}
