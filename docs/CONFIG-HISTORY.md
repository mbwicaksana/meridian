# Meridian — Riwayat Perubahan Config & Filter (Instance Live)

> HISTORICAL ONLY: values below describe past changes, not current installation
> defaults. Read [configuration.md](configuration.md) and this server's root JSON.

## Update 2026-10-02 — v2.9.6 configurable blackout, live disabled

Atas instruksi pengguna, blackout screening/deploy dimatikan dan pengaturannya
dipindahkan ke `user-config.json`:

| Config | Nilai live |
|---|---|
| `screeningBlackoutEnabled` | `false` |
| `screeningBlackoutTimezone` | `Asia/Jakarta` |
| `screeningBlackoutStart` | `01:00` |
| `screeningBlackoutEnd` | `04:00` |

Jadwal tersimpan untuk penggunaan berikutnya, tetapi tidak memblokir entry saat
disabled. Perubahan pengaturan membutuhkan restart. Window jika enabled adalah
start-inclusive/end-exclusive dan mendukung lintas tengah malam. Config invalid
ditolak saat startup. PRD: `prds/meridian-v2.9.6-configurable-blackout-prd.md`.

## Update 2026-10-01 — Eksperimen risk/reward dan exit low-yield lebih awal

Atas instruksi pengguna, konfigurasi management di `user-config.json` diubah
sebagai upaya menaikkan risk-to-reward ratio dan menguji apakah pelepasan posisi
ber-yield rendah lebih awal dapat menyelamatkan sebagian trade yang berakhir SL.
Pengguna mengonfirmasi batas yield **30% setelah 40 menit**, mengoreksi penyebutan
40% pada deskripsi awal permintaan.

| Config | Sebelum | Sesudah |
|---|---:|---:|
| `minFeePerTvl24h` | 5% | 30% |
| `minAgeBeforeYieldCheck` | 60 menit | 40 menit |
| `trailingTriggerPct` | 1% | 4% |
| `trailingDropPct` | 1 pp | 1 pp |
| `stopLossPct` | -12% | -15% |
| `emergencyPriceDropPct` (alias SL wajib sama) | -12% | -15% |
| `minFeeActiveTvlRatio` (screening entry) | 0,3% | 0,4% |
| `maxFeeActiveTvlRatio` (screening entry) | 10% | 8% |

Tambahan instruksi pengguna pada eksperimen yang sama: rentang fee/active-TVL
screening entry diperketat menjadi **0,4–8%**. Ini merupakan filter kandidat
entry, terpisah dari threshold yield posisi 24 jam untuk exit low-yield.
Dampak gabungan terhadap SL, opportunity cost, dan net PnL perlu dievaluasi
bersama perubahan management di atas.

Low-yield memakai yield posisi `fee_per_tvl_24h`, bukan rasio fee/active-TVL
screening entry. Kandidat exit memenuhi yield **<30%** setelah umur **>=40 menit**,
sesuai prioritas dan konfirmasi evaluator yang berlaku. Trailing diaktifkan pada
peak terkonfirmasi >=4%, lalu mengikuti penurunan 1 percentage point dari peak.
Batas SL adalah pemicu, bukan jaminan harga settlement.

Dasar eksperimen: rekonstruksi yield dari fee tick historis menemukan lima
kandidat SL yang bisa keluar lebih awal pada 30%/40 menit; 40% tidak menambah
kandidat SL dan lebih banyak memangkas profit winner. Rekonstruksi tersebut
bukan replay persis field yield API, eksekusi close, atau gabungan konfigurasi
trailing/SL baru. Peningkatan risk/reward belum terbukti; SL yang lebih lebar
juga memperbesar toleransi kerugian per posisi.

Evaluasi setelah rollout: frekuensi dan PnL LOW_YIELD/SL/TRAILING_TP, opportunity
cost winner yang keluar dini, net PnL, drawdown, serta latency dan kegagalan close.
Catat bahwa posisi yang SL sebelum 40 menit tidak terlindungi oleh exit low-yield
ini. `stagnationPeakPct` tetap 1%; deterioration guard tetap shadow.

## Update 2026-09-30 — Pengetatan volume dan fee/active-TVL untuk mengurangi SL

Atas instruksi pengguna, filter deploy diperketat sebagai upaya mengurangi jumlah
trade yang berakhir stop loss:

| Config | Sebelum | Sesudah |
|---|---:|---:|
| `user-config.json`: `minVolume` | $500 | $3.000 |
| `gmgn-config.json`: `minVolume` | $500 | $3.000 |
| `user-config.json`: `minFeeActiveTvlRatio` | 0,2% | 0,3% |

Volume menggunakan window screening yang dikonfigurasi, bukan volume harian.
Fee/TVL yang dimaksud adalah fee terhadap **active TVL**, disimpan sebagai 0.3
dalam satuan persen pada konfigurasi Meridian. Kedua jalur volume diselaraskan
agar discovery GMGN dan screening memakai minimum yang sama.
Ini eksperimen pengurangan frekuensi SL; dampak gabungan terhadap opportunity
cost dan net PnL belum terbukti. Evaluasi hasil setelah rollout dengan sizing
maksimum tiga posisi yang sedang aktif.

## Update 2026-09-30 — Alokasi modal lebih besar per trade

Atas instruksi pengguna, `maxPositions` diubah dari **4 menjadi 3** sebagai
eksperimen pengalokasian modal lebih banyak pada setiap trade.
`activePositionTierSizingEnabled` tetap `false`, menggunakan mode `remaining_slots`.

Alokasi kanonik dihitung dari saldo SOL bebas saat deploy dikurangi gas reserve
0,15 SOL, kemudian dibagi jumlah slot tersisa:

| Posisi aktif | Deploy berikutnya | Pembagi |
|---:|---|---:|
| 0 | Pertama | 3 |
| 1 | Kedua | 2 |
| 2 | Ketiga/terakhir | 1 (sisa saldo deployable) |
| 3 | Diblokir karena kapasitas penuh | — |

Saldo dihitung ulang pada setiap deploy, bukan dari saldo awal batch. Batas maksimum
deploy 4 SOL, pembulatan ke bawah 0,01 SOL, minimum deploy, dan penyesuaian sizing
produksi tetap berlaku. Jadi alokasi terakhir menggunakan sisa saldo deployable
sejauh diizinkan batas tersebut, bukan menghabiskan gas reserve.
Perubahan kapasitas tidak memerintahkan close terhadap posisi yang sudah terbuka.
Tujuan eksperimen adalah konsentrasi modal; ini bukan jaminan profit meningkat
atau drawdown berkurang. Evaluasi net PnL, ukuran loss, dan drawdown setelah rollout.

Dokumen ini mencatat **semua** perubahan config dan filter sejak instance live
pertama dijalankan, dalam urutan kronologis, beserta alasan dan sumber bukti.

## Update 2026-09-29 — Pengetatan trailing untuk mengurangi risiko SL

Atas instruksi pengguna, aktivasi trailing dipercepat sebagai eksperimen untuk
mengurangi risiko posisi yang sempat profit kemudian berakhir stop loss.

| Parameter | Sebelum | Sesudah |
|---|---:|---:|
| `trailingTriggerPct` | 2% | 1% |
| `trailingDropPct` | 1 pp | 1 pp |
| `stagnationPeakPct` | 2% | 1% |

Penyesuaian stagnation diperlukan oleh validasi `stagnationPeakPct <= trailingTriggerPct`;
umur minimum stagnation tetap 105 menit. Saat peak terkonfirmasi +1%, ambang
trailing awal adalah 0%; ini pemicu close, bukan jaminan settlement impas.
Tier drop dinamis pada peak lebih tinggi tetap mengikuti aturan produksi.
Eksperimen ini belum membuktikan SL dapat dihindari atau net PnL meningkat.
Guard continuing-deterioration tetap shadow.

## Identitas Instance

| Item | Nilai |
|---|---|
| Wallet | `37szXuEsvMQAZ1RAC3k2LJUdcbjLemgMqbFmAtaBvJot` |
| Server | LAN `192.168.23.222` / Tailscale `100.126.82.118` |
| Instance live mulai | **2026-09-18 22:55:56 UTC** (log `[STARTUP] DLMM LP Agent starting...`, LIVE mode) |
| Dokumen dibuat | 2026-09-21 (audit backup chain, action logs, PRD, CHANGES.md) |

> **Catatan cakupan:** Meridian sebagai proyek ada sejak Maret 2026 (v1.0.0).
> Riwayat versi kode lengkap ada di `docs/CHANGELOG.md` (v1.0.0 → v2.9.4).
> Dokumen ini fokus pada **instance live yang berjalan sekarang** (sejak
> 2026-09-18), di mana semua material bukti (backup config, logs, PRD)
> tersedia lengkap.

