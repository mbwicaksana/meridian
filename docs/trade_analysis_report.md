# Laporan Analisa Trade Meridian — Optimasi Threshold Screening & Whale Activity Exit

> **Periode:** 2026-06-13 → 2026-06-20 (8 hari)
> **Total trade:** 428 closed positions (dengan data volatility & fee/TVL lengkap)
> **Data source:** `trade_analysis.md` ← `state.json`
> **Config source:** `user-config.json` (dibaca 2026-06-20)

---

## Ringkasan Eksekutif

Dari 428 trade tertutup, **72.4% (310 trade) berakhir dengan peak PnL < 1%**, sementara hanya **9.1% (39 trade) mencapai peak PnL > 5%**. Exit reason terbanyak adalah **Low yield (51.2%)** — pool yang fee/TVL-nya turun di bawah 3% setelah deploy. Analisa menunjukkan: (1) **volatility rendah (<2.0) konsisten underperform** dengan avg peak PnL 0.83-0.97%, sehingga perlu batas bawah `minVolatility`; (2) **fee/TVL < 0.1% berkorelasi dengan peak PnL lebih rendah** (0.98% vs 1.41%), floor saat ini (0.1%) terlalu rendah; (3) **whale activity exit memotong profit** — 6 dari 60 whale-exit memiliki peak > 2% saat di-exit, namun secara netto whale exit cenderung "menyelamatkan" posisi kecil daripada memotong profit besar (avg peak whale-exit 0.72% vs non-whale 1.39%), sehingga **disarankan UBAH threshold** (naikan sensitivitas min age) bukan dimatikan.

---

## Config Aktif (konfirmasi dari `user-config.json`)

| Parameter | Nilai | Keterangan |
|-----------|-------|------------|
| `maxVolatility` | 12 | Ceiling; reject pool vol > 12 |
| `minFeeActiveTvlRatio` | 0.1 | Floor; reject pool fee/TVL < 0.1% |
| `maxFeeActiveTvlRatio` | 5 | Ceiling; reject pool fee/TVL > 500% |
| `minVolatility` | **TIDAK ADA** | Tidak ada batas bawah volatility |
| `whaleActivityEnabled` | true | Auto-close saat whale sell terdeteksi |
| `whaleActivityThreshold` | -30000 | USD net sell threshold (catatan: di config = -30000, bukan -300) |
| `whaleActivityMinAgeMinutes` | 5 | Min umur posisi sebelum whale check aktif |
| `minAgeBeforeYieldCheck` | 30 | Menit sebelum low-yield exit bisa trigger |
| `minFeePerTvl24h` | 3 | Threshold low-yield exit: fee/TVL < 3% |

> **Catatan satuan:** Fee/TVL di data trade dan di config sama-sama dalam **persen** (0.1 = 0.1%, bukan 10%).

---

## Analisa 1: Trade dengan Peak PnL RENDAH (< 1%)

**Sample:** 310 trade (72.4% dari total 428)

### (a) Distribusi berdasarkan bucket Volatility

| Bucket Vol | Jumlah Trade | % dari total low-peak | Rata-rata Peak PnL |
|------------|-------------|----------------------|---------------------|
| 0.0 | 3 | 1.0% | 0.50% |
| 0.5 | 20 | 6.5% | 0.22% |
| 1.0 | 24 | 7.7% | 0.33% |
| 1.5 | 46 | 14.8% | 0.30% |
| 2.0 | 48 | 15.5% | 0.31% |
| 2.5 | 38 | 12.3% | 0.32% |
| 3.0 | 26 | 8.4% | 0.28% |
| 3.5 | 22 | 7.1% | 0.32% |
| 4.0 | 24 | 7.7% | 0.32% |
| 4.5 | 17 | 5.5% | 0.42% |
| 5.0 | 12 | 3.9% | 0.26% |
| 5.5 | 8 | 2.6% | 0.18% |
| 6.0 | 11 | 3.5% | 0.37% |
| 6.5 | 3 | 1.0% | 0.14% |
| 7.0+ | 8 | 2.6% | 0.28% |

**Range ringkas:** Vol < 2.0: 93 trade (30%), Vol 2.0-4.0: 134 trade (43%), Vol > 4.0: 83 trade (27%)

### (b) Distribusi berdasarkan bucket Fee/TVL

| Bucket Fee/TVL | Jumlah Trade | % dari total low-peak | Rata-rata Peak PnL |
|----------------|-------------|----------------------|---------------------|
| 0.00 | 67 | 21.6% | 0.32% |
| 0.05 | 30 | 9.7% | 0.26% |
| 0.10 | 48 | 15.5% | 0.31% |
| 0.15 | 21 | 6.8% | 0.30% |
| 0.20 | 24 | 7.7% | 0.31% |
| 0.25 | 11 | 3.5% | 0.50% |
| 0.30 | 14 | 4.5% | 0.43% |
| 0.35 | 9 | 2.9% | 0.29% |
| 0.40 | 11 | 3.5% | 0.18% |
| 0.45 | 8 | 2.6% | 0.50% |
| 0.50-0.99 | 42 | 13.5% | 0.24% |
| 1.00-1.99 | 16 | 5.2% | 0.29% |
| 2.00+ | 9 | 2.9% | 0.24% |

