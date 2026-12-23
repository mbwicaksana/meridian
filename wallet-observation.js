import { assertCompletePositionScan } from './portfolio-report.js';

const validLamports = n => Number.isSafeInteger(n) && n >= 0;

// A balance is usable only between two independent empty scans. Do not hold
// the wallet writer during RPC reads: exits always have priority.
export async function observeFlatWallet({ getWallet, scan, readBalance, reservations, tracked, busy,
  writeRevision, pendingClose, now = Date.now }) {
  const unavailable = { status:'unavailable' };
  const started = now(), wallet = getWallet(), revision = writeRevision();
  const current = () => !busy() && getWallet() === wallet && writeRevision() === revision &&
    now() >= started && now() - started <= 30_000;
  if (!wallet || !current()) return unavailable;
  const verify = (result, since) => {
    assertCompletePositionScan(result, wallet, now());
    const observed = Date.parse(result.source_observed_at ?? result.observed_at);
    if (!current() || result.source !== 'rpc' || !result.scan_id || result.protection_only || result.reconciliation_pending ||
        observed < since || observed > now()) return unavailable;
    if (result.positions.length) return { status:'open_positions' };
    if (tracked(wallet).length || pendingClose()) return unavailable;
    const summary = reservations(wallet);
    if (summary.wallet !== wallet || summary.migration_status !== 'complete' || summary.attempts.length || summary.reserved_lamports !== 0 ||
        summary.reserved_position_slots !== 0 || !Number.isSafeInteger(summary.revision)) return unavailable;
    return { revision:summary.revision };
  };
  const before = await scan();
  const first = verify(before, started);
  if (first.status) return first;
  const balance = await readBalance(wallet);
  const captured = now(), slot = balance?.context?.slot;
  if (!current() || !validLamports(balance?.value) || !Number.isSafeInteger(slot) || slot <= 0) return unavailable;
  const after = await scan();
  const second = verify(after, captured);
  if (second.status) return second;
  if (first.revision !== second.revision || !current() || before.scan_id === after.scan_id) return unavailable;
  return { status:'ready', wallet, lamports:balance.value, slot, captured_at:new Date(captured).toISOString() };
}
