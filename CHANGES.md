# Catatan Perubahan Config — Meridian v2.9.4

## Uji coba OOR exit — 2026-09-26 16:12 WIB

| Config | Sebelum | Sesudah | Backup sebelum edit |
|---|---:|---:|---|
| `user-config.json`: `outOfRangeWaitMinutes` | 90 menit | 60 menit | `user-config.json.bak-oor60-1790410336` |

Hipotesis: posisi yang terus out-of-range tidak menghasilkan fee selama berada
di luar range; keluar 30 menit lebih cepat dapat membebaskan slot dan modal
untuk peluang deploy yang lebih potensial. Tradeoff: posisi yang kembali masuk
range pada menit ke-60–90 kehilangan peluang recovery dan fee berikutnya;
penutupan juga punya biaya serta risiko slippage. Ini uji coba, bukan bukti
bahwa semua posisi OOR tidak menguntungkan. Evaluasi waktu OOR, hasil close,
dan hasil deploy pengganti sebelum memutuskan mempertahankan ambang 60 menit.

Perubahan hanya pada waktu tunggu exit OOR; syarat exit lain tidak diubah.

Wallet: `37szXuEsvMQAZ1RAC3k2LJUdcbjLemgMqbFmAtaBvJot`
Server: `192.168.23.222` / Tailscale `100.126.82.118`
Tanggal catat: 2026-09-19 (terakhir diperbarui: 2026-09-21)

> Dokumen timeline kronologis lengkap + rekap semua perubahan config/filter
> instance live ini ada di **docs/CONFIG-HISTORY.md** (dokumen hidup —
> mencakup Batch 1-11, v2.9.1-v2.9.4, Darwin weights, anomali log test-suite,
> dan konvensi backup). CHANGES.md tetap menjadi tempat mencatat batch baru.

Semua backup config disimpan sebagai `*.bak-<label>-<epoch>` di folder ini.

---

## REKAP FINAL — Awal (upstream example) > Sekarang

### user-config.json

```
deployAmountSol      0.5       > 0.3
maxPositions         3         > 4
minSolToOpen         0.6       > 0.5
maxDeployAmount      10        > 4
maxTvl               150000    > 350000
minVolume            1000      > 500
minOrganic           45        > 40
minQuoteOrganic      35        > 30
minMcap              200000    > 50000
maxMcap              7500000   > 15000000
minFeeActiveTvlRatio 0.45      > 0.2
maxFeeActiveTvlRatio 7         > 10
maxVolatility        10        > 15
minTokenFeesSol      8         > 5
maxBundlePct         40        > 60
maxBotHoldersPct     50        > 60
maxTop10Pct          60        > 70
minTokenAgeHours     6         > 2
minDeployTokenAgeHours (baru)  > ikut gmgn-config minTokenAgeHours (=2), bukan user-config
maxTokenAgeHours     720       > 1680
athFilterPct         -10       > -15
trailingTriggerPct   1         > 2
trailingDropPct      0.75      > 2
chartIndicators.intervals ["5_MINUTE"] > ["5_MINUTE","15_MINUTE"]  (v2.9.3)
dailyProfitCapEnabled (baru)      > false   (v2.9.4)
```

Kredensial diisi dari kosong: rpcUrl, agentId, publicApiKey, telegramChatId, hiveMindApiKey

### gmgn-config.json

```
minMcap              200000    > 50000
maxMcap              7500000   > 15000000
minVolume            1000      > 500
minTokenAgeHours     6         > 2
maxTokenAgeHours     720       > 1680
minTotalFeeSol       8         > 3
athFilterPct         -10       > -15
maxTop10HolderRate   0.6       > 0.7
maxBundlerRate       0.4       > 0.6
maxDevTeamHoldRate   0.05      > 0.15
maxBotDegenRate      0.7       > 0.8
maxFreshWalletRate   0.3       > 0.35
maxSniperCount       20        > 30
```

Kredensial diisi dari kosong: apiKey

### Ringkasan
- user-config.json: **22 perubahan** nilai + 5 kredensial
- gmgn-config.json: **13 perubahan** nilai + 1 kredensial
- **Total: 35 perubahan tuning**

---

## user-config.json (daftar awal — historis)

