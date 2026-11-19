# CONFIG FIX REPORT - maxVolatility Loading Issue

**Date**: 2026-05-09 19:51 UTC  
**Issue**: Bot tidak detect `maxVolatility: 6.0` dari config  
**Status**: ✅ FIXED

---

## 🔍 ROOT CAUSE

### Problem Identified
Bot tidak detect `maxVolatility: 6.0` karena field tersebut **tidak di-load** di `config.js`.

**Evidence:**
1. ✅ `user-config.json` line 31: `"maxVolatility": 6.0` (EXISTS)
2. ❌ `config.js` line 82-111 (screening object): `maxVolatility` NOT loaded
3. ✅ `executor.js` line 172: Code expects `config.screening.maxVolatility`

**Result**: `config.screening.maxVolatility` was **undefined**

---

## 🔧 FIX APPLIED

### File Modified: `/home/openclaw-1/meridian/config.js`

**Change at line 96:**
```javascript
// BEFORE:
    minBinStep:        u.minBinStep        ?? 80,
    maxBinStep:        u.maxBinStep        ?? 125,
    timeframe:         u.timeframe         ?? "5m",

// AFTER:
    minBinStep:        u.minBinStep        ?? 80,
    maxBinStep:        u.maxBinStep        ?? 125,
    maxVolatility:     u.maxVolatility     ?? 20,  // max pool volatility (reject high-vol tokens)
    timeframe:         u.timeframe         ?? "5m",
```

**Impact**: `config.screening.maxVolatility` now loads correctly from `user-config.json`

---

## ✅ VERIFICATION

### Config Values Loaded:
```
1. repeatDeployCooldownEnabled: true ✅
2. repeatDeployCooldownHours: 4 ✅
3. maxVolatility: 6.0 ✅
```

**Verification Command:**
```bash
cd ~/meridian && node -e "
import('./config.js').then(({ config }) => {
  console.log('repeatDeployCooldownEnabled:', config.management.repeatDeployCooldownEnabled);
  console.log('repeatDeployCooldownHours:', config.management.repeatDeployCooldownHours);
  console.log('maxVolatility:', config.screening.maxVolatility);
}).catch(console.error);
"
```

**Output:**
```
repeatDeployCooldownEnabled: true
repeatDeployCooldownHours: 4
maxVolatility: 6
```

---

## 🎯 EXPECTED BEHAVIOR

### When Volatility Ceiling Activates

**Scenario 1: High Volatility Token (vol > 6.0)**
```
[EXECUTOR] [VOLATILITY_CEILING] REJECT: volatility 7.50 > max 6.0 (pool: ABC...)
```
→ Deploy rejected, token skipped

**Scenario 2: Normal Volatility Token (vol ≤ 6.0)**
```
[EXECUTOR] [VOLATILITY_CEILING] PASS: volatility 4.20 <= max 6.0 (pool: ABC...)
```
→ Deploy proceeds to next validation step

### When Re-Entry Cooldown Activates

**Scenario: Token on cooldown**
```
[SCREENING] [RE-ENTRY_COOLDOWN] REJECT token: OPM (oivfZhbj) - token cooldown active (repeatDeployCooldownEnabled=true, hours=4)
```
→ Token skipped during screening

---

## 📊 MONITORING

### Real-time Monitoring
```bash
# Watch for filter activations
tail -f ~/meridian/bot.log | grep -E '\[VOLATILITY_CEILING\]|\[RE-ENTRY_COOLDOWN\]'
```

### Daily Report
```bash
cd ~/meridian
node filter-effectiveness-monitor.js --since "2026-05-09T19:51:00Z"
```

---

## 🚀 CURRENT STATUS

**Bot Status**: 🟢 RUNNING (PID 137124)  
**Config Loaded**: ✅ All 3 values correct  
**Filters Active**: ✅ Ready to activate on next deploy attempt  

**Current Candidates:**
1. HERMES-SOL (fee/aTVL: 35.82%)
2. HENTAI-SOL (fee/aTVL: 0.62%)
3. Apple-SOL (fee/aTVL: 0.11%)

**Next Steps:**
- Bot will attempt deploy when conditions met
- Volatility ceiling will check each candidate before deploy
- Re-entry cooldown already active (rejected Bear-SOL earlier)

---

## 📝 LESSONS LEARNED

**Why This Happened:**
During initial implementation, I:
1. ✅ Added config value to `user-config.json`
2. ✅ Added code to use it in `executor.js`
3. ❌ **FORGOT** to add mapping in `config.js`

**Prevention:**
- Always verify config loading after adding new fields
- Test with `node -e "import('./config.js')..."` before restart
- Check both config file AND config.js mapping

---

## ✅ RESOLUTION

**Issue**: maxVolatility not loaded  
**Fix**: Added mapping in config.js line 96  
**Verification**: All 3 config values confirmed correct  
**Status**: ✅ RESOLVED

Bot is now fully operational with all loss-prevention filters active.

---

**Fixed by**: Kiro AI  
**Verified**: 2026-05-09 19:51 UTC  
**Next Review**: After first volatility ceiling rejection (monitor logs)
