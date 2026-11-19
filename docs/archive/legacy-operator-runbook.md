# Archived operator runbook — legacy v2.3.6

> HISTORICAL ONLY. Supervisor, sizing and credentials below are obsolete.
> Use [current documentation](../README.md) for installation and operations.

Versi `dlmm-agent`: **2.3.6**. Dokumen ini mempertahankan kontrak safety,
age-aware sizing, exposure integrity, dan positive-exit authority yang aktif.

## 1. Operasi Harian

Jalankan dari direktori proyek agar semua path relatif non-ledger tetap konsisten:

```bash
npm start
```

Dry run:

```bash
npm run dev
# ekuivalen dengan DRY_RUN=true node index.js
```

Hanya nilai `DRY_RUN=true` yang mengaktifkan dry run. Dry run tidak mengirim
transaksi on-chain, tetapi **bukan bypass** untuk guard entry.

Pemeriksaan rutin:

```bash
npm test
npm run test:smoke
# jika run-meridian.sh memang supervisor yang dipilih:
./run-meridian.sh status
```

Jalankan hanya **satu supervisor/runtime** Meridian. Dua tmux, watchdog, service,
atau CLI penulis yang aktif bersamaan dapat menggandakan orkestrasi; lock ledger
hanya menserialkan accounting, bukan semua aksi runtime. PID/status dari
`run-meridian.sh` tidak mewakili runtime yang dimulai terpisah melalui tmux; cek
supervisor yang benar-benar dipakai dan jangan jalankan keduanya. Jangan menaruh
PID aktif, private key, token, credential RPC, atau secret lain di tiket dan
dokumentasi.

**Installed deployment note, verified 2026-08-06:** agent Meridian dimiliki user
service `meridian.service`. Tombol lifecycle dashboard menargetkan unit yang sama.
Jangan menjalankan Meridian paralel melalui tmux, npm, cron, atau supervisor lain.

## 2. Flexible Remaining-Slots Sizing v2.3.4

Default deploy autonomous, `/deploy <n>`, dan REPL tidak memakai amount statis
dari startup. Boundary DLMM menghitung ulang target dari wallet dan posisi fresh:

```text
deployable free SOL = max(0, free SOL - 0.1)
active positions = posisi open definitif + live reserved slots
divisor = maxPositions - active positions
canonical = floor(min(deployable free SOL / divisor, 10) * 100) / 100
```

Dengan toggle `false`, `maxPositions` boleh `2`, `3`, atau `4`. Max 2 memakai
divisor `2/1`; max 3 memakai `3/2/1`; max 4 memakai `4/3/2/1`.
Divisor dihitung ulang pada setiap final authorization. Canonical tetap minimal
`deployAmountSol=0.5`; mode ini tidak menerapkan multiplier age-aware.

Konfigurasi produksi:

```text
activePositionTierSizingEnabled=false
maxPositions=2
maxDeployAmount=10
fallbackMaxDeployAmount=0.7
gasReserve=0.1
deployAmountSol=0.5
positionSizePct=1
```

Produksi saat ini memakai `maxPositions=2`; operator tetap dapat memilih max 3 atau 4
dan restart. Mode active-tier alternatif
tetap membutuhkan `activePositionTierSizingEnabled=true` dan `maxPositions=8`.

Hanya native free SOL authoritative yang menjadi capital basis. Jangan menambah
LP value, PnL, historical deposit, collected fees, initial value, atau token
balance. Posisi existing tidak di-top-up/rebalance. Scan incomplete/stale, wallet
mismatch, missing identity, slot penuh, duplicate exposure, canonical di bawah
minimum, daily-cap block, atau guard lain tetap fail closed.

Explicit amount operator hanya override target. Minimum, maximum `10 SOL`, reserve,
identity/count, duplicate pool/token, daily cap, range, dan transaction guard
tetap berlaku. Sebelum setiap initial/retry send, runtime memeriksa kembali wallet
aktif, free SOL, dan reserve.