```
deployAmountSol 0.5 > 0.3
maxPositions 3 > 4
minSolToOpen 0.6 > 0.5
maxDeployAmount 10 > 4
maxTvl 150000 > 350000
minVolume 1000 > 500
minOrganic 45 > 40
minQuoteOrganic 35 > 30
minMcap 200000 > 75000
maxMcap 7500000 > 15000000
minFeeActiveTvlRatio 0.45 > 0.2
maxVolatility 10 > 15
minTokenFeesSol 8 > 5
maxBundlePct 40 > 60
maxBotHoldersPct 50 > 60
maxTop10Pct 60 > 70
minTokenAgeHours 6 > 3
maxTokenAgeHours 720 > 1680
athFilterPct -10 > -15
trailingTriggerPct 1 > 2
trailingDropPct 0.75 > 2
```

## gmgn-config.json (daftar awal — historis)

```
minMcap 200000 > 75000
maxMcap 7500000 > 15000000
minVolume 1000 > 500
minTokenAgeHours 6 > 3
maxTokenAgeHours 720 > 1680
minTotalFeeSol 8 > 3
athFilterPct -10 > -15
maxTop10HolderRate 0.6 > 0.7
maxBundlerRate 0.4 > 0.6
maxDevTeamHoldRate 0.05 > 0.15
maxBotDegenRate 0.7 > 0.8
maxSniperCount 20 > 30
```

## Kredensial (diisi dari kosong, bukan perubahan nilai tuning)

```
user-config.json: rpcUrl, agentId, publicApiKey, telegramChatId, hiveMindApiKey
gmgn-config.json: apiKey
```

---

## Riwayat Batch

### Batch 1 — Deploy & screening awal
```
maxPositions 3 > 4
maxTvl 150000 > 200000
minFeeActiveTvlRatio 0.45 > 0.2
maxVolatility 10 > 15
```

Catatan koreksi (2026-09-21): `maxDeployAmount 10 > 4` dan `minSolToOpen 0.6 > 0.5`
ternyata terjadi PRA-backup pertama (22:55-23:24, bagian setup awal wallet kecil),
bukan Batch 1 — bukti: backup original 23:24:47 sudah berisi nilai baru.
Backup: `.bak-1789773887` (original, diambil SEBELUM batch ini)

### Batch 2 — Min deploy
```
deployAmountSol 0.5 > 0.3
```
Backup: `.bak-min03-1789773985`

### Batch 3 — Trailing TP & mcap
```
minMcap 200000 > 100000
trailingTriggerPct 1 > 2
trailingDropPct 0.75 > 2
```
Backup: `.bak-trail-1789775035`

### Batch 4 — Opsi A + B (perluas kandidat)
```
user: maxTvl 150000 > 350000
user: minVolume 1000 > 500
user: minOrganic 45 > 40
user: minQuoteOrganic 35 > 30
user: maxMcap 7500000 > 15000000
user: minTokenFeesSol 8 > 5
user: maxBundlePct 40 > 50
user: maxBotHoldersPct 50 > 60
user: maxTop10Pct 60 > 70
user: maxTokenAgeHours 720 > 1680
user: athFilterPct -10 > -15
gmgn: maxMcap 7500000 > 15000000
gmgn: minVolume 1000 > 500
gmgn: maxTokenAgeHours 720 > 1680
gmgn: minTotalFeeSol 5 > 3
gmgn: athFilterPct -10 > -15
gmgn: maxTop10HolderRate 0.6 > 0.7
gmgn: maxBundlerRate 0.4 > 0.5
gmgn: maxSniperCount 20 > 30
```
Backup: `.bak-optab-1789778893`

### Batch 5 — Longgarkan lagi
```
user: minTokenAgeHours 6 > 3
user: minMcap 100000 > 75000
user: maxBundlePct 50 > 60
gmgn: minTokenAgeHours 6 > 3
gmgn: minMcap 100000 > 75000
gmgn: maxBundlerRate 0.5 > 0.6
```
Backup: `.bak-loosen-1789783622`

### Batch 6 — Fee/TVL ceiling (Prism-SOL)
```
user: maxFeeActiveTvlRatio 7 > 10
```
Alasan: Prism-SOL (mint `5zNmPYCm724a7HLE8FXB2d6R3BbsuPSjzNAxBmkHpump`) di-reject
`[FEE_TVL_CEILING]` dengan fee/TVL ~8.59–11.0% > max 7% (over-pumped). Naik ke 10
meloloskan Prism saat fee/TVL ~8.6%, belum tentu saat ~10–11%.
Cara: edit file + `pm2 restart meridian`. Verifikasi API live = 10.
Backup: `.bak-feetvl-1789786995`