## Sumber Data & Metodologi

| Sumber | Isi |
|---|---|
| `user-config.json.bak-*` (9 backup) | Snapshot config berjenjang — backup diambil **sebelum** setiap batch diterapkan |
| `gmgn-config.json.bak-*` (4 backup) | Idem untuk GMGN config |
| `CHANGES.md` Batch 1–11 | Catatan batch tuning manual (alasan + konteks) |
| `logs/actions-*.jsonl` | Semua `update_config` call (perlu filter noise test-suite, lihat [Anomali Log](#anomali-log-test-suite)) |
| `signal-weights.json` | Riwayat 20 Darwin auto-adjustments |
| `prds/*.md` (73 file) | PRD per perubahan besar |
| `docs/CHANGELOG.md` | Konteks per versi kode |

**Metodologi:** setiap backup chain di-diff berjenjang (original → min03 →
trail → optab → loosen → feetvl → batch7 → batch8 → batch8b → current).
Diff antara backup N dan N+1 = perubahan yang terjadi **setelah** backup N
diambil. Timestamp apply batch ditentukan dari pasangan backup + restart
PM2 (`SIGINT` → `STARTUP` di log), dikonfirmasi reject-log markers.

> **Konvensi backup (penting untuk audit):** backup `.bak-<label>-<epoch>`
> diambil **SEBELUM** batch diterapkan, langsung diikuti restart PM2.
> Contoh: backup `feetvl` 03:03:15 → SIGINT 03:03:23 → STARTUP 03:03:24 →
> reject berikutnya menunjukkan `max 10%` (bukan `max 7%`).
> Catatan: catatan lama di CHANGES.md "Daftar Backup" menyebut beberapa
> backup sebagai "setelah batch X" — itu keliru; bukti diff chain
> menunjukkan semua diambil sebelum batch-nya.

## Peta Waktu Restart (marker apply batch)

Setiap apply batch = backup → SIGINT → STARTUP. Restart yang teridentifikasi:

```
09-18 22:55:56  first live startup
09-18 23:24:57→58  (backup original 23:24:47)  → Batch 1
09-18 23:26:30→31  (backup min03  23:26:25)    → Batch 2
09-18 23:43:59→44:00 (backup trail 23:43:55)   → Batch 3
09-19 00:43:59→00:44:00  (restart tanpa perubahan config — lihat catatan Batch 4)
09-19 00:48:23→24  (backup optab 00:48:13)     → Batch 4
09-19 02:07:22→23  (backup loosen 02:07:02)    → Batch 5
09-19 03:03:23→24  (backup feetvl 03:03:15)    → Batch 6
09-19 10:54:17→18  (backup batch7 10:54:06)    → Batch 7
09-19 22:51:07→08  (backup batch8 22:49:53)    → Batch 8 / v2.9.1
09-19 23:03:38→39  restart verifikasi v2.9.1 (tanpa perubahan config)
09-19 23:11:27→28  key minDeployTokenAgeHours dihapus → v2.9.1 final
```

*Batch8b adalah pengecualian konvensi backup: snapshot diambil SETELAH key
dihapus (bukan sebelum perubahan). Urutan persis: update_config eksperimen
berhasil 22:41 (v2.9.0, key masih valid di CONFIG_MAP, tertulis ke production
file) → backup batch8 22:49:53 (menangkap file DENGAN key=6) → restart 22:51:08
(deploy kode v2.9.1) → restart verifikasi 23:03:39 → key dihapus dari file →
backup batch8b 23:11:27 (menangkap file TANPA key) → restart final 23:11:28.

---

## Timeline Kronologis

### 0. Baseline & setup awal — 2026-09-18 22:55 – 23:24 UTC

Instance live pertama start dengan config upstream `user-config.example.json`.

**Kredensial diisi dari kosong** (bukan tuning):
- user-config: `rpcUrl`, `agentId`, `publicApiKey`, `telegramChatId`, `hiveMindApiKey`
- gmgn-config: `apiKey`

**Tuning sizing pra-backup** (22:55–23:24, tidak tercatat di CHANGES.md):

| Key | Example | Saat backup original | Catatan |
|---|---|---|---|
| minSolToOpen | 0.6 | 0.5 | disesuaikan wallet kecil |
| maxDeployAmount | 10 | 4 | disesuaikan wallet kecil |

CHANGES.md Batch 1 mencantumkan kedua key ini, tapi backup original (23:24:47)
sudah berisi nilai baru → perubahan terjadi sebelum backup pertama, bagian
setup awal, bukan Batch 1.

### 1. Batch 1 — apply 2026-09-18 23:24:57: Deploy & screening awal

| File | Key | Dari | Ke |
|---|---|---|---|
| user | maxPositions | 3 | 4 |
| user | maxTvl | 150000 | 200000 |
| user | minFeeActiveTvlRatio | 0.45 | 0.2 |
| user | maxVolatility | 10 | 15 |

Backup: `.bak-1789773887` (original, 23:24:47) → SIGINT 23:24:57 → STARTUP 23:24:58.

### 2. Batch 2 — apply 2026-09-18 23:26:30: Min deploy

| File | Key | Dari | Ke |
|---|---|---|---|
| user | deployAmountSol | 0.5 | 0.3 |

Backup: `.bak-min03-1789773985` (23:26:25) → SIGINT 23:26:30 → STARTUP 23:26:31.

### 3. Batch 3 — apply 2026-09-18 23:43:59: Trailing TP & mcap

| File | Key | Dari | Ke |
|---|---|---|---|
| user | minMcap | 200000 | 100000 |
| user | trailingTriggerPct | 1 | 2 |
| user | trailingDropPct | 0.75 | 2 |
| gmgn | minMcap | 200000 | 100000 |
| gmgn | minTotalFeeSol | 8 | 5 |
| gmgn | maxDevTeamHoldRate | 0.05 | 0.15 |
| gmgn | maxBotDegenRate | 0.7 | 0.8 |

**Catatan:** 4 perubahan gmgn ini tercatat di CHANGES.md sebagai bagian
Batch 4, tapi diff chain membuktikan terjadi di window original→optab
(23:24 → 00:48), yaitu saat Batch 3. CHANGES.md Batch 4 sendiri menulis
`gmgn: minTotalFeeSol 5 > 3` (dari 5), mengonfirmasi 8→5 sudah terjadi
sebelumnya.

Backup: `.bak-trail-1789775035` (23:43:55) → SIGINT 23:43:59 → STARTUP 23:44:00.

### 4. Batch 4 — apply 2026-09-19 00:48:24: Opsi A + B (perluas kandidat)

| File | Key | Dari | Ke |
|---|---|---|---|
| user | maxTvl | 200000 | 350000 |
| user | minVolume | 1000 | 500 |
| user | minOrganic | 45 | 40 |
| user | minQuoteOrganic | 35 | 30 |
| user | maxMcap | 7500000 | 15000000 |
| user | minTokenFeesSol | 8 | 5 |
| user | maxBundlePct | 40 | 50 |
| user | maxBotHoldersPct | 50 | 60 |
| user | maxTop10Pct | 60 | 70 |
| user | maxTokenAgeHours | 720 | 1680 |
| user | athFilterPct | -10 | -15 |
| gmgn | maxMcap | 7500000 | 15000000 |
| gmgn | minVolume | 1000 | 500 |
| gmgn | maxTokenAgeHours | 720 |  1680 |
| gmgn | minTotalFeeSol | 5 | 3 |
| gmgn | athFilterPct | -10 | -15 |
| gmgn | maxTop10HolderRate | 0.6 | 0.7 |
| gmgn | maxBundlerRate | 0.4 | 0.5 |
| gmgn | maxSniperCount | 20 | 30 |

Backup: `.bak-optab-1789778893` (user + gmgn, 00:48:13) → SIGINT 00:48:23 → STARTUP 00:48:24.
(Catatan: restart 00:43:59→00:44:00 sebelum backup optab — tanpa perubahan
config terkait, kemungkinan restart lain.)

### 5. Batch 5 — apply 2026-09-19 02:07:23: Longgarkan lagi

| File | Key | Dari | Ke |
|---|---|---|---|
| user | minTokenAgeHours | 6 | 3 |
| user | minMcap | 100000 | 75000 |
| user | maxBundlePct | 50 | 60 |
| gmgn | minTokenAgeHours | 6 | 3 |
| gmgn | minMcap | 100000 | 75000 |
| gmgn | maxBundlerRate | 0.5 | 0.6 |

Konfirmasi log: AGE_CHECK `min 6h` terakhir 02:05:01, `min 3h` pertama 02:07:27.

Backup: `.bak-loosen-1789783622` (user + gmgn, 02:07:02) → SIGINT 02:07:22 → STARTUP 02:07:23.

### 6. Batch 6 — apply 2026-09-19 03:03:24: Fee/TVL ceiling (Prism-SOL)

| File | Key | Dari | Ke |
|---|---|---|---|
| user | maxFeeActiveTvlRatio | 7 | 10 |

Alasan: Prism-SOL (mint `5zNmPYCm724a7HLE8FXB2d6R3BbsuPSjzNAxBmkHpump`)
di-reject `[FEE_TVL_CEILING]` 4x (02:17–02:31) dengan fee/TVL 8.59–10.998% >
max 7% (over-pumped). Naik ke 10 meloloskan Prism saat fee/TVL ~8.6%, belum
tentu saat ~10–11%. Konfirmasi log: reject terakhir dengan `> max 7%` pada
02:31:56; setelah restart, reject berikut menunjukkan `> max 10%` (mulai
06:42 ANSEM-SOL).

Backup: `.bak-feetvl-1789786995` (03:03:15) → SIGINT 03:03:23 → STARTUP 03:03:24.

### 7. Batch 7 — apply 2026-09-19 10:54:18: Longgarkan mcap, age, fresh wallet

| File | Key | Dari | Ke |
|---|---|---|---|
| user | minMcap | 75000 | 50000 |
| user | minTokenAgeHours | 3 | 2 |
| gmgn | minMcap | 75000 | 50000 |
| gmgn | minTokenAgeHours | 3 | 2 |
| gmgn | maxFreshWalletRate | 0.3 | 0.35 |

Konfirmasi log: AGE_CHECK `min 3h` terakhir 10:54:06, `min 2h` pertama 10:54:23 (Prism).

Alasan: analisis 28 siklus (03:03→10:50) — reject dominan Stage1 =
`mcap < $75k` (2.040x) dan `age < 3h` (1.650x). Di Stage2+, `fresh wallets
> 30%` (19x, nilai 34.5–38%). Target: kandidat mcap $50–75k dan umur 2–3h;
fresh wallet 31–35%.

Backup: `.bak-batch7-1789815246` (user + gmgn, 10:54:06) → SIGINT 10:54:17 → STARTUP 10:54:18.

### 8. Darwin signal weights — mulai 2026-09-19 12:23 UTC (ongoing)

Sistem Darwin auto-adjust bobot sinyal opportunity score berdasarkan
performa posisi. Bukan perubahan manual — otomatis, tersimpan di
`signal-weights.json`.

Periode: 2026-09-19 12:23 → 2026-09-21 14:33 (20 entri history, 22 recalc).

| Signal | Awal | Sekarang | Perubahan |
|---|---|---|---|
| organic_score | 1.000 | 0.767 | 13x adjust (decayed) |
| fee_tvl_ratio | 0.950 | 1.791 | 13x adjust (boosted) |
| volume | 0.903 | 0.513 | 11x adjust (decayed) |
| mcap | 1.103 | 1.712 | 09-21 9x adjust (boosted) |
| holder_count | 0.997 | 0.356 | 20x adjust (decayed) |
| volatility | 1.050 | 2.081 | 14x adjust (boosted) |
| smart_wallets_present | 1.000 | 1.000 | tidak pernah diubah |
| narrative_quality | 1.000 | 1.000 | tidak pernah diubah |
| study_win_rate | 1.000 | 1.000 | tidak pernah diubah |
| hive_consensus | 1.000 | 1.000 | tidak pernah diubah |

History lengkap per-event ada di `signal-weights.json` → `history[]`.

### 9. Batch 8 + v2.9.1 — 2026-09-19 22:41 – 23:11 UTC: Deploy min-age configurable

**Eksperimen key (dipulihkan):** `minDeployTokenAgeHours` ditambahkan ke
user-config.json pada 22:41 via `update_config` (nilai 2, lalu 6 — LLM
self-tune; saat itu masih v2.9.0, key valid di CONFIG_MAP dan tertulis ke
production file). Saat deploy v2.9.1 key dihapus dari CONFIG_MAP; keputusan
final: gate deploy umur token memakai `gmgn-config.json` →
`minTokenAgeHours` (derived, read-only, satu sumber dengan screener GMGN).

Backup: `.bak-batch8-1789858193` (22:49:53, saat key masih ada) → restart
22:51:08; `.bak-batch8b-1789859487` (23:11:27, setelah key dihapus) →
restart 23:11:28.

**Perubahan kode v2.9.1** (PATCH):
- `deploy-sizing.js`: gate umur deploy jadi configurable (dulu hardcoded 6 jam),
  matriks tier umur dihapus (sekarang `age_tier: null`, `multiplier: 1`).
- `config.js`: `risk.minDeployTokenAgeHours` dibaca dari gmgn-config (derived,
  read-only saat runtime).
- Efek: token umur 2-6 jam yang lolos AGE_CHECK tidak lagi diblokir saat deploy.

PRD: `prds/meridian-v2.9.1-configurable-deploy-min-age-prd.md`

### 10. v2.9.2 — 2026-09-20 00:34/00:44 UTC: PnL Resilience (12 keys baru)

**Pemicu:** stop-loss TIPPED-SOL (-40.44% settled, triggered -33.65%).
307-tick snapshot analysis mengungkap 4 issues.

12 config keys baru di section `pnl` — semua **code defaults** (tidak
ditulis ke user-config.json, tapi live-tunable via `update_config`):

| Key | Default | Fungsi |
|---|---|---|
| pnlDynamicCacheTtlEnabled | true | Toggle dynamic cache TTL |
| pnlDynamicCacheTtlMinSec | 15 | TTL minimum saat volatile |
| pnlDynamicCacheTtlMoveThresholdPct | 3 | Threshold pergerakan bin untuk shrink TTL |
| pnlDepositsMissingFallbackEnabled | true | Toggle fallback PnL price-proxy |
| pnlDepositsMissingFallbackMaxAgeMin | 10 | Umur maksimum posisi untuk fallback |
| pnlDepositsMissingFallbackFloorPct | 0 | Floor PnL fallback |
| pnlPositiveExitGraceTicks | 3 | Grace period positive-exit divergence |
| pnlPositiveExitGraceMinDerivedPct | 3 | PnL minimum untuk grace override |
| pnlBinSpikeFilterEnabled | false | Toggle bin-jump spike filter |
| pnlBinSpikeJumpThresholdPct | 5 | Threshold lonjakan PnL |
| pnlBinSpikeMinPriceChangePct | 1 | Perubahan harga minimum |
| pnlBinSpikeConfirmTicks | 3 | Tick konfirmasi spike |

Perubahan nilai default yang ter-efek: `depositCacheTtlSec` 300 → **60**
(hard default di `config.js`).

PRD: `prds/meridian-v2.9.2-pnl-resilience-prd.md`
Tests: `test/test-v292-pnl-resilience.js` (19 tests)

### 11. v2.9.3 — apply 2026-09-20 13:08 UTC: Multi-Interval Indicator Filter

| File | Key | Dari | Ke |
|---|---|---|---|
| user | chartIndicators.intervals | ["5_MINUTE"] | ["5_MINUTE", "15_MINUTE"] |

Alasan: Layer 2 indicator filter cuma cek supertrend 5-minute. Token bullish
di 15-minute (lolos GMGN Stage4) tapi bearish di 5-minute di-reject Layer 2.
TIPPED-SOL 61x reject, fomopay-SOL 26x, Aiden-SOL 11x. Dengan
`requireAllIntervals: false`, confirmed di salah satu interval cukup.

Hasil cycle pertama: Stage4 13→10 pass (sebelumnya 5-7), TIPPED-SOL di-deploy,
0 indicator rejections.

PRD: `prds/meridian-v2.9.3-multi-interval-indicator-prd.md`

### 12. v2.9.4 — apply 2026-09-20 22:26 UTC: Disable Daily Profit Cap Gate

| File | Key | Dari | Ke |
|---|---|---|---|
| user | dailyProfitCapEnabled | (tidak ada) | false |

Alasan: `DAILY_PROFIT_ACCOUNTING_BLOCKED` nyegel screening 3+ jam pada
2026-09-20 karena posisi baton-SOL `GWLcpqf8` gagal close (Step 2 blockhash
expired) dan reconciliation cuma scan tanpa retry. Flag `false` membuat
`authorizeDailyCap()` return `allow_entry: true` — semua 7 gate points
di-bypass. Reconciliation tetap jalan, telemetry tetap log.

PRD: `prds/meridian-v2.9.4-disable-daily-profit-cap-gate-prd.md`

---

### 13. Uji coba exit OOR — 2026-09-26 16:12 WIB (08:12 UTC)

`user-config.json`: `outOfRangeWaitMinutes` **90 → 60 menit**.
Backup sebelum perubahan: `user-config.json.bak-oor60-1790410336`.
Tujuan: membebaskan slot dan modal lebih cepat dari posisi yang tetap OOR
(tidak menghasilkan fee saat di luar range), supaya peluang deploy lain dapat
dipertimbangkan. Risiko: close sebelum posisi kembali in-range pada menit
60–90, biaya transaksi dan slippage. Ukur hasil close serta hasil deploy
pengganti sebelum menyimpulkan uji coba ini menguntungkan.

## Rekap: user-config.json (semua key yang berubah)

| Key | Original | Sekarang | Terakhir diubah | Alasan singkat |
|---|---|---|---|---|
| deployAmountSol | 0.5 | 0.3 | Batch 2 (09-18) | ukuran deploy lebih kecil |
| maxPositions | 3 | 4 | Batch 1 (09-18) | lebih banyak posisi paralel |
| minSolToOpen | 0.6 | 0.5 | Setup awal (09-18, pra-backup) | disesuaikan wallet kecil |
| maxDeployAmount | 10 | 4 | Setup awal (09-18, pra-backup) | disesuaikan wallet kecil |
| maxTvl | 150000 | 350000 | Batch 4 (09-19) | pool lebih besar |
| minVolume | 1000 | 500 | Batch 4 (09-19) | longgarkan volume |
| minOrganic | 45 | 40 | Batch 4 (09-19) | longgarkan organic |
| minQuoteOrganic | 35 | 30 | Batch 4 (09-19) | longgarkan quote organic |
| minMcap | 200000 | 50000 | Batch 7 (09-19) | reject dominan mcap < $75k |
| maxMcap | 7500000 | 15000000 | Batch 4 (09-19) | token lebih besar |
| minFeeActiveTvlRatio | 0.45 | 0.2 | Batch 1 (09-18) | pool yield rendah |
| maxFeeActiveTvlRatio | 7 | 10 | Batch 6 (09-19) | Prism-SOL fee/TVL ~8.6% |
| maxVolatility | 10 | 15 | Batch 1 (09-18) | volatilitas lebih tinggi |
| minTokenFeesSol | 8 | 5 | Batch 4 (09-19) | longgarkan fee minimum |
| maxBundlePct | 40 | 60 | Batch 5 (09-19) | longgarkan bundler |
| maxBotHoldersPct | 50 | 60 | Batch 4 (09-19) | longgarkan bot holders |
| maxTop10Pct | 60 | 70 | Batch 4 (09-19) | longgarkan top10 |
| minTokenAgeHours | 6 | 2 | Batch 7 (09-19) | reject dominan age < 3h |
| maxTokenAgeHours | 720 | 1680 | Batch 4 (09-19) | token lebih tua |
| athFilterPct | -10 | -15 | Batch 4 (09-19) | longgarkan ATH |
| trailingTriggerPct | 1 | 2 | Batch 3 (09-18 23:43) | trigger TP lebih tinggi |
| trailingDropPct | 0.75 | 2 | Batch 3 (09-18 23:43) | ruang trailing lebih lebar |
| chartIndicators.intervals | ["5_MINUTE"] | ["5_MINUTE","15_MINUTE"] | v2.9.3 (09-20) | 15-min bullish pass Layer 2 |
| dailyProfitCapEnabled | (tidak ada) | false | v2.9.4 (09-20) | bypass daily profit gate |

Total: **24 perubahan** (23 nilai + 1 key baru).

## Rekap: gmgn-config.json (semua key yang berubah)

| Key | Original | Sekarang | Terakhir diubah | Alasan singkat |
|---|---|---|---|---|
| minMcap | 200000 | 50000 | Batch 7 (09-19) | sinkron dengan user-config |
| maxMcap | 7500000 | 15000000 | Batch 4 (09-19) | sinkron user-config |
| minVolume | 1000 | 500 | Batch 4 (09-19) | sinkron user-config |
| minTokenAgeHours | 6 | 2 | Batch 7 (09-19) | sinkron + jadi sumber gate deploy (v2.9.1) |
| maxTokenAgeHours | 720 | 1680 | Batch 4 (09-19) | sinkron user-config |
| minTotalFeeSol | 8 | 3 | Batch 4 (09-19) | longgarkan fee minimum |
| athFilterPct | -10 | -15 | Batch 4 (09-19) | sinkron user-config |
| maxTop10HolderRate | 0.6 | 0.7 | Batch 4 (09-19) | longgarkan top10 |
| maxBundlerRate | 0.4 | 0.6 | Batch 5 (09-19) | longgarkan bundler |
| maxDevTeamHoldRate | 0.05 | 0.15 | Batch 3 (09-18 23:43) | longgarkan dev holdings |
| maxBotDegenRate | 0.7 | 0.8 | Batch 3 (09-18 23:43) | longgarkan bot degen |
| maxFreshWalletRate | 0.3 | 0.35 | Batch 7 (09-19) | fresh wallet 31-35% sering reject |
| maxSniperCount | 20 | 30 | Batch 4 (09-19) | longgarkan sniper count |

Total: **13 perubahan**.

## Grand total: 37 perubahan tuning + 12 keys baru (v2.9.2, code default) + kredensial

---

## Anomali Log: Test Suite vs Production

Saat membaca `logs/actions-*.jsonl` dan `logs/agent-*.log`, hati-hati:
**test suite menulis ke log yang sama** dengan agent live karena
`logger.js` menggunakan `LOG_DIR = "./logs"` (relative ke cwd) dan test
dijalankan dari repo root. Test juga menulis ke `lessons.json` (SELF-TUNED
entries dengan reason "test safe change").

**Sumber utama noise:** `test/test-executor-safety.js` (minBinStep=60,
maxDeployAmount=999) dan `test/test-v220-executor-provenance.js`
(minTokenAgeHours=5.999, minDeployTokenAgeHours=2) — keduanya memakai
isolated config via `MERIDIAN_USER_CONFIG_PATH` (temp dir), jadi config
produksi tidak tersentuh, tapi log/lessons tercemar.

Contoh noise yang TERLIHAT di log produksi tapi TIDAK mempengaruhi
production config:

| Event di log | Waktu | Penjelasan |
|---|---|---|
| `update_config minBinStep 50→60` "test safe change" | 09-19 22:42, 09-20 00:30, 00:32, 22:56 | test-executor-safety.js → isolated temp config |
| `SAFETY_BLOCK swap_token ... 9999 SOL` | 09-20 22:56 | test suite safety checks |
| `Tracked new position: TestPos1111...` | 09-20 22:56 | test suite fake positions |
| `Repaired deploy metadata for position-a` | 09-19 22:41 | test-base-mint-exposures.js |
| `update_config minTokenAgeHours 5.999` (SAFETY_BLOCK) | 09-19 22:41, 23:11, 23:17 | test-v220-executor-provenance.js |
| `update_config minDeployTokenAgeHours 2` → "unknown keys" | 09-19 23:11, 23:17 | test-v220 (post-v2.9.1: key memang sudah tidak valid) |
| `SELF-TUNED minBinStep=60` di lessons.json | 5 entri (09-19/09-20) | test suite menulis lessons.json |

Ciri pembeda: timestamp berdekatan <1 menit, event berurutan dengan fake
addresses (`TestPos1111`, `position-a`), dan reason "test". Production
`user-config.json` **tidak pernah** berisi `minBinStep=60` (terverifikasi
dari backup chain: selalu 50).

**Pengecualian (real, production):** eksperimen batch 8
`minDeployTokenAgeHours` 6→2→6 pada 09-19 22:41 (sebelum restart v2.9.1)
menulis ke production user-config.json + lessons.json (2 pasang entri,
tandatangan `_lastAgentTune` di backup batch8). Key dihapus di batch8b.
Tercatat di timeline entry #9.

---

## Convention Ke Depannya

1. **Setiap perubahan config manual** → catat di `CHANGES.md` (batch baru)
   dengan: tanggal, key, dari→ke, alasan, backup filename.
2. **Setiap versi kode dengan config change** → CHANGES.md + PRD +
   update dokumen ini (section timeline + tabel rekap).
3. **Backup sebelum edit**: `user-config.json.bak-<label>-<epoch>` dengan
   epoch = `date +%s`, langsung diikuti restart PM2 (marker apply).
4. Dokumen ini adalah **dokumen hidup** — setiap perubahan baru ditambahkan
   di bagian timeline.