### Shadow nominal first exposure

Setiap first exposure untuk exact base mint mencatat nominal hipotetis `25%`,
`50%`, dan `75%` dari canonical sizing. Nominal aktual tetap 100% sesuai
remaining-slots policy; shadow tidak mengubah transaction, reserve, admission,
close, lesson, atau daily cap. Setelah authoritative close, jalankan:

```bash
npm run report:first-base-mint-shadow-sizing
```

Status report belum cukup data sebelum 30 first exposures selesai. Setelah lebih
dari 50, headline cohort tetap memakai 50 exposure pertama secara deterministik.

## 3. Cap Entry Harian v2.1.4

Policy `DAILY_REALIZED_PROFIT_CAP_USD_1000_ASIA_JAKARTA_V3` menghentikan **entry
baru saja** setelah cumulative realized net hari kalender `Asia/Jakarta` pertama
kali mencapai atau melewati `$1000.00` (`100000` sen).

- Batas hari adalah `[00:00 Jakarta, 00:00 Jakarta berikutnya)`; bukan UTC,
  rolling 24 jam, atau timezone host.
- Aktivasi sticky sampai tengah malam Jakarta. Contoh: urutan `$1001`, lalu `-$20`
  tetap paused walau current net menjadi `$981`.
- Restart merekonstruksi sticky state dari ledger; tidak ada pause file/timer
  terpisah.
- Close dapat membuat angka melewati `$100`; cap bukan exact take-profit dan tidak
  menjamin final profit hari itu tetap di atas `$100`.
- Posisi yang sudah terbuka tidak ditutup saat cap tercapai atau saat hari berganti.

### Accounting yang dihitung

Sumber tunggal adalah seluruh array `lessons.json.performance`, memakai
`recorded_at` yang masuk hari Jakarta tersebut dan `pnl_usd` finite, cent-valued,
serta unik per position. Urutan adalah `recorded_at`, lalu index asli. Semua
perbandingan dan prefix sum memakai safe integer cents.

`pnl_usd` sudah dihitung sebagai:

```text
final_value_usd + fees_earned_usd - initial_value_usd
```

Jadi accounting cap:

- **termasuk** principal withdrawal/final value dan recorded LP fees tepat satu
  kali melalui `pnl_usd`;
- **tidak menambahkan lagi** `fees_earned_usd`;
- **tidak termasuk** open/unrealized PnL, trigger/cached PnL, `pnl_pct`, gross
  winner, fee-only summary, wallet balance change, deposit/withdrawal/transfer,
  atau data dari `state.json`, `pool-memory.json`, action text, dan rolling report;
- **tidak menambahkan secara terpisah** network/priority fee, post-close swap fee,
  slippage, rent, atau wallet-level cost yang tidak sudah direpresentasikan dalam
  `pnl_usd`.

Close sebelum tengah malam yang baru direkam setelah tengah malam masuk ke hari
baru berdasarkan `recorded_at`. Posisi dari hari lama yang ditutup hari ini juga
masuk realized net hari ini.

### Enforcement tanpa bypass

Guard dijalankan dari fresh canonical config dan ledger pada:

1. awal screening, sebelum RPC/discovery/Telegram live message/LLM;
2. protected executor `deploy_position`, sebelum pemeriksaan mahal;
3. boundary terendah exported `deployPosition()`, sebelum side effect RPC/SDK/
   transaksi.

Ini mencakup scheduled screening, opportunity poller, management-triggered
screening, LLM/general agent, Telegram, CLI, direct executor, direct low-level,
dan dry run. `force`, reason manual, prompt, role, argument deploy, dan
`update_config` tidak bisa bypass. Screening precheck hanya optimasi; setiap
authorization berikutnya membaca ulang ledger.

Cap tidak boleh ditempatkan pada gate generic write tools. Saat entry diblokir,
management tetap aktif: PnL poller/snapshot, SL, TP/trailing, OOR, low-yield,
manual close, claim, swap, state sync, settlement reconciliation, health check,
notification, dan persistence performance/lesson. Kegagalan cap/accounting tidak
boleh menghentikan management loop.