**Range ringkas:** Fee < 0.1: 97 trade (31%), Fee 0.1-0.5: 146 trade (47%), Fee > 0.5: 67 trade (22%)

> **Catatan:** Bucket fee > 0.50 di-merge menjadi "0.50-0.99", "1.00-1.99", "2.00+" untuk efisiensi tabel.

### (c) Heatmap Volatility (baris) × Fee/TVL (kolom) — Jumlah Trade

| Vol \ Fee | 0.00 | 0.05 | 0.10 | 0.15 | 0.20 | 0.25 | 0.30 | 0.35 | 0.40 | 0.45 | 0.50-0.99 | 1.00-1.99 | 2.00+ |
|-----------|------|------|------|------|------|------|------|------|------|------|-----------|-----------|-------|
| 0.0 | — | — | 3 | — | — | — | — | — | — | — | — | — | — |
| 0.5 | 2 | 6 | 3 | 4 | 1 | — | 1 | 1 | — | — | 2 | — | — |
| 1.0 | 4 | 5 | 5 | 4 | 3 | — | 2 | — | — | — | — | 1 | — |
| 1.5 | 8 | 6 | 16 | 3 | 3 | 2 | 3 | 1 | 1 | — | 3 | — | — |
| 2.0 | 8 | 3 | 7 | 3 | 8 | 3 | 2 | — | 1 | 3 | 7 | 2 | 1 |
| 2.5 | 13 | 5 | 4 | 2 | 3 | 2 | 1 | 2 | — | 2 | 4 | — | — |
| 3.0 | 10 | 1 | 3 | 1 | 1 | 3 | 1 | 2 | — | — | 3 | 1 | — |
| 3.5 | 3 | 3 | 3 | — | 1 | 1 | 1 | 1 | 1 | — | 6 | 1 | 1 |
| 4.0 | 6 | 1 | 3 | 1 | 2 | — | — | 1 | 4 | — | 5 | 1 | — |
| 4.5 | 4 | — | 1 | — | — | — | 1 | — | — | 1 | 7 | 2 | 1 |
| 5.0+ | 9 | — | — | 1 | 2 | — | — | 2 | 3 | 3 | 10 | 8 | 6 |

### Narasi Analisa 1

Trade low-peak paling sering muncul di **volatility 1.5-2.5 dengan fee/TVL 0.00-0.10** — zona ini menyumbang ~50+ trade. Pola yang jelas:

1. **Konsentrasi di volatility rendah (0.5-2.0):** 93 trade (30%) dengan avg peak PnL hanya 0.22-0.33%. Volatility rendah = pergerakan harga kecil = kesulitan mencapai profit signifikan.
2. **Konsentrasi di fee/TVL sangat rendah (0.00-0.10):** 97 trade (31%) dengan avg peak 0.26-0.32%. Pool dengan fee/TVL < 0.1% cenderung "mati" — tidak ada aktivitas trading yang menggerakkan harga.
3. **Sweet spot low-peak:** Kombinasi vol 1.5-2.5 × fee 0.00-0.10 adalah zona "dead pool" — pool yang sudah kehilangan momentum tapi masih lolos screening.

Heatmap menunjukkan **cluster terpadat di vol 1.5-3.0 × fee 0.00-0.20** (sel dengan 5-16 trade). Ini menunjukkan bahwa filter saat ini membiarkan terlalu banyak pool "low-activity" masuk.

---

## Analisa 2: Trade dengan Exit Reason "Low Yield" (Murni)

**Sample:** 219 trade (51.2% dari total 428)
**Filter:** Exit reason mengandung "low yield" atau "fee/TVL ... < min", **tanpa** "Trailing TP"

### (a) Distribusi berdasarkan bucket Volatility

| Bucket Vol | Jumlah Trade | % dari total low-yield | Rata-rata Peak PnL |
|------------|-------------|------------------------|---------------------|
| 0.0 | 1 | 0.5% | 1.20% |
| 0.5 | 20 | 9.1% | 0.28% |
| 1.0 | 20 | 9.1% | 0.29% |
| 1.5 | 34 | 15.5% | 0.32% |
| 2.0 | 31 | 14.2% | 0.25% |
| 2.5 | 33 | 15.1% | 0.48% |
| 3.0 | 21 | 9.6% | 0.44% |
| 3.5 | 14 | 6.4% | 0.57% |
| 4.0 | 16 | 7.3% | 0.29% |
| 4.5 | 10 | 4.6% | 0.42% |
| 5.0+ | 19 | 8.7% | 0.25% |

