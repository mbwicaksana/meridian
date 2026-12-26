# Meridian

[English](README.md) · **Bahasa Indonesia** · [Instalasi](docs/installation.id.md) · [Dokumentasi teknis](docs/README.md)

Meridian mengelola posisi likuiditas di pool Meteora DLMM pada jaringan Solana. Bot menyaring token lewat GMGN, memilih pool, mengalokasikan SOL, memantau posisi, dan mencatat hasil penutupan. Keputusan trading utama mengikuti aturan deterministik tanpa perlu langganan LLM.

Dashboard menampilkan posisi aktif, riwayat trade, analisis setelah penutupan, performa dalam SOL/USD, serta Wallet Calendar yang memperhitungkan transfer modal. Telegram bisa digunakan untuk notifikasi dan perintah dari pengguna yang diizinkan.

## Mulai di sini

Gunakan Linux, Node.js **22.13.0 atau lebih baru**, npm, dan PM2. [Panduan instalasi lengkap](docs/installation.id.md) mencakup persiapan server, kredensial, startup, dashboard, pembaruan, dan penanganan kendala.

```bash
git clone https://github.com/mbwicaksana/meridian.git
cd meridian
npm ci
npm install -g pm2
npm run init:local
```

Edit `.env` di mesin sendiri. Isi `WALLET_PRIVATE_KEY` (Base58), `RPC_URL` (Solana mainnet), dan `GMGN_API_KEY`. Siapkan `JUPITER_API_KEY` untuk swap. Perintah `npm run init:local` membuat konfigurasi lokal dan catatan awal tanpa menimpa file yang sudah ada. Bot belum berjalan pada langkah ini.

**Profil contoh menggunakan mode live.** Dengan `DRY_RUN=false` dan `dryRun: false`, bot bisa langsung mengirim transaksi nyata saat dinyalakan. Untuk uji coba tanpa transaksi, ubah kedua nilai menjadi `true` sebelum menjalankan bot.

```bash
npm run check:config
npm start
bash run-meridian.sh status
```

Untuk menambahkan dashboard, jalankan dari direktori utama proyek yang sama:

```bash
npm ci --prefix dashboard
npm --prefix dashboard run build
MERIDIAN_PM2_BIN="$(command -v pm2)" pm2 start ecosystem.config.cjs --only meridian-dashboard
curl -fsS http://127.0.0.1:3101/health
```

Buka **http://127.0.0.1:3101** di mesin tersebut. Untuk VPS, ikuti [panduan SSH tunnel](docs/installation.id.md#5-jalankan-dashboard). Gunakan `npm stop` untuk menghentikan bot atau `npm restart` untuk memuat ulang. Menghentikan bot tidak menutup posisi LP yang masih terbuka.

## Pengaturan dalam contoh

| Bagian | Perilaku |
|---|---|
| Screening | GMGN setiap 5 menit; Supertrend 15 menit harus bullish. Entry baru dijeda pukul 21:00–23:00 WIB. |
| Ukuran posisi | Tiga slot tetap dari saldo Wallet Calendar terverifikasi. Maksimal 10 SOL per posisi, cadangan 0,15 SOL. Entry pertama untuk mint berumur kurang dari 24 jam memakai setengah ukuran. |
| Manajemen | Siklus manajemen setiap 10 menit disertai pemantauan posisi lebih sering. Stop loss −15%; Recovery Guard aktif di −5% dengan target keluar 0%. |
| Exit | Trailing aktif pada 4%, lalu ambang aktivasi menjadi 3% mulai menit ke-60. Stagnation mengecek peak di bawah 2,5% setelah 60 menit. Pengecekan low yield dimulai pada menit ke-40. |
| Observasi | Early yield menit ke-15, batas kerugian harian, risiko portofolio, dan metrik likuiditas tetap **shadow**. Pengamatan ini tidak mengirim order atau memblokir trade. |

Kedua bahasa menggunakan file JSON yang sama:

- [user-config.example.json](user-config.example.json) → `user-config.json`: ukuran posisi, filter live, exit, jadwal, dan observasi.
- [gmgn-config.example.json](gmgn-config.example.json) → `gmgn-config.json`: pencarian token, filter, dan indikator.
- [.env.example](.env.example) → `.env`: kredensial pribadi. Bot membuat ID sendiri saat pertama kali dijalankan.

Lihat [konfigurasi](docs/configuration.md), [aturan entry](docs/ENTRY-GUARDS.md), [ukuran posisi](docs/CONFIG-DRIVEN-CAPACITY.md), dan [Wallet Calendar](docs/WALLET-CALENDAR.md). **Performance** menghitung hasil LP saat posisi ditutup. **Wallet Calendar** menghitung perubahan saldo SOL setelah koreksi deposit dan penarikan tercatat. Swap, biaya transaksi, dan rent yang masih terkunci bisa membuat keduanya berbeda.