### Batch 7 — Longgarkan mcap, age, fresh wallet (analisis reject dominan)
```
user: minMcap 75000 > 50000
user: minTokenAgeHours 3 > 2
gmgn: minMcap 75000 > 50000
gmgn: minTokenAgeHours 3 > 2
gmgn: maxFreshWalletRate 0.3 > 0.35
```
Alasan: analisis 28 siklus (03:03→10:50) — reject dominan S1 = `mcap < $75k` (2.040x)
dan `age < 3h` (1.650x). Di tahap S2+, `fresh wallets > 30%` (19x, nilai 34.5–38%).
Target: kandidat mcap $50–75k dan umur 2–3h; fresh wallet 31–35%.
Cara: edit kedua file + `pm2 restart meridian`. Verifikasi API live OK.
Backup: `.bak-batch7-1789815246` (user + gmgn)

---

## Batch 8 — Deploy min-age jadi configurable + hapus matriks tier umur (v2.9.1)

```
gmgn: minTokenAgeHours 2   (sudah 2; sekarang juga jadi sumber gate deploy)
user: TIDAK ada key baru
```

Alasan: gate umur minimum saat deploy (`token_below_minimum_age`) di-hardcode 6 jam
di `deploy-sizing.js`, tidak bisa dikonfigurasi dan berlaku tanpa peduli
`ageAwareSizingEnabled`. Ini bertabrakan dengan screener yang memakai
`minTokenAgeHours=2` — token 2–6 jam lolos AGE_CHECK tapi tetap diblokir saat deploy.
Log mencatat `token_age_hours:null`/`age_tier:null` karena reject terjadi sebelum
perhitungan tier.

Keputusan sumber config: TIDAK menambah key baru di `user-config.json`. Gate deploy
langsung memakai **`gmgn-config.json` → `minTokenAgeHours`** (satu sumber dengan
screener GMGN), jadi floor screening dan floor deploy tidak bisa beda.

Perubahan kode (v2.9.1 PATCH — lihat `prds/meridian-v2.9.1-configurable-deploy-min-age-prd.md`):
- `deploy-sizing.js` `applyBaseMintAgeAwareSizing`:
  - tambah param `minDeployTokenAgeHours` (default 6, fail-safe);
  - gate `tokenAgeHours < minDeployTokenAgeHours` (dulu hardcode `< 6`);
  - plafon minimum `maxTokenAgeHours` ikut turun ke `minDeployTokenAgeHours`;
  - hapus total matriks tier `6_to_lt_12h`/`12_to_lt_24h`/`gte_24h` + multiplier
    first/repeat (sekarang `age_tier:null`, `multiplier:1`, full canonical size);
  - `exposure_classification` (first/repeat) tetap dipertahankan sebagai telemetri.
- `config.js` `risk`: `minDeployTokenAgeHours: gmgnValue("minTokenAgeHours","gmgnMinTokenAgeHours",2)`
  (dibaca dari `gmgn-config.json`, BUKAN `user-config.json`).
- `tools/dlmm.js`: kedua call `recomputeFinalBaseMintAgePolicy` meneruskan nilai config.
- `tools/executor.js`: TIDAK menambah mapping `update_config` (key derived, read-only
  saat runtime). Key standalone `minDeployTokenAgeHours` ditolak sebagai `unknown`.
- Guard "mandatory 6 hour minimum" (`executor.js:2057-2066`) TIDAK diubah; tetap
  menjaga key screening (`minTokenAgeHours`/`gmgnMinTokenAgeHours`). Nilai file
  gmgn-config (2) yang dipakai kedua floor.

Verifikasi: `node --check` semua file; test suite penuh lulus di isolated runner `/work`
(`npm test` exit 0; chain `test:v231..v236` exit 0). Runtime setelah restart:
`/api/config` → user-config tanpa key, `gmgn-config.minTokenAgeHours = 2`,
`config.risk.minDeployTokenAgeHours = 2`. Uji langsung policy: umur 2.5h/6h/10h →
`age_adjusted` full size 1.0 SOL (tier null, multiplier 1); umur 1.5h → blok
`token_below_minimum_age`.

Cara: pastikan `gmgn-config.json` `minTokenAgeHours: 2` + `pm2 restart meridian`.
Verifikasi API live OK.
Backup: `.bak-batch8-1789858193` (user, saat percobaan key baru), `.bak-batch8b-*`
(user, setelah key baru dihapus)

---

## Batch 9 — v2.9.2 PnL Resilience (2026-09-20)

**PRD:** `prds/meridian-v2.9.2-pnl-resilience-prd.md`

**Analisis pemicu:** Stop-loss TIPPED-SOL (-40.44% settled, triggered -33.65%).
307-tick snapshot analysis mengungkap 3 issues:

### Change 1: Dynamic Cache TTL (Issue #2)
`config.pnl.depositCacheTtlSec` default 300 → **60s**. Saat bin bergerak cepat
(>= threshold), TTL otomatis turun ke **15s** untuk reported PnL yang lebih fresh.
Config keys baru:
- `pnlDynamicCacheTtlEnabled` (bool, default true)
- `pnlDynamicCacheTtlMinSec` (int, default 15)
- `pnlDynamicCacheTtlMoveThresholdPct` (int, default 3)
Files: `config.js`, `tools/pnl.js` (`computeEffectiveTtlMs`), `tools/executor.js`

### Change 2: depositsMissing Fallback PnL (Issue #1)
Saat `depositsMissing=true` untuk posisi baru (< 10 menit), hitung PnL pakai
harga token (deploy price vs current price). `pnl_pct_suspicious = false` →
TP/trailing bisa jalan. SL tetap jalan dari nilai fallback (kalau negatif).
Config keys baru:
- `pnlDepositsMissingFallbackEnabled` (bool, default true)
- `pnlDepositsMissingFallbackMaxAgeMin` (int, default 10)
- `pnlDepositsMissingFallbackFloorPct` (int, default 0)
Files: `config.js`, `tools/pnl.js` (`buildPosition`), `state.js`
(`repairTrackedDeployMetadata` → `deploy_price_x_usd`/`deploy_sol_usd`),
`tools/executor.js`, `logger.js` (`pnl_fallback` field)

### Change 3: Positive-Exit Grace Period (Issue #3)
Kalau `cross_source_divergence` nge-blok exit, kasih 3 tick grace period.
Kalau derived PnL tetap ≥3% selama 3 tick, force refresh + override block →
exit diizin-kan. SL tidak terpengaruh.
Config keys baru:
- `pnlPositiveExitGraceTicks` (int, default 3)
- `pnlPositiveExitGraceMinDerivedPct` (int, default 3)
Files: `config.js`, `index.js` (`coordinatePositiveExit`), `tools/pnl.js`
(`requestMeteoraPnlRefresh` force=true), `tools/executor.js`, `logger.js`
(`positive_exit_override` + `positive_exit_grace_count` fields)

### Roadmap (Issue #4): Bin-Jump Spike Filter
Tidak diimplementasi di v2.9.2. Akan dikerjakan setelah #1-#3 divalidasi.

### Change 4: Bin-Jump Spike Filter (Issue #4)
**Status:** implemented, default OFF (`pnlBinSpikeFilterEnabled: false`)

Saat derived PnL naik >5% dalam 1 tick tapi harga token berubah <1%, tandai
sebagai `bin_driven_spike`. Tick yang ditandai spike akan di-blok dari
positive-exit authority (`block_code: "bin_driven_spike"`) sampai konfirmasi
3 tick berturut-turut. SL tidak terpengaruh.
Config keys baru:
- `pnlBinSpikeFilterEnabled` (bool, default false)
- `pnlBinSpikeJumpThresholdPct` (int, default 5)
- `pnlBinSpikeMinPriceChangePct` (int, default 1)
- `pnlBinSpikeConfirmTicks` (int, default 3)
Files: `config.js`, `tools/pnl.js` (`detectBinSpike` + `_spikeTracker`),
`positive-exit-authority.js` (`isStructurallyEligible`), `tools/executor.js`,
`logger.js` (`bin_driven_spike` + `bin_spike_confirm_count` + `bin_spike_detected`)

### Total 9 config keys baru, semua di section `pnl`, semua live-tunable.
### Tests: `test/test-v292-pnl-resilience.js` (19 tests, all pass)
### Version bump: 2.9.1 → 2.9.2 (package.json, package-lock.json, dashboard/*)

---

## Batch 10 — v2.9.3 Multi-Interval Indicator Filter (2026-09-20)

**PRD:** `prds/meridian-v2.9.3-multi-interval-indicator-prd.md`

**Masalah:** Layer 2 indicator filter (`confirmIndicatorPreset` di
`tools/chart-indicators.js`) cuma cek supertrend di 5-minute interval.
Token yang bullish di 15-minute (lolos GMGN Stage4 Layer 1) tapi bearish
di 5-minute (kena reject di Layer 2) tidak bisa di-deploy. TIPPED-SOL
di-reject 61x, fomopay-SOL 26x, Aiden-SOL 11x.

**Solusi:** Tambah `15_MINUTE` ke `chartIndicators.intervals`:
`["5_MINUTE"]` → `["5_MINUTE", "15_MINUTE"]`. Karena
`requireAllIntervals: false`, confirmed di salah satu interval cukup
lolos. Token bearish di 5-min tapi bullish di 15-min sekarang pass.