## 4. Config dan Ledger

Production config wajib berisi nilai JSON numerik, bukan string atau boolean:

```json
{
  "dailyRealizedProfitCapUsd": 1000
}
```

Nilainya harus finite numeric tepat `1000`. Key ini runtime-immutable: tidak ada di
`update_config`/`/setcfg`, tidak dapat diubah LLM, dan nilai missing, string,
boolean, non-finite, atau selain `1000` selalu fail-closed untuk entry. Perubahan
operator hanya melalui approved offline atomic rollout dan restart.

Canonical ledger adalah:

```text
MERIDIAN_LESSONS_PATH, jika diset
<module-directory>/lessons.json, jika tidak
```

Path tidak bergantung pada current working directory. Semua reader/writer
performance harus memakai path yang sama. Mutation ledger diserialkan lintas
proses dengan lock terbatas waktu dan durable atomic write: temporary file unik
di direktori yang sama, flush, atomic rename, lalu directory flush. Reader hanya
membaca canonical final file. Lock/write/parse/schema failure mempertahankan file
valid terakhir dan memblokir entry.

Jangan menghapus performance saat runtime. `clear_lessons mode=performance` dan
direct `clearPerformance()` ditolak; `mode=all` hanya membersihkan lessons sambil
mempertahankan `performance` dan `performance_pending`. Penghapusan performance
hanya boleh melalui maintenance offline yang disetujui dan direkonsiliasi.

## 5. Lifecycle `performance_pending`

Sebelum submit close on-chain, Meridian harus menulis marker durable ke top-level
`performance_pending` dalam ledger yang sama:

```text
close_attempt_id, position, created_at
```

Aturan lifecycle:

1. Maksimal satu marker unresolved per position; retry memakai
   `(close_attempt_id, position)` yang sama dan tidak resubmit otomatis.
2. Performance valid yang berhasil dipersist atomically menambah record dan
   menghapus marker matching.
3. Close yang definitif gagal sebelum/tanpa submission menghapus marker matching.
4. Submission ambigu, close sukses tanpa accounting lengkap, settlement
   suspicious/missing/non-finite, persistence failure, atau `already_closed`
   tanpa performance valid membiarkan marker unresolved.
5. Marker unresolved, dari hari mana pun, tidak dihitung sebagai PnL nol tetapi
   memblokir semua entry sampai rekonsiliasi definitif. Marker tidak kedaluwarsa
   dan tidak boleh dihapus berdasarkan umur, pool, waktu dekat, atau reason text.

Arti status close:

- `accounting_precondition`: marker durable gagal dibuat; transaksi close **belum
  boleh disubmit**, hasil retryable, management tetap berjalan.
- `reconciliation_pending`: submission/outcome belum dapat dibuktikan; jangan
  resubmit close, rekonsiliasi attempt/signature yang sama.
- `accounting_pending`: close sudah berhasil/teramati tetapi performance matching
  belum tersimpan; marker tetap aktif dan entry fail-closed.

### External close dan state sync

Posisi tracked yang hilang hanya boleh dianggap externally closed setelah scan
on-chain complete dan authoritative. Sebelum local state ditandai closed, sistem
harus menemukan performance valid atau membuat/preservasi marker pending.
Scan failed, incomplete, stale, malformed, atau ownership mismatch bukan bukti
close dan tidak boleh mengubah state. `already_closed` tanpa performance valid
juga mempertahankan marker untuk rekonsiliasi.

## 6. Block Code Daily Cap

Semua blocked deploy harus mengembalikan `success=false`, `blocked=true`, dan satu
kode berikut:

| Code | Arti | Tindakan operator |
|---|---|---|
| `daily_realized_profit_cap_reached` | Prefix realized net hari ini pernah mencapai `$100` | Normal; tunggu `day_end_utc`/00:00 Jakarta. Jangan hapus history atau restart untuk bypass. |
| `daily_profit_accounting_invalid` | Ledger missing/unreadable/invalid, record hari ini ambigu/duplicate/non-cent, atau ada pending marker | Validasi canonical ledger dan `performance_pending`; rekonsiliasi marker berdasarkan attempt+position. Jangan mengganti error dengan ledger kosong. |
| `daily_profit_config_invalid` | Config bukan finite numeric tepat `100`, missing, atau timezone contract invalid | Perbaiki melalui atomic operator rollout; jangan gunakan `/setcfg`, LLM, atau deploy argument. |

Untuk accounting block, periksa schema top-level `performance` dan
`performance_pending`, RFC 3339 `recorded_at` ber-offset, position identity,
cent-valued finite `pnl_usd`, duplicate position hari berjalan, canonical path,
permission, lock timeout, dan disk. Jangan log seluruh ledger.

## 7. Telemetry

Empat event terstruktur:

- `DAILY_PROFIT_CAP_REACHED`: transisi cap tercapai, maksimal sekali per
  proses/hari; restart dapat memancarkan ulang.
- `DAILY_PROFIT_ENTRY_BLOCKED`: percobaan screening/deploy ditolak karena cap.
- `DAILY_PROFIT_ACCOUNTING_BLOCKED`: entry ditolak karena config/accounting.
- `DAILY_PROFIT_DAY_RESET`: evaluasi pertama melihat hari Jakarta baru setelah
  proses sebelumnya mengobservasi hari lama; startup langsung setelah tengah
  malam tidak wajib menyintesis event.

Field bounded yang relevan: `policy_id`, `day_key`, `timezone`, `cap_usd`, current
net, peak net, activation time/position, `resumes_at`, caller, dan block code.
Telemetry transisi adalah **observation-scoped runtime state**: best effort dalam
memory per proses, bukan authority cap dan bukan bukti jumlah runtime global.
Logging failure tidak pernah mengubah block menjadi allow.

Sizing menulis event `deploy_sizing` bounded dengan active count, reserved slots,
tier, divisor, deployable free SOL, raw/canonical amount, reserve, scan provenance,
stable code, dan wallet yang sudah dipendekkan. `sizing_decision_id` menghubungkan
event canonical dengan keputusan final age-aware. Jangan memasukkan raw token
list, credential URL, private key, atau API token ke telemetry.

## 8. Safety Aktif sampai v2.2.3

### Stop loss v2.1.2

- Production pair atomic `stopLossPct=-30` dan `emergencyPriceDropPct=-30` harus
  finite dan equal; invalid reload mempertahankan config valid sebelumnya.
- Management dan fast PnL poller berbagi confirmer: tepat dua source observation
  berbeda, observation kedua strictly later. Duplicate/equal/older tidak dihitung;
  reliable PnL di atas `-30%` menghapus pending confirmation.
- Sebelum automatic SL, executor wajib force fresh complete authoritative scan
  dengan finite PnL. Partial/failed/stale/malformed scan, missing PnL, atau recover
  di atas threshold memblokir close. Trigger snapshot/reason bukan authority.
- Flag suspicious tidak membatalkan finite SL observation, tetapi profit decision
  tetap dilindungi positive-exit authority v2.1.15.

### Positive exit v2.1.15

- Peak executable, aktivasi trailing, trailing-drop, dan direct TP hanya boleh
  memakai observasi structurally complete, fresh maksimal `15s`, serta memiliki
  RPC-derived dan Meteora-reported PnL positif dengan selisih tidak melebihi
  `pnlSanityMaxDiffPct` (`5` percentage points pada installed config).
- Sequence confirmation minimal dua tick harus coherent; duplicate observation,
  stale window, atau jump material tidak boleh memperoleh authority.
- `structural_ineligible`, `stale_observation`, `reported_pnl_unavailable`,
  `cross_source_not_comparable`, `cross_source_divergence`, dan
  `invalid_positive_exit_config` memblokir positive exit saja. Stop loss dan
  management lain tetap berjalan.