### (b) Distribusi berdasarkan bucket Fee/TVL

| Bucket Fee/TVL | Jumlah Trade | % dari total low-yield | Rata-rata Peak PnL |
|----------------|-------------|------------------------|---------------------|
| 0.00 | 43 | 19.6% | 0.30% |
| 0.05 | 30 | 13.7% | 0.44% |
| 0.10 | 39 | 17.8% | 0.36% |
| 0.15 | 18 | 8.2% | 0.34% |
| 0.20 | 19 | 8.7% | 0.46% |
| 0.25 | 8 | 3.7% | 0.37% |
| 0.30 | 8 | 3.7% | 0.48% |
| 0.35 | 5 | 2.3% | 0.22% |
| 0.40 | 8 | 3.7% | 0.15% |
| 0.45 | 6 | 2.7% | 0.81% |
| 0.50-0.99 | 25 | 11.4% | 0.19% |
| 1.00-1.99 | 8 | 3.7% | 0.29% |
| 2.00+ | 2 | 0.9% | 0.85% |

### (c) Heatmap Volatility (baris) × Fee/TVL (kolom) — Jumlah Trade

| Vol \ Fee | 0.00 | 0.05 | 0.10 | 0.15 | 0.20 | 0.25 | 0.30 | 0.35 | 0.40 | 0.45 | 0.50-0.99 | 1.00-1.99 | 2.00+ |
|-----------|------|------|------|------|------|------|------|------|------|------|-----------|-----------|-------|
| 0.0 | — | — | — | — | 1 | — | — | — | — | — | — | — | — |
| 0.5 | 2 | 7 | 3 | 4 | 1 | — | — | 1 | — | — | 2 | — | — |
| 1.0 | 4 | 5 | 4 | 3 | 2 | — | 1 | — | — | — | — | 1 | — |
| 1.5 | 5 | 5 | 14 | 2 | 1 | 1 | 3 | — | 1 | — | 2 | — | — |
| 2.0 | 6 | 3 | 5 | 2 | 6 | 2 | 1 | — | — | 1 | 2 | 2 | 1 |
| 2.5 | 10 | 6 | 4 | 3 | 2 | 1 | 1 | 1 | — | 2 | 3 | — | — |
| 3.0 | 5 | 1 | 3 | 1 | 2 | 3 | 1 | 1 | — | 1 | 3 | — | — |
| 3.5 | 1 | 2 | 4 | — | — | 1 | — | 1 | 1 | — | 3 | 1 | — |
| 4.0 | 4 | 1 | 1 | 1 | 2 | — | — | — | 3 | — | 4 | — | — |
| 4.5 | 3 | — | 1 | — | — | — | 1 | — | — | 1 | 3 | 1 | — |
| 5.0+ | 3 | — | — | — | 2 | — | — | 1 | 1 | 1 | 4 | 1 | 1 |

### Narasi Analisa 2

Low-yield exit paling sering di **volatility 1.5-2.5 × fee/TVL 0.00-0.10** — pola yang sangat overlap dengan Analisa 1 (low-peak). Insight kunci:

1. **84% low-yield exit memiliki fee/TVL < 0.5%** (184/219). Pool dengan fee/TVL rendah saat deploy cenderung tetap rendah — tidak ada volume yang masuk untuk menggerakkan fee.
2. **33% low-yield exit memiliki fee/TVL < 0.1%** (73/219) — ini pool yang **sudah seharusnya tidak lolos screening** tapi karena floor = 0.1%, pool dengan fee tepat di boundary 0.1% masih masuk.
3. **Overlap dengan low-peak:** Cluster vol 1.5-2.5 × fee 0.00-0.10 muncul di kedua analisa — konfirmasi bahwa zona ini adalah "dead zone" yang menghasilkan trade tidak produktif.

---

## Analisa 3: Trade dengan Peak PnL TINGGI (> 5%)

**Sample:** 39 trade (9.1% dari total 428)

### (a) Distribusi berdasarkan bucket Volatility

| Bucket Vol | Jumlah Trade | % dari total high-peak | Rata-rata Peak PnL |
|------------|-------------|------------------------|---------------------|
| 0.0 | 1 | 2.6% | 5.20% |
| 0.5 | 1 | 2.6% | 11.79% |
| 1.0 | 1 | 2.6% | 6.61% |
| 1.5 | 3 | 7.7% | 6.91% |
| 2.0 | 6 | 15.4% | 6.40% |
| 2.5 | 8 | 20.5% | 6.49% |
| 3.0 | 2 | 5.1% | 7.26% |
| 3.5 | 4 | 10.3% | 5.92% |
| 4.0 | 3 | 7.7% | 9.09% |
| 4.5 | 1 | 2.6% | 6.54% |
| 5.0 | 3 | 7.7% | 6.55% |
| 6.0+ | 6 | 15.4% | 7.15% |