**Config change:**
- `user-config.json` `chartIndicators.intervals`: `["5_MINUTE"]` → `["5_MINUTE", "15_MINUTE"]`

**Nol kode change** — function `confirmIndicatorPreset` sudah support
multiple intervals sejak awal. Cuma config value yang diubah.

**Safety nets tetap aktif:**
- Layer 1 GMGN Stage4 (`requireBullishSupertrend: true` di 15-min)
- `rejectAlreadyAtBottom` (RSI < 35 + below lower BB)
- Semua filter fundamental (TVL, fee/TVL, mcap, holders, bundler, dll)
- SL -20%, trailing TP, stagnation exit

**Hasil cycle pertama (13:08 UTC):**
- Stage4: 13 → 10 pass (sebelumnya 13 → 5-7)
- Stage5: 10 → 10 candidates (sebelumnya 3-7)
- TIPPED-SOL di-deploy (sebelumnya 61x reject)
- 0 Indicator rejected log

### Version bump: 2.9.2 → 2.9.3 (package.json, package-lock.json, dashboard/*)

---

## Batch 11 — v2.9.4: Disable Daily Profit Cap Gate (2026-09-20)

### Masalah

`DAILY_PROFIT_ACCOUNTING_BLOCKED` (`daily_profit_accounting_invalid`) nyegel
screening selama 3+ jam pada 2026-09-20 karena posisi baton-SOL `GWLcpqf8`
gagal close (Step 2 blockhash expired). Pending marker tetap di `lessons.json`,
reconciliation cuma scan (tidak retry close), jadi screening stuck sampai
manual close.

Selain itu, `daily_realized_profit_cap_reached` ($1000 cap) juga berpotensi
nyegel screening di hari yang profitable.

### Solusi

Tambah flag `dailyProfitCapEnabled` di `user-config.json`. Kalau `false`,
`authorizeDailyCap()` langsung return `allow_entry: true` — skip cap check
+ accounting check. Semua 7 gate points (index.js x3, executor.js x1,
dlmm.js x3) di-bypass. Reconciliation tetap jalan, telemetry tetap log.

### Perubahan

| File | Change |
|---|---|
| `user-config.json` | Add `"dailyProfitCapEnabled": false` |
| `daily-realized-profit-cap.js` | Early-return di `authorizeDailyCap()` saat `dailyProfitCapEnabled === false` |
| `test/test-daily-realized-profit-cap.js` | Add test: disabled flag allows entry regardless of pending/cap |
| `test/test-executor-safety.js` | Add `dailyProfitCapEnabled: true` to isolated test config |
| `package.json` | Version bump 2.9.3 -> 2.9.4 |

### Test results

- `test-daily-realized-profit-cap.js`: 25 tests pass (including new disabled-flag test)
- `test-executor-safety.js`: 50 tests pass
- `test-screening-blackout.js`: pass
- `test-v214-enforcement-gaps.js`: pass
- `test-v220-final-deploy-integration.js`: pass

### Version bump: 2.9.3 -> 2.9.4 (package.json)

---

## Daftar Backup

```
user-config.json.bak-1789773887        original upstream
user-config.json.bak-min03-1789773985  sebelum batch 2 (berisi batch 1)
user-config.json.bak-trail-1789775035  sebelum batch 3
user-config.json.bak-optab-1789778893  sebelum batch 4
user-config.json.bak-loosen-1789783622 sebelum batch 5
user-config.json.bak-feetvl-1789786995 sebelum batch 6
user-config.json.bak-batch7-1789815246 sebelum batch 7
user-config.json.bak-batch8-1789858193 sebelum batch 8 (percobaan key baru)
user-config.json.bak-batch8b-*         sebelum batch 8 (key baru dihapus, sumber = gmgn)
gmgn-config.json.bak-1789773887        original upstream
gmgn-config.json.bak-optab-1789778893  sebelum batch 4
gmgn-config.json.bak-loosen-1789783622 sebelum batch 5
gmgn-config.json.bak-batch7-1789815246 sebelum batch 7
```
# v1.1.0 — Recovery Guard

Live drawdown recovery exit (arm -5%, exit 0%, two distinct fresh observations),
persistent armed evidence, priority-preserving poller integration and dashboard
runtime status. See docs/RELEASE-v1.1.0.md.
# 1.2.1 — 2026-11-02

- Enforce the current eligible shortlist before automatic screening deployment.
- Require fresh Meteora base-token organic evidence at executor preflight; reject
  below-minimum, missing or malformed scores when minOrganic is enabled.
- Preserve pool volume validation and existing freshness/identity safeguards.
- PRD: `prds/2026-11-02-entry-eligibility-enforcement.md`.