- Peak dari runtime sebelum v2.1.15 ditandai `legacy_unverified` dan tidak dapat
  mengotorisasi trailing exit sebelum peak authoritative baru terbentuk.

### Observability positive exit v2.1.20

- Block cross-source mencatat derived PnL, Meteora-reported PnL, selisih,
  threshold, provenance cache, pending count, dan observation ID. Nilai yang
  tidak tersedia ditampilkan sebagai `n/a`, bukan nol.
- Kandidat positif di atas confirmed peak yang diblokir source Meteora dapat
  meminta satu refresh read-only per pool. Refresh dibagi antar-position dalam
  pool yang sama dan memiliki cooldown tetap `30s`.
- Refresh tidak mengonfirmasi peak. Tick pemicu tetap blocked; hanya observation
  baru yang tetap melewati authority v2.1.15 dan confirmation count normal yang
  dapat mengubah peak atau mengotorisasi exit.
- Snapshot `pnl_tick` JSONL menyimpan kedua operand, hasil classifier, provenance,
  refresh status, dan pending peak state agar keputusan dapat direplay.

### OOR-below v2.1.1-v2.1.2

`outOfRangeWaitMinutes` hanya untuk OOR-above. Continuing-deterioration OOR-below
**tetap shadow-only pada produksi v2.3.4**: mode valid hanya `off|shadow`,
release close capability false, dan executor memakai
`blocked_release_shadow_only`. FAST/SUSTAINED decision serta
`FAR_BELOW_*_CLOSE_WOULD_TRIGGER` hanya evidence hipotetis, tidak punya authority
transaksi. SL, TP/trailing, OOR-above, low-yield, dan manual close tetap independen.

### Trailing profit-lock v2.3.3

- Trailing aktif setelah confirmed peak mencapai `+1%`.
- Drop efektif `0.5 pp` untuk peak di bawah `5%`, `2 pp` dari `5%` sampai
  `<10%`, dan `2.5 pp` pada `>=10%`.
- Persisted floor hanya boleh naik. Peralihan ke tier yang lebih lebar tidak
  menurunkan floor yang sudah dikunci.
- Peak/direct TP tetap positive-only. Setelah trailing armed, signed PnL yang
  reliable dapat mengonfirmasi floor breach melalui dua observation coherent.

Normalized-distance policy `OOR_BELOW_NORMALIZED_DISTANCE_25_V1` juga
`analysis_only`; report berikut tidak mengubah state/action runtime:

```bash
npm run report:risk-calibration
```

### GMGN v2.1.3

- Tiap attempt timeout `30s`; `408`, `425`, `429`, `500`, `502`, `503`, `504`,
  network/timeout, invalid non-JSON `2xx`, dan `401 timestamp expired` retry dalam
  budget `1+maxRetries`.
- Timestamp dibuat ulang setelah pacing untuk setiap attempt/retry; retry tidak
  memakai URL/timestamp lama.
- `429` menghormati `Retry-After`; tanpa override valid memakai bounded exponential
  backoff. Temporary-ban/rate-limit diteruskan ke discovery coordinator, yang
  mengaktifkan backoff `60s` dan dapat memakai stale cache eligible.
- Stage 3 serial: satu token pada satu waktu, holders selesai sebelum traders.
- Error non-rate-limit Stage 2/3/5 hanya skip token terkait. Rate-limit pada Stage
  2/3 menghentikan fresh discovery pass; Stage 1 failure fail-closed.
- HTML/body upstream, header, cookie, dan credential tidak boleh masuk log atau
  Telegram; alasan error harus singkat dan endpoint-aware.

## 9. Replay dan Rollout

Complete source-locked replay historis v2.1.4 memproses **184 deploy sukses** dan
183 close dalam urutan waktu; close pada timestamp sama didahulukan. Replay ini
memakai policy-era cap `$30` (bukan installed cap `$100` saat ini), dan hasil
acceptance adalah:

```text
activation days: 2026-07-19, 2026-07-20, 2026-07-23 (Jakarta)
blocked historical entries: 31 = 8 / 12 / 11
named prevented later entries: Benny-SOL, Stork-SOL, 旺旺-SOL
nice-SOL prevented: false (sudah open sebelum cap relevan aktif)
maximum observed daily peak: $45.54 pada 2026-07-20
```

Ini factual guard replay terhadap observed ledger, bukan jaminan atau simulasi
wallet PnL counterfactual.

Rollout historis produksi v2.1.4 selesai **2026-07-26**: schema
`performance_pending: []` dimigrasikan saat writer quiesced, config numerik `30`
diverifikasi, runtime direstart sekali, dan satu runtime LIVE terobservasi.
Verifikasi tidak mengirim transaksi atau synthetic deploy. Status proses, posisi,
dan pending count adalah observation-scoped saat verifikasi, bukan jaminan state
saat dokumen dibaca; cek ulang secara live tanpa mempublikasikan PID.

Sizing v2.3.4 memakai status `remaining_slots_allocation` saat toggle false;
nominal harus dihitung ulang dari data live sebelum setiap deploy.

## 10. Test Coverage Default

`npm test` menjalankan syntax check dan seluruh `test:unit`, termasuk kontrak
v2.1.1 guard, v2.1.2 atomic SL/two-observation/preflight/settlement/report,
v2.1.3 GMGN hardening, serta v2.1.4 berikut:

- strict Jakarta boundary, integer-cent accounting, sticky/restart/day reset;
- missing/corrupt/duplicate/pending ledger fail-closed;
- screening, executor, low-level, CLI/Telegram, dry-run, dan no-bypass enforcement;
- serialized concurrent writer dan pending-marker close lifecycle;
- external-close sync, transition telemetry, dan enforcement-gap regressions;
- canonical complete replay 31 dengan split `8/12/11` dan named controls.
- v2.3.4 max 3 divisors `3/2/1`, max 4 divisors `4/3/2/1`, max blocking,
  reserve, cap, floor-to-cents, minimum, stale/incomplete scan, dan wallet mismatch;
- single/multiple live reservations, capital oversubscription, age-aware
  composition, telemetry correlation, dan shared lower-level sizing authority.

Focused commands:

```bash
node test/test-daily-realized-profit-cap.js
node test/test-lessons-pending-accounting.js
node test/test-external-close-sync.js
node test/test-daily-profit-transition-telemetry.js
node test/test-v214-enforcement-gaps.js
node test/test-deploy-sizing.js
git diff --check
```

Test focused memakai fixture/temp path; jangan arahkan test ke production
`lessons.json`, config, wallet, RPC, atau transaksi.

## 11. Quick Triage

- Tidak deploy: cek sizing status/block code lebih dulu, lalu scan completeness,
  max positions, SOL+gas reserve, duplicate pool/base mint, daily cap, cooldown,
  TVL/fee/volatility/bin guard, dan GMGN.
- Close tidak jalan: bedakan `accounting_precondition`,
  `reconciliation_pending`, executor SL preflight block, dan dry run.
- OOR-below tidak close karena continuing deterioration: expected sampai v2.1.11;
  guard itu shadow-only. Periksa SL/TP/trailing/low-yield/manual path terpisah.
- Ledger bermasalah: hentikan writer tambahan, gunakan canonical
  `MERIDIAN_LESSONS_PATH`, validasi JSON lengkap, jangan menghapus pending marker
  atau performance untuk membuka entry.
- Telegram tidak merespons: validasi environment Telegram secara lokal tanpa
  menampilkan nilainya.

Log utama: `logs/agent-*.log`, `logs/actions-*.jsonl`,
`logs/snapshots-*.jsonl`, `logs/guard-events.jsonl`, dan `decision-log.json`.
Redaksi address bila perlu dan selalu redaksi secret/credential sebelum berbagi.

Dokumentasi teknis lengkap: `docs/meridian-docs.md`.