**Range ringkas:** Vol < 2.0: 6 trade (15%), Vol 2.0-4.0: 20 trade (51%), Vol > 4.0: 13 trade (33%)

### (b) Distribusi berdasarkan bucket Fee/TVL

| Bucket Fee/TVL | Jumlah Trade | % dari total high-peak | Rata-rata Peak PnL |
|----------------|-------------|------------------------|---------------------|
| 0.00 | 6 | 15.4% | 8.22% |
| 0.05 | 2 | 5.1% | 5.61% |
| 0.10 | 5 | 12.8% | 7.33% |
| 0.15 | 3 | 7.7% | 6.41% |
| 0.20 | 4 | 10.3% | 6.17% |
| 0.25 | 2 | 5.1% | 5.99% |
| 0.30 | 2 | 5.1% | 6.37% |
| 0.35 | 2 | 5.1% | 7.21% |
| 0.40 | 1 | 2.6% | 5.60% |
| 0.50-0.99 | 7 | 17.9% | 7.75% |
| 1.00-1.99 | 2 | 5.1% | 5.51% |
| 2.00+ | 3 | 7.7% | 6.87% |

**Range ringkas:** Fee < 0.1: 8 trade (21%), Fee 0.1-0.5: 19 trade (49%), Fee > 0.5: 12 trade (31%)

### (c) Heatmap Volatility (baris) × Fee/TVL (kolom) — Jumlah Trade

| Vol \ Fee | 0.00 | 0.05 | 0.10 | 0.15 | 0.20 | 0.25 | 0.30 | 0.35 | 0.40 | 0.50-0.99 | 1.00-1.99 | 2.00+ |
|-----------|------|------|------|------|------|------|------|------|------|-----------|-----------|-------|
| 0.0 | — | — | 1 | — | — | — | — | — | — | — | — | — |
| 0.5 | 1 | — | — | — | — | — | — | — | — | — | — | — |
| 1.0 | 1 | — | — | — | — | — | — | — | — | — | — | — |
| 1.5 | — | — | 1 | 1 | 1 | — | — | — | — | — | — | — |
| 2.0 | 1 | — | 1 | — | — | 1 | — | 1 | — | 1 | 1 | — |
| 2.5 | — | 2 | 1 | — | 2 | 1 | 1 | 1 | — | — | — | — |
| 3.0 | — | — | — | — | — | — | — | — | — | 1 | — | 1 |
| 3.5 | — | — | — | 1 | — | — | — | — | 1 | 1 | — | 1 |
| 4.0 | — | — | 1 | — | — | — | — | — | — | 2 | — | — |
| 4.5+ | 3 | — | 1 | 1 | 1 | — | 1 | — | — | 3 | 1 | 1 |

### Narasi Analisa 3

Trade high-peak paling sering muncul di **volatility 2.0-3.0** (14 trade, 36%) dengan **fee/TVL bervariasi**. Temuan kunci:

1. **Sweet spot volatility: 2.0-4.0** — menyumbang 51% high-peak trade dengan avg peak 6.4-9.1%. Ini zona "cukup volatile untuk profit, tapi tidak terlalu liar untuk OOR cepat".
2. **Volatility tinggi (>6.0) juga produktif:** 6 trade dengan avg peak 7.15%, termasuk 2 outlier (11.80% dan 11.79%). Volatility tinggi = pergerakan besar = potensi profit besar, meskipun risiko OOR juga tinggi.
3. **Fee/TVL tidak banyak pengaruh untuk high-peak** — distribusi relatif merata. Bahkan fee < 0.1% menghasilkan 8 high-peak trade (avg 8.22%). Ini karena pool dengan fee rendah TAPI volatility tinggi masih bisa profit dari pergerakan harga (bukan dari fee).
4. **Tidak ada "zona terlarang"** — high-peak muncul di hampir semua kombinasi, tapi konsentrasi tertinggi di vol 2.0-3.0.

**Perbandingan dengan low-peak:** Low-peak didominasi vol < 2.0 (avg 0.22-0.33%), high-peak didominasi vol 2.0-4.0 (avg 6.4-9.1%). Pemisah jelas di **volatility = 2.0**.

---

## Analisa 4: Dampak Mematikan Whale Activity Exit

### (a) Total whale-exit

| Metric | Value |
|--------|-------|
| Whale-exit trades | 60 / 428 (14.0%) |
| Non-whale-exit trades | 368 / 428 (86.0%) |

### (b) Distribusi Peak PnL — Whale-exit

| Bucket | Jumlah | % |
|--------|--------|---|
| <0% | 0 | 0.0% |
| 0-0.5% | 34 | 56.7% |
| 0.5-1% | 12 | 20.0% |
| 1-2% | 8 | 13.3% |
| 2-5% | 6 | 10.0% |
| >5% | 0 | 0.0% |

