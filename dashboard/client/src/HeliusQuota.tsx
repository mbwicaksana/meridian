import { useQuery } from "@tanstack/react-query";
import { api, asRecord, number, text, dateTime } from "./api";
import { Panel } from "./components";

export function HeliusQuota() {
  const query = useQuery({ queryKey: ["/api/helius-usage"], queryFn: () => api("/api/helius-usage"), refetchInterval: 300_000 });
  const usage = asRecord(query.data);
  const limit = usage.creditsLimit;
  const used = usage.creditsUsed;
  const ok = usage.status === "ok" && typeof limit === "number" && Number.isFinite(limit) && limit > 0 &&
    typeof used === "number" && Number.isFinite(used) && used >= 0;
  const percent = ok ? (used / limit) * 100 : 0;
  const visible = Math.min(100, Math.max(0, percent));
  const tone = percent >= 95 ? "critical" : percent >= 80 ? "warning" : "normal";
  return <Panel title="Helius Quota"><div className="helius-quota">
    <div className="helius-quota-head"><span>Helius monthly credits</span><strong>{ok ? `${number(visible, 1)}% used` : query.isLoading ? "Loading…" : usage.status === "not_configured" ? "Not configured" : "Unavailable"}</strong></div>
    {ok ? <>
      <progress className={`helius-quota-bar ${tone}`} max={limit} value={Math.min(used, limit)} aria-label="Helius credits used" aria-valuetext={`${number(percent, 1)}% of monthly plan credits used`} />
      <div className="helius-quota-detail"><span>{number(used, 0)} used / {number(limit, 0)} total (includes prepaid)</span><span>{number(usage.creditsRemaining, 0)} remaining</span></div>
      <small>RPC used {usage.rpcCreditsUsed === null ? "Unavailable" : number(usage.rpcCreditsUsed, 0)} · cycle ends {text(usage.cycleEnd, "Unavailable")} (UTC) · checked {dateTime(usage.checkedAt)}</small>
    </> : !query.isLoading && !query.isError && usage.status !== "not_configured" && <small>{text(usage.reason, "Usage data unavailable")}</small>}
  </div></Panel>;
}
