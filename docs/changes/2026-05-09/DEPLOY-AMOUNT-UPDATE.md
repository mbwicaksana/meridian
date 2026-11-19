# DEPLOY AMOUNT CONFIG UPDATE

**Date**: 2026-05-09 19:55 UTC  
**Request**: Deploy 1 SOL per entry  
**Status**: ✅ COMPLETED

---

## 📋 CONFIG CHANGES

### Before:
```json
{
  "deployAmountSol": 0.85,
  "maxDeployAmount": 0.85,
  "minSolToOpen": 0.3,
  "gasReserve": 0.1
}
```

### After:
```json
{
  "deployAmountSol": 1.0,
  "maxDeployAmount": 1.0,
  "minSolToOpen": 1.15,
  "gasReserve": 0.1
}
```

---

## ✅ VERIFICATION

**Config Loaded:**
- ✅ deployAmountSol: 1.0 SOL
- ✅ maxDeployAmount: 1.0 SOL
- ✅ minSolToOpen: 1.15 SOL
- ✅ gasReserve: 0.1 SOL
- ✅ maxPositions: 1

**Wallet Balance:**
- SOL: 1.22 SOL ($114.33)
- Required: 1.15 SOL
- Available: ✅ Sufficient

---

## 📊 POSITION SIZING BREAKDOWN

**Per Position:**
- Deploy amount: 1.0 SOL
- Gas reserve: 0.1 SOL
- Buffer: 0.05 SOL
- **Total required**: 1.15 SOL

**With maxPositions = 1:**
- Max concurrent positions: 1
- Total capital required: 1.15 SOL
- Current balance: 1.22 SOL ✅

---

## 🎯 EXPECTED BEHAVIOR

### Deploy Scenario:
1. Bot finds candidate pool
2. Validates all filters (volatility, cooldown, age, etc.)
3. Deploys **1.0 SOL** into position
4. Reserves 0.1 SOL for gas
5. Remaining: ~0.12 SOL buffer

### Risk Management:
- Stop loss: -15% → Max loss per position: -$15 (at current SOL price)
- Take profit: +15% → Target profit: +$15
- With 1 SOL deploy, risk/reward is proportional

---

## 🔄 COMPARISON WITH PREVIOUS CONFIG

| Metric | Before (0.85 SOL) | After (1.0 SOL) | Change |
|--------|-------------------|-----------------|--------|
| Deploy amount | 0.85 SOL | 1.0 SOL | +17.6% |
| Max loss (-15%) | -$11.88 | -$14.01 | +$2.13 |
| Max profit (+15%) | +$11.88 | +$14.01 | +$2.13 |
| Required balance | 0.95 SOL | 1.15 SOL | +0.20 SOL |

**Impact:**
- Larger position size = larger potential profit/loss
- Same risk percentage (-15% SL, +15% TP)
- Requires slightly more capital (1.15 vs 0.95 SOL)

---

## 🚀 CURRENT STATUS

**Bot**: 🟢 RUNNING (PID 137218)  
**Config**: ✅ All values correct  
**Wallet**: ✅ Sufficient balance (1.22 SOL)  
**Filters**: ✅ Active (volatility ceiling, re-entry cooldown)  

**Ready to deploy 1 SOL per entry!**

---

## 📝 NOTES

### Why minSolToOpen = 1.15?
- Deploy: 1.0 SOL
- Gas reserve: 0.1 SOL
- Buffer: 0.05 SOL (for price fluctuations, tx fees)
- **Total**: 1.15 SOL minimum to open position

### Why gasReserve = 0.1?
- Typical Solana tx fee: 0.000005 SOL
- Deploy tx: ~0.01 SOL (with priority fees)
- Close tx: ~0.01 SOL
- Claim tx: ~0.01 SOL
- Swap tx: ~0.02 SOL
- **Total buffer**: 0.1 SOL is safe margin

---

**Updated by**: Kiro AI  
**Verified**: 2026-05-09 19:55 UTC  
**Bot restarted**: Yes (PID 137218)
