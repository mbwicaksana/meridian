# Meridian Session Changelog — 2026-05-14

## Scope

Session fokus pada:

- migrasi repo ke mode local-only git,
- implementasi copy-trading entry-only berbasis smart wallet,
- penambahan report detail copy deploy di screening cycle,
- implementasi pipeline auto-refresh smart wallet (manual + cron 6 jam),
- hardening bug hasil audit + simulasi ulang.

## Commits Today

1. `6c25bc1` — `feat(copy): add entry-only smart-wallet copy cycle`
2. `e47fb4c` — `feat(copy): append detailed copy deploy report block`
3. `825b99d` — `feat(wallets): add smart-wallet refresh pipeline`
4. `515eeb8` — `fix(copy): harden dry-run and refresh concurrency`
5. `275dceb` — `fix(copy): clear mirror metadata on dry-run`

## Major Changes

### 1) Local Git Workflow

- Menambahkan workflow helper script dan npm scripts:
  - `wf:status`, `wf:history`, `wf:changes`, `wf:verify`, `wf:checkpoint`
- Menambahkan dokumentasi operasional lokal:
  - `docs/local-git-workflow.md`

### 2) Copy-Trading Entry-Only

- Menambahkan module `copy-trading.js`:
  - source signal dari `smart-wallets.json`
  - deploy tetap pakai aturan strategi/risk milik bot
  - tidak auto-close ketika source close (`closeWithSource=false`)
- Menyimpan state copy-trading ke `copy-trade-state.json`
- Menambahkan report summary copy-trading ke output screening

### 3) Copy Deploy Detailed Report

- Menambahkan blok tambahan saat copy deploy sukses:
  - `🚀 COPY TRADING DEPLOYED`
  - MARKET, AUDIT, RISK, WHY THIS WON
- Integrasi ke screening cycle sebagai tambahan (tidak mengganti report utama)

### 4) Smart Wallet Refresh Pipeline

- Menambahkan module `smart-wallet-refresh.js`:
  - fetch top/trending SOL pools
  - study top LPers per pool
  - qualification filter (profit/wins/in-range proxy/hold/strategy)
  - active check wallet
  - merge + ranking + trim min/max keep
  - atomic write ke `smart-wallets.json`
- Menambahkan history run ke `smart-wallet-refresh-history.json`
- Menambahkan trigger:
  - CLI: `refresh-smart-wallets`, `refresh-smart-wallets-status`
  - Telegram: `/refreshwallets`, `/refreshwalletsstatus`
  - Cron otomatis: setiap `smartWalletRefreshCronHours` (default 6 jam)

### 5) Hardening from Audit Findings

- Fix false-positive deploy pada DRY_RUN copy cycle
- Tambah lock refresh untuk mencegah run tumpang tindih (manual vs cron)
- Tambah retry cron (10 menit) ketika skip karena system busy
- Perbaiki konsistensi state/summary copy-trading

## Runtime Verification Performed

- Restart service Meridian via tmux setelah setiap patch utama
- Validasi syntax JS dengan `npm run wf:verify`
- Simulasi copy-trading DRY_RUN di workspace terisolasi (`/tmp/opencode`)
- Simulasi concurrent refresh (2 trigger paralel) dan lock berhasil menolak run kedua
- Validasi file output:
  - `smart-wallets.json`
  - `smart-wallet-refresh-history.json`
  - `copy-trade-state.json`

## End State

- Fitur copy-trading entry-only aktif.
- Fitur smart-wallet refresh manual + cron 6 jam aktif.
- Summary dan history operasional tersimpan.
- Working tree bersih dari perubahan sesi (status clean).
