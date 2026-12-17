const DEFER_CODES = new Set([
  "deferred_rate_limit", "deferred_deadline", "deferred_cancelled",
  "deferred_queue_full", "deferred_superseded", "deferred_unavailable",
  "deferred_generation_expired",
  "gmgn_admission_queue_full", "gmgn_admission_deadline", "gmgn_admission_cancelled",
  "gmgn_admission_busy", "gmgn_admission_state", "gmgn_auth_blocked",
]);
const COOLDOWN_SOURCES = new Set([
  "retry_after_seconds", "retry_after_date", "x_ratelimit_reset", "body_reset_at",
  "local_fallback", "probe_backoff", "operator_review",
  "retry_after", "rate_limit_reset", "recovery_probe",
]);

export function isGmgnDeferred(error) {
  return error?.gmgnRateLimited === true || DEFER_CODES.has(error?.code);
}

// Only allowlisted fields reach CLI/Telegram; never echo a provider's message.
export function gmgnDeferredStatus(error) {
  if (!isGmgnDeferred(error)) return null;
  const rateLimited = error.gmgnRateLimited === true || error.code === "deferred_rate_limit";
  const retry = typeof error.retry_at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(error.retry_at)
    ? Date.parse(error.retry_at) : NaN;
  const validRetry = Number.isFinite(retry) && new Date(retry).toISOString().replace(".000Z", "Z") === error.retry_at.replace(".000Z", "Z");
  const source = COOLDOWN_SOURCES.has(error.cooldown_source) ? error.cooldown_source : "unknown";
  const counts = {};
  for (const [key, value] of Object.entries(error.coverage?.stage_counts || error.gmgnCoverage?.stage_counts || error.stage_counts || {})) {
    if (/^(ranked|selected|completed|pending|s[1-9]|stage[1-9]|stage[1-9]_pass)$/.test(key) && Number.isSafeInteger(value) && value >= 0) counts[key] = value;
  }
  const coverage = { status: "incomplete", stage_counts: counts };
  const inputCoverage = error.coverage || error.gmgnCoverage;
  if (inputCoverage?.discovery_status === "complete") coverage.discovery_status = "complete";
  for (const key of ["generation", "supersedes", "requested_limit", "total", "cohort_count", "pending_count"]) {
    const value = inputCoverage?.[key];
    if (Number.isSafeInteger(value) && value >= 0) coverage[key] = value;
  }
  return {
    success: false, blocked: true, status: "deferred",
    code: rateLimited ? "deferred_rate_limit" : error.code,
    block_code: rateLimited ? "deferred_rate_limit" : error.code,
    gmgnRateLimited: rateLimited,
    retry_at: validRetry ? new Date(retry).toISOString() : null,
    cooldown_source: source,
    coverage,
  };
}

export function formatGmgnScreeningStatus(error) {
  const status = gmgnDeferredStatus(error);
  if (!status) return null;
  if (status.code === "gmgn_auth_blocked") return [
    "Screening diblokir: autentikasi GMGN ditolak (auth blocked).",
    "Periksa atau ganti GMGN API key; restart saja tidak memulihkan kredensial yang ditolak.",
    "Entry ditunda sampai autentikasi valid dan status auth dipulihkan. Posisi terbuka tetap dikelola.",
  ].join("\n");
  if (status.code === "deferred_generation_expired") return [
    "Screening ditunda: generasi evaluasi kandidat telah kedaluwarsa atau waktunya tidak valid.",
    "Validasi ulang penuh diperlukan; batas 60 detik dihitung sejak evaluasi selesai, bukan waktu permintaan data.",
    "Entry belum diizinkan. Tidak ada pengurangan kandidat atau perpanjangan batas waktu.",
  ].join("\n");
  const lines = [status.gmgnRateLimited
    ? "Screening ditunda: GMGN sedang membatasi akses."
    : "Screening ditunda: pemeriksaan GMGN belum dapat diselesaikan."];
  const reasons = {
    deferred_rate_limit: "Batas permintaan atau masa tunggu dari penyedia",
    deferred_deadline: "Batas waktu pemeriksaan tercapai",
    gmgn_admission_deadline: "Batas waktu antrean akses tercapai",
    deferred_cancelled: "Pemeriksaan dibatalkan",
    gmgn_admission_cancelled: "Permintaan akses dibatalkan",
    deferred_queue_full: "Antrean pemeriksaan penuh",
    gmgn_admission_queue_full: "Antrean akses penuh",
    deferred_superseded: "Pemeriksaan digantikan generasi yang lebih baru",
    deferred_unavailable: "Data atau layanan belum tersedia; penyebab lebih rinci belum terverifikasi",
    gmgn_admission_busy: "Jalur akses sedang digunakan",
    gmgn_admission_state: "Status akses belum dapat diverifikasi",
  };
  if (Object.hasOwn(reasons, status.code)) lines.push(`Alasan: ${reasons[status.code]} [${status.code}].`);
  if (status.retry_at) {
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jakarta", day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).format(new Date(status.retry_at));
    const source = ["retry_after", "rate_limit_reset", "retry_after_seconds", "retry_after_date", "x_ratelimit_reset", "body_reset_at"].includes(status.cooldown_source)
      ? "waktu dari GMGN" : status.cooldown_source === "unknown" ? "sumber waktu belum terverifikasi" : "perkiraan lokal";
    lines.push(`Percobaan berikutnya paling cepat ${time} WIB (${source}); bukan jadwal pasti siklus.`);
  } else {
    lines.push("Waktu percobaan berikutnya belum terverifikasi.");
  }
  lines.push("Kandidat tidak dikurangi; pemeriksaan belum lengkap.");
  return lines.join("\n");
}
