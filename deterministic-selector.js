import { createHash } from "node:crypto";
import { feePriority, feeWithinBounds, poolEntryBlock } from "./pool-entry-policy.js";
import { volumeBlock } from './volume-shadow.js';
import { tokenEntryBlock } from './token-entry-risk.js';

export const SELECTOR_POLICY = "DETERMINISTIC_ENTRY_V2";
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
const finite = v => (typeof v === "number" || typeof v === "string" && v.trim() !== "") && Number.isFinite(Number(v)) && Number(v) >= 0;
const address = v => typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);

// Pure recommendation only. No transport, executor, persistence or config writes.
export function selectDeterministicCandidate({ candidates, settings, opportunity = null }) {
  const screening = settings?.screening;
  const rejected = [], ranked = [];
  const counts = new Map();
  for (const p of candidates) counts.set(p.pool, (counts.get(p.pool) ?? 0) + 1);
  for (const p of candidates) {
    const pool = p.pool, mint = p.base?.mint;
    const values = { fee: p.fee_active_tvl_ratio, volume: p.volume_window ?? p.volume, organic: p.organic_score ?? p.base?.organic_score };
    const invalid = Object.keys(values).filter(k => !finite(values[k]));
    const reason = !address(pool) || !address(mint) ? "invalid_identity" : counts.get(pool) > 1 ? "duplicate_pool"
      : invalid.length ? `missing_or_invalid_${invalid.join("_")}` : Number(values.organic) > 100 ? "invalid_organic"
      : !feeWithinBounds(values.fee, screening) ? "fee_active_tvl_out_of_bounds" : poolEntryBlock(p, screening)?.block_code
        ?? tokenEntryBlock(screening ?? {}, settings?.gmgn, p.price_vs_ath_pct, p)?.block_code
        ?? (screening?.volumeRatioLiveEnabled ? volumeBlock(p.volume_observation ?? {}, screening.volumeRatioPolicy)?.block_code : null);
    if (reason) { rejected.push({ pool: typeof pool === "string" ? pool : null, reason }); continue; }
    ranked.push({ pool, mint, fee: Number(values.fee), volume: Number(values.volume), organic: Number(values.organic) });
  }
  ranked.sort((a, b) => feePriority(b.fee, screening) - feePriority(a.fee, screening)
    || b.fee - a.fee || b.volume - a.volume || b.organic - a.organic || (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
  let selected = ranked[0] ?? null;
  if (opportunity) selected = ranked.find(p => p.pool === opportunity.candidate_pool && p.mint === opportunity.candidate_base_mint) ?? null;
  rejected.sort((a, b) => String(a.pool).localeCompare(String(b.pool)) || a.reason.localeCompare(b.reason));
  return { policy: SELECTOR_POLICY, mode: "live", config_revision: createHash("sha256").update(JSON.stringify(canonical(settings))).digest("hex"),
    selected_pool: selected?.pool ?? null, ranked, rejected,
    status: selected ? "recommended" : opportunity ? "exact_candidate_unavailable" : "no_candidate",
    executable: false };
}
