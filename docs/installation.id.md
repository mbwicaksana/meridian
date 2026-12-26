# Instalasi dan cara menjalankan Meridian

[README Indonesia](../README.id.md) · [English](installation.md) · [Referensi konfigurasi](configuration.md)

Panduan ini dimulai dari server Linux baru sampai satu bot PM2 dan dashboard di `127.0.0.1:3101` berjalan. Gunakan akun Linux non-root yang sama untuk instalasi, PM2, dan pembaruan. Jika wallet ini pernah digunakan di instalasi Meridian lain, pulihkan file aslinya dahulu. Jangan mulai dengan riwayat kosong untuk wallet tersebut.

## 1. Siapkan Linux dan Node.js

Untuk Ubuntu atau Debian:

```bash
sudo apt-get update
sudo apt-get install -y git curl ca-certificates build-essential python3 util-linux nano
```

Gunakan Node.js **≥22.13.0** dan npm. Node 22 sudah diuji; versi lama bisa bermasalah dengan `node:sqlite`. Lewati langkah nvm jika Node yang sesuai sudah terpasang. Jika belum, jalankan di Bash:

```bash
export NVM_DIR="$HOME/.nvm"
git clone --depth 1 --branch v0.40.3 https://github.com/nvm-sh/nvm.git "$NVM_DIR"
. "$NVM_DIR/nvm.sh"
nvm install 22
nvm alias default 22
```

Jika memasang nvm dengan cara ini, tambahkan `export NVM_DIR="$HOME/.nvm"` dan `. "$NVM_DIR/nvm.sh"` ke `~/.bashrc` agar tersedia saat membuka terminal baru. Jika nvm sudah ada, cukup muat `nvm.sh` tanpa mengulangi `git clone`.

```bash
node -v
npm -v
npm install -g pm2
command -v pm2
command -v flock
```

## 2. Instal dan siapkan file lokal

```bash
git clone https://github.com/mbwicaksana/meridian.git
cd meridian
npm ci
npm run init:local
```

Jalankan perintah server berikutnya dari direktori ini. `npm ci` menjalankan patch kompatibilitas Anchor/DLMM. `init:local` menampilkan `Created` untuk file yang dibuat dan `Kept` untuk file yang dipertahankan. Perintah ini menyiapkan `logs/`, `state.json`, `lessons.json`, dan `trade-history/index.json` agar dashboard bisa dibuka sebelum trade pertama. File yang sudah ada tidak ditimpa.

| Sumber | File lokal | Fungsi |
|---|---|---|
| [user-config.example.json](../user-config.example.json) | `user-config.json` | Strategi, slot, aturan entry, exit, dan jadwal |
| [gmgn-config.example.json](../gmgn-config.example.json) | `gmgn-config.json` | Ranking GMGN, batas filter, indikator, dan percobaan ulang |
| [.env.example](../.env.example) | `.env` | Wallet, RPC, dan kredensial |

Kedua versi bahasa memakai JSON yang sama. Edit **file lokal**. `npm run setup` adalah editor interaktif opsional setelah inisialisasi. Lewati jika ingin langsung memakai strategi contoh. Proses trading utama tidak membutuhkan GMGN CLI atau akun LLM.

## 3. Atur wallet dan layanan

```bash
nano .env
```

Isi baris yang sudah ada, satu nilai per variabel. Simpan dengan `Ctrl+O`, Enter, lalu `Ctrl+X`. Simpan kredensial di `.env`, bukan di JSON, Git, chat, atau argumen perintah PM2.