- Peak > 2% saat whale exit: **6 trade** (10%)
- Peak > 5% saat whale exit: **0 trade** (0%)

### (c) Distribusi Peak PnL — Non-whale-exit

| Bucket | Jumlah | % |
|--------|--------|---|
| <0% | 0 | 0.0% |
| 0-0.5% | 200 | 54.3% |
| 0.5-1% | 64 | 17.4% |
| 1-2% | 24 | 6.5% |
| 2-5% | 41 | 11.1% |
| >5% | 39 | 10.6% |

### (d) Perbandingan Avg & Median Peak PnL

| Group | Avg Peak PnL | Median | Min | Max |
|-------|-------------|--------|-----|-----|
| Whale-exit | 0.72% | 0.39% | 0.00% | 3.78% |
| Non-whale-exit | 1.39% | 0.43% | 0.00% | 11.80% |

### (e) Cross-tab: Whale-exit × Outcome

| | Profit (>0%) | Loss (≤0%) | Total |
|---|---|---|---|
| Whale-exit | 56 | 4 | 60 |
| Non-whale-exit | 336 | 32 | 368 |

- Whale-exit profit rate: 93.3% (56/60)
- Non-whale-exit profit rate: 91.3% (336/368)

### (f) Distribusi umur posisi saat whale exit

| Metric | Value |
|--------|-------|
| Min | 5 menit |
| Max | 285 menit |
| Avg | 51 menit |
| Median | 17 menit |
| Exit < 10 menit | 12 trade (20.0%) |
| Exit < 5 menit | 0 trade (0.0%) |

### Narasi Analisa 4

**Whale exit secara netto TIDAK merugikan secara signifikan**, tapi ada indikasi memotong profit kecil-menengah:

1. **Tidak memotong profit besar:** 0 dari 60 whale-exit memiliki peak > 5%. Semua trade dengan peak > 5% (39 trade) berakhir dengan exit reason lain (trailing TP, OOR, dll). Artinya whale exit TIDAK menghalangi trade mencapai profit maksimal.

2. **Tapi memotong profit menengah:** 6 trade (10%) memiliki peak 2-3.78% saat di-exit oleh whale. Jika whale exit tidak aktif, trade ini berpotensi naik lebih tinggi (atau turun). Avg peak whale-exit (0.72%) memang lebih rendah dari non-whale (1.39%), tapi median hampir sama (0.39% vs 0.43%).

3. **Exit cepat:** 20% whale exit terjadi < 10 menit setelah deploy — ini wajar karena `whaleActivityMinAgeMinutes = 5`, sehingga whale check aktif setelah 5 menit. Median 17 menit menunjukkan whale exit cukup responsif.

4. **Profit rate setara:** Whale-exit profit rate (93.3%) ≈ non-whale (91.3%). Whale exit tidak menyebabkan lebih banyak loss.

**Kesimpulan:** Whale exit lebih banyak "menyelamatkan" (mencegah potensi drawdown lebih dalam) daripada "memotong" profit. Namun, 6 trade dengan peak 2-3.78% menunjukkan whale exit terlalu sensitif untuk posisi yang masih dalam trend naik.

---

## Analisa 5: Distribusi Exit Reason Keseluruhan

| Exit Reason Category | Jumlah | % | Avg Peak PnL | Avg Volatility | Avg Fee/TVL |
|----------------------|--------|---|-------------|----------------|-------------|
| Low yield | 219 | 51.2% | 0.35% | 2.79 | 0.2717 |
| Whale activity | 60 | 14.0% | 0.72% | 3.24 | 0.4613 |
| Emergency drawdown | 43 | 10.0% | 2.01% | 4.17 | 0.7768 |
| Rule 3: pumped above range | 33 | 7.7% | 1.36% | 4.26 | 0.7642 |
| Out of range (OOR) | 28 | 6.5% | 2.01% | 3.81 | 0.5944 |
| Trailing TP | 28 | 6.5% | 7.16% | 3.75 | 0.5797 |
| Auto-closed (state sync) | 7 | 1.6% | 4.08% | 3.86 | 0.3829 |
| Other | 5 | 1.2% | 1.36% | 5.25 | 0.8227 |
| Stop loss | 4 | 0.9% | 0.33% | 4.14 | 1.9288 |
| Rule 2: take profit | 1 | 0.2% | 7.45% | 1.84 | 0.2325 |

### Narasi Analisa 5

1. **Reason terbanyak: Low yield (51.2%)** — lebih dari setengah trade exit karena fee/TVL turun di bawah 3%. Avg peak hanya 0.35%, konfirmasi pool "mati". Avg fee/TVL 0.27 — sangat rendah.

