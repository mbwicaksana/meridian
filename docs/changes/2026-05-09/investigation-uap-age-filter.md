# UAP Age Filter Investigation

## Initial Hypothesis (INCORRECT)
UAP was deployed 4 minutes after token creation, bypassing the minTokenAgeHours: 2 filter.

## Investigation Results

### Timestamps
- **Token creation**: 2026-05-08T12:16:14.000Z (timestamp: 1778242574)
- **Token open/migrated**: 2026-05-08T12:28:41.000Z (timestamp: 1778243321)
- **Deploy time**: 2026-05-08T16:26:46.014Z (timestamp: 1778257606)

### Age Calculation
- **Age at deploy**: 4.18 hours (250.53 minutes)
- **Config requirement**: minTokenAgeHours = 2
- **Result**: ✅ UAP PASSED age filter legitimately

## Conclusion
UAP did NOT bypass the age filter. The initial analysis was based on misreading timestamps.

## Actual Root Causes of UAP Loss
1. **High volatility (5.95)** → Now blocked by maxVolatility: 6.0
2. **Rapid dump** → 32 minutes to -37.2% loss
3. **Insufficient fees** → 8.55% fee yield couldn't offset -37.2% price dump

## Recommendation
No action needed for age filter. It worked correctly.

---
Date: 2026-05-09
Investigator: Kiro AI