| Variabel | Nilai yang diisi |
|---|---|
| `WALLET_PRIVATE_KEY` | Private key wallet trading Solana dalam **Base58** yang menghasilkan keypair **64 byte** saat didekode. Alamat publik, seed phrase, dan array JSON tidak diterima. |
| `RPC_URL` | Endpoint HTTP(S) Solana **mainnet** yang mendukung pembacaan akun program dan riwayat transaksi, misalnya [Helius](https://dashboard.helius.dev/). Sertakan API key di URL jika diperlukan. |
| `GMGN_API_KEY` | API key [GMGN](https://gmgn.ai/ai) dengan akses ranking, data token, dan pasar untuk screening. |
| `JUPITER_API_KEY` | Isi dengan key [Jupiter](https://portal.jup.ag/) sendiri untuk API harga dan swap, termasuk konversi token kembali ke SOL setelah close. |
| `RPC_URL_FALLBACK`, `PNL_RPC_URL` | Opsional: RPC cadangan dan endpoint khusus P&L. Kosongkan untuk memakai RPC utama. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_ALLOWED_USER_IDS` | Opsional. Buat bot lewat [BotFather](https://t.me/BotFather), kirim pesan ke bot, lalu isi ID chat tujuan serta ID pengguna numerik yang dipisahkan koma. Perintah dari grup memerlukan daftar pengguna yang diizinkan. |
| `PUBLIC_API_KEY`, `HIVEMIND_API_KEY`, `LPAGENT_API_KEY` | Isi dengan key sendiri jika menggunakan endpoint Meridian yang memerlukan akses, sinkronisasi HiveMind, atau LPAgent. Kosongkan integrasi yang tidak dipakai. |
| `HELIUS_PROJECT_ID`, `HELIUS_API_KEY` | Opsional untuk panel kuota. Key juga bisa dibaca dari URL RPC Helius. |

### Pilih mode eksekusi

**Konfigurasi contoh langsung menggunakan mode live.** PM2 bisa memulai screening segera setelah startup. Untuk uji coba tanpa mengirim transaksi on-chain, ubah kedua file sesuai tabel. Mode masing-masing guard tetap sama.

| Mode | `.env` | `user-config.json` |
|---|---|---|
| Live sesuai contoh | `DRY_RUN=false` | `"dryRun": false` |
| Uji coba | `DRY_RUN=true` | `"dryRun": true` |

`DRY_RUN` mengatur eksekusi, sedangkan dashboard menampilkan `dryRun` dari JSON. Jangan mengandalkan `DRY_RUN=true npm start` karena launcher PM2 menyaring variabel dari shell. Mode uji coba tetap membaca RPC dan data pasar tetapi tidak membuat baseline Wallet Calendar baru. Untuk live, isi wallet dengan SOL native sebelum pengambilan saldo awal saat tidak ada posisi terbuka.

### Periksa strategi

Profil ini memakai **tiga slot tetap**. Jika baseline 6 SOL, target satu slot 2 SOL. Entry pertama yang memenuhi syarat pada mint berumur di bawah 24 jam mendapat target 1 SOL. `deployAmountSol: 0.3` adalah batas minimum, **bukan** ukuran tetap setiap transaksi. `maxDeployAmount: 10` membatasi nominal per posisi dan `gasReserve: 0.15` dicadangkan dari saldo yang tersedia. Lihat [perhitungan ukuran posisi](CONFIG-DRIVEN-CAPACITY.md).

Filter `entryRiskGuard`, `weakFeeOrganicGuard`, `repeatLowYieldGuard`, `youngLowMarketCapGuard`, dan `youngRepeatExposureCap` aktif **live**. `ageBasedTrailing` dan `gradualBidAskFlip` juga live. Recovery Guard memakai `enforce`. Early yield menit ke-15, pemantauan kerugian dan risiko, kedalaman likuiditas, ukuran entry berulang, partisipasi, konsentrasi, rasio volume, serta perbandingan sumber harga tetap `shadow`. `sniperCountMode` tetap `off`; batas persentase kepemilikan sniper masih berlaku. Lihat [aturan entry](ENTRY-GUARDS.md).

```bash
npm run check:config
```

Hasil yang diharapkan: `Configuration OK · LIVE · gmgn · 3 slots · 10 SOL cap` atau versi `DRY RUN`. Pengecekan lokal ini memvalidasi pengaturan dan format key tanpa menghubungi jaringan. Akses RPC, izin API, serta saldo diperiksa saat runtime.

## 4. Jalankan dan periksa bot

```bash
npm start
bash run-meridian.sh status
pm2 logs meridian --lines 50 --nostream
```

Cari status `online`, log `Mode: LIVE` atau `Mode: DRY RUN`, `invalid=false` pada baris kebijakan volume, serta `Cycles started`. Saat pertama berjalan, bot membuat `agentId` lokal. Dalam mode live, baseline pertama memerlukan hasil scan lengkap tanpa posisi terbuka dan saldo SOL berstatus finalized. Pukul 21:00–23:00 WIB, bot menjeda entry baru tetapi tetap mengelola posisi. Tidak adanya pool yang lolos filter adalah kondisi normal.

`npm start` hanya menjalankan **meridian**. Jangan menyalakan salinan kedua lewat `node index.js`, `npm run dev`, cron, atau akun PM2 lain. Gunakan `npm restart` setelah mengubah kredensial atau strategi. `npm stop` menghentikan pemantauan dan membiarkan posisi terbuka di blockchain.

## 5. Jalankan dashboard

```bash
npm ci --prefix dashboard
npm --prefix dashboard run build
MERIDIAN_PM2_BIN="$(command -v pm2)" pm2 start ecosystem.config.cjs --only meridian-dashboard
pm2 list
curl -fsS http://127.0.0.1:3101/health
curl -fsS http://127.0.0.1:3101/api/status
```

Tunggu sampai `/health` mengembalikan `{"ok":true}` dan pastikan status bot di `/api/status` adalah `running`. Dashboard berjalan sebagai proses terpisah yang melayani UI dan API. Secara bawaan dashboard hanya menerima koneksi lokal dan tombol kendali bot dinonaktifkan. Untuk VPS, jalankan perintah berikut di **komputer sendiri**, ganti `user@server` dengan pengguna dan alamat SSH:

```bash
ssh -N -L 3101:127.0.0.1:3101 user@server
```

Biarkan terminal SSH terbuka, lalu kunjungi [http://127.0.0.1:3101](http://127.0.0.1:3101). Gunakan koneksi privat karena dashboard tidak memiliki halaman login publik. Variabel opsional ada di [dashboard/.env.example](../dashboard/.env.example). Berikan lewat environment proses dashboard; server tidak otomatis memuat `dashboard/.env`. Untuk mengaktifkan kendali bot pada dashboard privat, tambahkan `MERIDIAN_LIFECYCLE_ENABLED=true` di depan perintah PM2 dashboard. Gunakan akun Linux dan direktori bawaan `~/.pm2` yang sama dengan bot.

## 6. Operasional dan pembaruan

Pilih perintah sesuai kebutuhan:

| Perintah | Fungsi |
|---|---|
| `pm2 logs meridian-dashboard --lines 50 --nostream` | Lihat log dashboard |
| `npm stop` | Hentikan bot |
| `npm start` | Jalankan bot yang belum aktif |
| `npm restart` | Muat ulang bot |

Untuk memulihkan proses setelah reboot, periksa `pm2 list`, jalankan `pm2 startup`, ikuti perintah khusus server yang ditampilkan, lalu jalankan `pm2 save`. Daftar tersimpan mencakup **semua** proses PM2 milik akun itu. `npm stop` tidak memperbarui daftar boot secara otomatis.

Sebelum memperbarui, cadangkan `.env`, kedua konfigurasi lokal, `state.json`, `lessons.json`, `base-mint-exposures.json`, `trade-history/`, catatan wallet dan guard, serta log. Pilih waktu ketika tidak ada posisi yang perlu dipantau. Dari direktori utama proyek:

```bash
npm stop
pm2 stop meridian-dashboard
git pull --ff-only
npm ci
npm ci --prefix dashboard
npm --prefix dashboard run build
npm run check:config
npm start
pm2 restart meridian-dashboard
```

Bandingkan file contoh baru dengan konfigurasi sendiri. Pembaruan tidak otomatis menggabungkan perubahan strategi. Saat pindah mesin, pulihkan file privat sebelum menyalakan bot. Jangan mengganti riwayat yang hilang dengan catatan kosong untuk mengatasi error.

## Jika ada kendala

| Gejala | Yang perlu diperiksa |
|---|---|
| `node:sqlite` tidak tersedia atau modul native gagal | Cek `node -v`, pasang build tools di atas, lalu ulangi kedua perintah `npm ci` dengan versi Node yang sama. |
| Import Anchor atau DLMM gagal | Jalankan `node scripts/patch-anchor.js` setelah instalasi utama. Jangan lewati postinstall. |
| JSON, `trade-history/index.json`, atau `performance_pending` tidak ada | Untuk instalasi baru jalankan `npm run init:local`. Untuk instalasi lama pulihkan riwayat asli. Lihat [migrasi kredensial](ENV-CREDENTIALS.md). |
| PM2 `409` / `503` | Cek `command -v pm2`, `command -v flock`, akun Linux, dan `pm2 list`. Proses ganda, direktori salah, atau registry PM2 tak terbaca bisa menghambat startup. |
| Exposure admission disabled / baseline belum ada | Periksa key wallet, kuota RPC, dan kelengkapan scan posisi. Dry run atau settlement yang tertunda bisa menahan pencatatan saldo. Lihat `logs/agent-YYYY-MM-DD.log`. |
| GMGN 401, 403, atau 429 | Periksa key, paket API, dan aturan IP. Tunggu cooldown jika terkena limit. Filter ranking GMGN ada di `gmgn-config.json`. |
| Dashboard tidak terbuka | Cek `/health` dari server, hasil build, log PM2, port 3101, dan SSH tunnel. |