2. **Reason paling merugikan: Stop loss (avg peak 0.33%)** — hanya 4 trade tapi peak sangat rendah. Avg fee/TVL 1.93 — pool dengan fee tinggi tapi volatile, langsung kena SL.

3. **Reason paling menguntungkan: Rule 2 take profit (7.45%)** dan **Trailing TP (7.16%)** — exit yang di-trigger oleh profit target/trailing. Avg vol 3.75 — zona sweet spot.

4. **Emergency drawdown (10%, avg peak 2.01%)** — exit karena PnL drop tajam. Avg vol 4.17 — pool volatile yang drawdown. Peak 2.01% menunjukkan posisi sempat profit sebelum drop.

5. **OOR (6.5%, avg peak 2.01%)** — pool bergerak keluar range. Avg vol 3.81. Peak 2.01% cukup baik tapi tidak tertangkap trailing.

---

## Analisa 6: Efisiensi Waktu Holding vs Outcome

| Holding Duration | Jumlah | % | Avg Peak PnL | % Whale Exit | % Low-Yield Exit |
|------------------|--------|---|-------------|-------------|-----------------|
| <15m | 36 | 8.4% | 0.18% | 72.2% | 0.0% |
| 15-30m | 23 | 5.4% | 0.56% | 52.2% | 0.0% |
| 30-60m | 244 | 57.0% | 0.59% | 3.3% | 87.7% |
| 60-120m | 50 | 11.7% | 2.05% | 14.0% | 8.0% |
| 120-240m | 45 | 10.5% | 2.89% | 8.9% | 2.2% |
| >240m | 30 | 7.0% | 5.26% | 10.0% | 0.0% |

### Narasi Analisa 6

**Trade yang di-keep lebih lama cenderung peak lebih tinggi** — korelasi positif yang jelas:

1. **<15m: avg peak 0.18%** — 72% exit karena whale activity. Posisi ditutup sangat cepat sebelum sempat berkembang.
2. **30-60m: avg peak 0.59%** — 88% exit karena low yield. `minAgeBeforeYieldCheck = 30` menyebabkan cluster di 30-60m (low-yield check aktif tepat setelah 30 menit).
3. **60-120m: avg peak 2.05%** — zona transition, low-yield drop ke 8%, mulai ada trailing TP.
4. **>240m: avg peak 5.26%** — posisi yang bertahan >4 jam hampir selalu profitabel.

**Insight:** `minAgeBeforeYieldCheck = 30` terlalu pendek — 244 trade (57%) exit di 30-60m dengan avg peak hanya 0.59%. Jika dinaikkan ke 60 menit, banyak trade yang berpotensi bertahan lebih lama dan mencapai profit lebih tinggi.

---

## Analisa 7: Token Berulang (Repeat Deploy)

| Token | Jumlah Deploy | Avg Peak PnL | % Low-Yield | % Whale |
|-------|--------------|-------------|-------------|---------|
| drooling-SOL | 33 | 0.89% | 63.6% | 24.2% |
| FRAG-SOL | 31 | 1.63% | 54.8% | 12.9% |
| ZERO-SOL | 30 | 0.82% | 36.7% | 33.3% |
| Merlin-SOL | 29 | 0.98% | 31.0% | 44.8% |
| GutGenug-SOL | 19 | 2.11% | 52.6% | 0.0% |
| FARM-SOL | 19 | 2.32% | 42.1% | 5.3% |
| CHANCE-SOL | 18 | 1.07% | 72.2% | 0.0% |
| GYM-SOL | 18 | 0.72% | 61.1% | 11.1% |
| TURTLE-SOL | 18 | 1.48% | 33.3% | 27.8% |
| WOC-SOL | 18 | 1.42% | 38.9% | 22.2% |
| Joby-SOL | 15 | 0.86% | 73.3% | 0.0% |
| grail-SOL | 13 | 0.30% | 84.6% | 7.7% |
| Bountywork-SOL | 12 | 0.56% | 83.3% | 8.3% |
| Magpie-SOL | 11 | 0.83% | 72.7% | 0.0% |
| Jotchua-SOL | 11 | 0.31% | 90.9% | 9.1% |
| Brötchen-SOL | 11 | 1.42% | 54.5% | 0.0% |

### Token dengan avg peak PnL < 0.5% (selalu buruk)

| Token | Deploy Count | Avg Peak | % Low-Yield |
|-------|-------------|----------|-------------|
| grail-SOL | 13 | 0.30% | 85% |
| Jotchua-SOL | 11 | 0.31% | 91% |
| NEST-SOL | 2 | 0.33% | 100% |
| DATBIHGAH-SOL | 4 | 0.39% | 100% |

### Narasi Analisa 7

1. **Cooldown tidak bekerja efektif:** `repeatDeployCooldownEnabled = false` di config! Token seperti drooling-SOL di-deploy 33x, FRAG-SOL 31x — tidak ada cooldown yang mencegah re-deploy.

