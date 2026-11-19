# Filter Effectiveness Monitoring

## Overview
After implementing new loss-prevention filters (re-entry cooldown, volatility ceiling), this monitoring system tracks their effectiveness.

## New Filters Implemented (2026-05-09)

### 1. Re-Entry Cooldown
- **Config**: `repeatDeployCooldownEnabled: true`, `repeatDeployCooldownHours: 4`
- **Purpose**: Prevent re-deploying to same token within 4 hours after close
- **Target**: OPM-like scenarios (deployed 4x in 4.5h, last 2 were losses)
- **Expected impact**: Block 40% of observed losses (-$17.94 saved)

### 2. Volatility Ceiling
- **Config**: `maxVolatility: 6.0` (changed from 20)
- **Purpose**: Reject high-volatility tokens that dump rapidly
- **Target**: UAP (vol 5.95 → -37.2%), OPM (vol 15.06 → -14.98%)
- **Expected impact**: Block 60% of observed losses (-$34.61 saved)

### 3. Token Age Verification Logging
- **Config**: Enhanced logging for `minTokenAgeHours: 2`
- **Purpose**: Monitor age filter effectiveness, detect bypasses
- **Log format**: `[AGE_CHECK] TokenName: age=X.XXh, min=2h, PASS/REJECT`

## How to Monitor

### Real-time Monitoring (via bot.log)
```bash
# Watch for filter rejections in real-time
tail -f ~/meridian/bot.log | grep -E '\[RE-ENTRY_COOLDOWN\]|\[VOLATILITY_CEILING\]|\[AGE_CHECK\]'
```

### Daily Report
```bash
# Run monitoring script for last 24 hours
cd ~/meridian
node filter-effectiveness-monitor.js --since "$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
```

### Weekly Report
```bash
# Run monitoring script for last 7 days
cd ~/meridian
node filter-effectiveness-monitor.js --since "$(date -u -d '7 days ago' +%Y-%m-%dT%H:%M:%SZ)"
```

### All-time Report
```bash
# Run monitoring script for all time
cd ~/meridian
node filter-effectiveness-monitor.js
```

## What to Look For

### Success Indicators
- **Re-entry cooldown rejections > 0**: Filter is catching repeat deploys
- **Volatility ceiling rejections > 0**: Filter is catching high-vol tokens
- **No new losses with similar patterns**: OPM-like or UAP-like losses stopped

### Warning Signs
- **Zero rejections after 48 hours**: Filters may not be triggered yet, or config not loaded
- **New losses with vol >6**: Volatility ceiling not working
- **New losses from re-entry**: Cooldown not working

## Expected Timeline

### First 24 hours (2026-05-09 → 2026-05-10)
- Filters should start rejecting candidates
- Expected: 1-3 volatility ceiling rejections
- Expected: 0-1 re-entry cooldown rejections (depends on if bot tries to re-enter)

### After 48 hours (2026-05-11)
- Should have enough data to assess effectiveness
- Run report and check:
  - How many rejections?
  - Any new losses with similar patterns?
  - Are filters too strict (rejecting good candidates)?

### After 1 week (2026-05-16)
- Full assessment of filter effectiveness
- Decision point: Keep filters as-is, or adjust thresholds?
- Consider implementing P2 recommendations (volatility-adjusted SL/sizing) if still seeing losses

## Troubleshooting

### "No rejections detected yet"
**Possible causes:**
1. Bot hasn't restarted yet (config not loaded)
2. No candidates triggered filters yet (market conditions)
3. Filters not working (bug in implementation)

**Action:**
- Check bot is running: `tmux attach -t meridian`
- Check config loaded: `grep -E 'repeatDeployCooldownEnabled|maxVolatility' ~/meridian/user-config.json`
- Wait 24-48 hours for more data

### "Too many rejections, no deploys"
**Possible causes:**
1. Filters too strict (maxVolatility 6.0 may be too low)
2. Market conditions (all tokens are high-volatility right now)

**Action:**
- Check how many candidates are being screened: `tail -100 ~/meridian/bot.log | grep "Stage"`
- If >50% rejected by volatility, consider raising to 7.0 or 8.0
- Consult with user before changing thresholds

## Contact
For questions or issues, check AGENTS.md or ask in Telegram.

---
Last updated: 2026-05-09
