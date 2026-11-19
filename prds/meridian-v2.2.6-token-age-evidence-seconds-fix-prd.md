# PRD: Token Age Evidence Seconds Fix

## Version
`v2.2.6`

## Date
`2026-08-12`

## Status
`Draft`

## Problem

Meteora Pool Discovery API mengembalikan `token_x.created_at` sebagai Unix timestamp dalam **seconds** (contoh: `1786277826`). Fungsi `normalizeMeteoraTokenAgeEvidence` di `deploy-sizing.js` mengasumsikan nilainya selalu dalam **milliseconds** dan langsung membandingkan dengan `EARLIEST_METEORA_CREATED_AT_MS` (1577836800000).

Karena `1786277826` (seconds) < `1577836800000` (ms), `normalizeMeteoraTokenAgeEvidence` return `null`. Akibatnya `tokenAgeEvidence` null saat deploy-time dan token yang seharusnya lolos (umur 83h, max 720h) tidak bisa di-deploy.

Fungsi `screening.js` (line 263-265) sudah menangani deteksi ms vs seconds dengan benar, tapi `normalizeMeteoraTokenAgeEvidence` tidak punya deteksi ini.

## Evidence

Token 奶蛙-SOL (`DKxHTQCvDKUke1WpsHgbfueuRiTMqdzXrWeFHPvzpump`):

```text
GMGN creation_ts:    1786277826        (seconds, = 2026-08-09T12:17:06Z)
GMGN age check:      82.80h             (PASS, min=6h, max=720h)
Meteora created_at:  1786277826         (seconds, sama dengan GMGN)
Deploy result:       BLOCKED
block_code:          token_above_maximum_age
token_age_hours:     null
token_created_at:    null
```

Token berusia 83 jam, di bawah batas 720 jam, tetapi diblokir karena evidence null.

## Open Question

Log menunjukkan `block_code: token_above_maximum_age` padahal evidence null seharusnya menghasilkan `block_code: token_age_unavailable` (line 157). Investigasi mendalam belum menemukan jalur yang menjelaskan diskrepansi ini. Fix utama tetap pada root cause: evidence null karena format seconds tidak ditangani. Jika setelah fix masalah block code masih muncul, investigasi lanjutan diperlukan.

## Scope

1. Fix `normalizeMeteoraTokenAgeEvidence` di `deploy-sizing.js` untuk mendeteksi ms vs seconds.
2. Tambahkan test case untuk `created_at` dalam seconds dan milliseconds.

## Technical Design

### File: `deploy-sizing.js`

#### Current (line 45)

```javascript
const createdMs = detail?.token_x?.created_at;
```

#### Proposed

```javascript
const rawCreatedAt = detail?.token_x?.created_at;
const createdMs = Number.isSafeInteger(rawCreatedAt)
  ? (rawCreatedAt > 1e12 ? rawCreatedAt : rawCreatedAt * 1000)
  : NaN;
```

Logika `> 1e12` mendeteksi ms vs seconds. Identik dengan `screening.js` line 263-265. Backward compatible: input dalam ms tetap berfungsi.

### File: `test/test-base-mint-age-sizing.js`

```javascript
test("normalizeMeteoraTokenAgeEvidence handles created_at in seconds", () => {
  const createdSeconds = Math.floor(Date.parse("2026-08-09T12:00:00.000Z") / 1000);
  const evidence = normalizeMeteoraTokenAgeEvidence(
    { token_x: { address: validMint, created_at: createdSeconds } },
    { expectedBaseMint: validMint, requestedAt, receivedAt },
  );
  assert.ok(evidence, "evidence should not be null for seconds-based created_at");
  assert.ok(evidence.token_age_hours > 0);
});

test("normalizeMeteoraTokenAgeEvidence still handles created_at in milliseconds (regression)", () => {
  const createdMs = Date.parse("2026-08-09T12:00:00.000Z");
  const evidence = normalizeMeteoraTokenAgeEvidence(
    { token_x: { address: validMint, created_at: createdMs } },
    { expectedBaseMint: validMint, requestedAt, receivedAt },
  );
  assert.ok(evidence, "evidence should not be null for ms-based created_at");
  assert.ok(evidence.token_age_hours > 0);
});
```

## Success Criteria

1. `normalizeMeteoraTokenAgeEvidence` mengembalikan evidence valid untuk `created_at` dalam seconds dan milliseconds.
2. Token dengan umur di bawah `maxTokenAgeHours` tidak diblokir.
3. Semua test existing dan test baru lulus.

## Verification

```bash
node --check deploy-sizing.js
node test/test-base-mint-age-sizing.js
node test/test-base-mint-age-sizing-replay.js
```