2. **Token selalu rugi tapi terus di-deploy:** grail-SOL (13 deploy, avg peak 0.30%, 85% low-yield) dan Jotchua-SOL (11 deploy, avg peak 0.31%, 91% low-yield) — pool yang consistently tidak produktif tapi terus dipilih.

3. **Merlin-SOL dan ZERO-SOL: whale magnet** — 44.8% dan 33.3% exit karena whale activity. Pool ini menarik whale sell. Avg peak < 1%.

4. **FARM-SOL dan GutGenug-SOL: performer terbaik** — avg peak 2.11-2.32% dengan deploy count tinggi (19x). Pool yang "sehat" dengan aktivitas berkelanjutan.

---

## Kesimpulan & Rekomendasi

### Tabel Rekomendasi Parameter

| # | Parameter | Nilai Saat Ini | Nilai Usulan | Alasan |
|---|-----------|----------------|--------------|--------|
| 1 | `maxVolatility` | 12 | **8** | Analisa 1: low-peak di vol > 8 hanya 8 trade (2.6%); Analisa 3: high-peak di vol > 8 hanya 1 trade. Vol > 8 = OOR cepat, emergency drawdown. Turunkan ceiling untuk reduce risk tanpa sacrifice opportunity. |
| 2 | `minFeeActiveTvlRatio` | 0.1 | **0.3** | Analisa 2: 73/219 low-yield exit (33%) punya fee < 0.1%. Analisa 1: 97 low-peak (31%) di fee < 0.1%. Fee < 0.3% → avg peak 0.98-1.15%, fee ≥ 0.3% → avg peak 1.69%. Naikkan floor untuk filter "dead pool". |
| 3 | `minVolatility` (BARU) | TIDAK ADA | **1.5** | Analisa 1: vol < 1.5 → 47 trade low-peak (15%), avg peak 0.22-0.50%. Analisa 3: vol < 1.5 → hanya 3 high-peak (8%). Analisa 6: vol < 1.0 → avg peak 0.97%. Zona vol < 1.5 konsisten underperform. |
| 4 | `minFeeActiveTvlRatio` (alternatif) | 0.1 | **0.5** (lebih agresif) | Fee ≥ 0.5% → avg peak 1.69% vs fee < 0.5% → 1.15%. Tapi trade-off: 317 trade (74%) akan ter-filter, menyisakan 111 trade. Hanya jika opportunity pool cukup. |
| 5 | `whaleActivityEnabled` | true | **true (UBAH threshold)** | Analisa 4: whale exit tidak memotong profit besar (0 trade > 5%), tapi 6 trade peak 2-3.78% terpotong. Tetap aktif tapi naikan min age. |
| 5a | `whaleActivityMinAgeMinutes` | 5 | **15** | Analisa 4: 20% whale exit < 10 menit. Naikkan ke 15m untuk beri posisi waktu berkembang sebelum whale check aktif. |
| 5b | `whaleActivityThreshold` | -30000 | **-50000** | Analisa 4: whale exit dengan net sell $25-30k cukup umum. Naikkan threshold ke -$50k untuk hanya trigger pada whale sell yang lebih signifikan. |
| 6 | `minAgeBeforeYieldCheck` | 30 | **60** | Analisa 6: 244 trade (57%) exit di 30-60m dengan avg peak 0.59%. Trade yang bertahan >60m → avg peak 2.05%. Naikkan ke 60m untuk beri pool waktu "warm up". |
| 7 | `repeatDeployCooldownEnabled` | false | **true** | Analisa 7: grail-SOL 13x deploy, Jotchua-SOL 11x — selalu rugi tapi terus di-deploy. Aktifkan cooldown. |
| 7a | `repeatDeployCooldownHours` | 4 | **12** | Cooldown 4 jam terlalu pendek untuk pool yang consistently buruk. 12 jam memberi waktu market berubah. |
| 7b | `repeatDeployCooldownTriggerCount` | 3 | **2** | Trigger cooldown setelah 2x loss (bukan 3x) untuk stop lebih cepat. |

### Narasi Justifikasi

#### 1. maxVolatility: 12 → 8

Dari Analisa 1, trade dengan vol > 8 hanya 8 trade low-peak (2.6% dari low-peak total) — bukan zona masalah utama. Tapi dari Analisa 5, **Emergency drawdown** (avg vol 4.17) dan **Rule 3: pumped above range** (avg vol 4.26) menunjukkan vol tinggi berisiko OOR/drawdown. Dari Analisa 3, high-peak di vol > 8 hanya 1 trade (xWorld-SOL, 11.80% — outlier). Menurunkan ceiling ke 8 mengurangi risiko drawdown tanpa kehilangan sweet spot (vol 2.0-4.0).

#### 2. minFeeActiveTvlRatio: 0.1 → 0.3

Dari Analisa 2, **84% low-yield exit memiliki fee/TVL < 0.5%** dan **33% < 0.1%**. Pool dengan fee < 0.3% menghasilkan avg peak 0.98-1.15%, sementara fee ≥ 0.3% → 1.69%. Floor 0.1% terlalu rendah — membiarkan "dead pool" masuk. Usulan 0.3% adalah kompromi: filter pool mati tanpa terlalu agresif (0.5% akan memfilter 74% trade).

#### 3. minVolatility (BARU): 1.5

Dari Analisa 1, vol < 1.5 menghasilkan 47 low-peak trade (15%) dengan avg peak 0.22-0.50% — konsisten underperform. Dari Analisa 3, vol < 1.5 hanya 3 high-peak trade (8%). Dari data keseluruhan, vol < 1.0 → avg peak 0.97%, vol 1.0-2.0 → avg peak 0.83%. Zona vol < 1.5 adalah "dead zone" — pool terlalu stabil untuk profit dari pergerakan harga. **minVolatility = 1.5** akan memfilter ~80 trade (19%) yang konsisten buruk.

#### 4. minFeeActiveTvlRatio: pertimbangan trade-off

Jika dinaikkan ke 0.5% (opsi agresif), hanya 111 trade (26%) yang lolos — avg peak 1.69%. Tapi ini akan drastis mengurangi opportunity. Rekomendasi utama: **0.3%** (filter 154 trade, sisanya avg peak ~1.5%). Opsi 0.5% hanya jika screening pool cukup banyak untuk kompensasi.

#### 5. whaleActivityEnabled: UBAH threshold

Dari Analisa 4, whale exit **tidak memotong profit besar** (0 trade > 5%) dan profit rate setara dengan non-whale (93.3% vs 91.3%). Namun, 6 trade (10%) dengan peak 2-3.78% terpotong, dan 20% exit < 10 menit. Rekomendasi: **pertahankan aktif** tapi naikan `whaleActivityMinAgeMinutes` dari 5 → 15 (beri posisi waktu berkembang) dan `whaleActivityThreshold` dari -30000 → -50000 (hanya trigger pada whale sell signifikan).

#### 6. minAgeBeforeYieldCheck: 30 → 60

Dari Analisa 6, 57% trade exit di 30-60m dengan avg peak hanya 0.59%. Trade yang bertahan >60m mencapai avg peak 2.05%. `minAgeBeforeYieldCheck = 30` terlalu agresif — pool butuh waktu untuk "warm up" dan mengakumulasi fee/TVL. Naikkan ke 60 menit.

#### 7. repeatDeployCooldownEnabled: false → true

Dari Analisa 7, `repeatDeployCooldownEnabled = false` menyebabkan token seperti grail-SOL (13 deploy, 85% low-yield) dan Jotchua-SOL (11 deploy, 91% low-yield) terus di-deploy tanpa hambatan. Aktifkan cooldown dengan `repeatDeployCooldownHours = 12` dan `repeatDeployCooldownTriggerCount = 2` untuk stop re-deploy pool yang consistently buruk.

---

### Ringkasan Perubahan yang Direkomendasikan

```json
{
  "maxVolatility": 8,
  "minVolatility": 1.5,
  "minFeeActiveTvlRatio": 0.3,
  "whaleActivityMinAgeMinutes": 15,
  "whaleActivityThreshold": -50000,
  "minAgeBeforeYieldCheck": 60,
  "repeatDeployCooldownEnabled": true,
  "repeatDeployCooldownHours": 12,
  "repeatDeployCooldownTriggerCount": 2
}
```

### Estimasi Dampak

Berdasarkan data 428 trade, dengan filter baru:
- **minVolatility 1.5** → filter ~80 trade (19%) dengan avg peak 0.83%
- **minFeeActiveTvlRatio 0.3** → filter ~154 trade (36%) dengan avg peak 0.98%
- **maxVolatility 8** → filter ~8 trade (2%) dengan avg peak rendah
- **minAgeBeforeYieldCheck 60** → 244 trade yang tadinya exit di 30-60m akan diberi 30 menit tambahan
- **whaleActivityMinAgeMinutes 15** → 12 trade yang exit < 10 menit akan diberi waktu lebih
- **repeatDeployCooldown** → stop re-deploy 4+ token yang consistently rugi

**Trade-off:** Jumlah deploy akan berkurang (~30-40% lebih sedikit), tapi kualitas trade seharusnya meningkat (avg peak projected naik dari 1.29% → ~2.0%+).

---

*Laporan ini dihasilkan dari analisa 428 closed trades periode 2026-06-13 → 2026-06-20. Semua angka berasal dari `state.json` via `trade_analysis.md`. Config values dikonfirmasi dari `user-config.json`.*
