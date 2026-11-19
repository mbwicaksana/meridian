// Entirely synthetic provider data. No recorded markets, wallets, or configuration.
export const EPOCH = 1_700_000_000_000;
export const WEIGHTS = {
  '/v1/market/rank': 1,
  '/v1/token/info': 1,
  '/v1/market/token_top_holders': 5,
  '/v1/market/token_top_traders': 5,
};

export function candidateFixture(count, mixed, requestDelayMs) {
  const config = {
    tokens: { SOL: 'synthetic-sol' },
    gmgn: {
      apiKey: 'synthetic-offline-not-a-credential', baseUrl: 'https://gmgn.invalid',
      interval: '5m', orderBy: 'default', direction: 'desc', limit: 200,
      enrichLimit: count, holdersLimit: 100, requestDelayMs, maxRetries: 2,
      filters: ['renounced', 'frozen', 'not_wash_trading'],
      platforms: ['Pump.fun', 'meteora_virtual_curve', 'pool_meteora'],
      minMcap: 200000, maxMcap: 7500000, minVolume: 1000, minHolders: 300,
      minTokenAgeHours: 6, maxTokenAgeHours: 720, minTotalFeeSol: 8,
      athFilterPct: -10, maxRugRatio: 0.3, maxTop10HolderRate: 0.6,
      maxBundlerRate: 0.4, maxRatTraderRate: 0.2, maxFreshWalletRate: 0.3,
      maxDevTeamHoldRate: 0.05, maxBotDegenRate: 0.7, maxSniperCount: 20,
      sniperCountMode: 'shadow', maxSniperHoldRate: 0.3,
      lowFeeLowVolumeShadowEnabled: true, lowFeeLowVolumeFeeThreshold: 0.45,
      lowFeeLowVolumeVolumeThresholdUsd: 500,
      preferredKolNames: ['SyntheticPreferred'], preferredKolMinHoldPct: 1,
      dumpKolNames: ['SyntheticDump'], dumpKolMinHoldPct: 0.5,
      indicatorFilter: true, indicatorInterval: '15_MINUTE',
      indicatorRules: { requireBullishSupertrend: true, rejectAlreadyAtBottom: true,
        requireAboveSupertrend: false, minRsi: null, maxRsi: null, requireBbPosition: null },
    },
    screening: {
      source: 'gmgn', minTvl: 3000, maxTvl: 150000, minFeeActiveTvlRatio: 0.45,
      maxFeeActiveTvlRatio: 5, minVolatility: 2, maxVolatility: 10,
      minBinStep: 50, maxBinStep: 125, minHolders: 300, minVolume: 1000,
      minMcap: 200000, maxMcap: 7500000, minOrganic: 45, minQuoteOrganic: 35,
      minTokenAgeHours: 6, maxTokenAgeHours: 720, athFilterPct: -10,
      allowedLaunchpads: ['pump.fun'], blockedLaunchpads: ['letsbonk.fun'],
      avoidPvpSymbols: true, blockPvpSymbols: false, timeframe: '5m',
    },
    indicators: { enabled: true, rsiOversold: 30, entryPreset: 'supertrend_break' },
    opportunity: { scoreTargets: { targetVolumeActiveTvlPct: 200,
      targetLpCount30m: 40, targetFeeActiveTvlPct30m: 0.3, targetActiveLiquidityUsd: 20000 } },
  };
  const records = Array.from({ length: count }, (_, i) => {
    const mint = `synthetic-mint-${String(i).padStart(3, '0')}`;
    const symbol = `SYN${String(i).padStart(3, '0')}`;
    const role = mixed ? i % 20 : -1;
    const token = {
      address: mint, symbol, volume: 10000 - Math.floor(i / 2) * 100,
      market_cap: 500000, bundler_rate: 0.1, holder_count: 500 + i,
      creation_timestamp: EPOCH / 1000 - 48 * 3600,
      smart_degen_count: i % 4, sniper_count: i % 2 ? 25 : 10,
      launchpad_platform: 'pump.fun', price: 0.5, swaps: 100 + i,
    };
    if (role === 0) token.market_cap = 199999;
    if (role === 14) delete token.creation_timestamp;
    if (role === 16) Object.assign(token, { market_cap: 8000000, bundler_rate: 0.9, volume: 900 });
    const info = {
      address: mint, symbol, holder_count: 500 + i, price: 0.5, ath_price: 1,
      total_fee: role === 15 ? 7 : 40, trade_fee: 10, circulating_supply: 1000000,
      stat: { top_10_holder_rate: role === 1 ? 0.61 : 0.2, dev_team_hold_rate: 0.02,
        bot_degen_rate: 0.1, fresh_wallet_rate: 0.1, top_bundler_trader_percentage: 0.1,
        top_rat_trader_percentage: 0.05, bot_degen_count: 12 },
      wallet_tags_stat: { smart_wallets: 2, renowned_wallets: 1, sniper_wallets: 2 },
      dev: { creator_address: role === 12 ? 'synthetic-blocked-dev' : `synthetic-dev-${i}` },
    };
    const holders = Array.from({ length: 100 }, (_, n) => ({
      address: `synthetic-holder-${i}-${n}`,
      name: n === 0 ? 'SyntheticPreferred' : n === 1 ? 'SyntheticDump' : `SyntheticHolder${n}`,
      tags: role === 2 && n < 31 ? ['sniper'] : n < 2 ? ['kol'] : n < 5 ? ['smart_degen'] : [],
      amount_percentage: n === 0 ? 0.02 : n === 1 ? (i % 2 ? 0.004 : 0.006) : 0.001,
    }));
    const traders = Array.from({ length: 100 }, (_, n) => ({
      address: `synthetic-trader-${i}-${n}`, name: `SyntheticTrader${n}`,
      tags: n < 3 ? ['kol'] : n < 6 ? ['smart_degen'] : [],
      buy_volume_cur: n % 2 ? 20 : 10, sell_volume_cur: n % 2 ? 10 : 20,
      profit: n % 3, sell_amount_percentage: n === 4 ? 0.9 : 0.1,
    }));
    const pools = role === 3 ? [] : [0, 1, 2].map(n => ({
      address: role === 19 ? undefined : `synthetic-pool-${i}-${n}`,
      name: `${symbol}-SOL`, token_x: { address: mint, symbol },
      token_y: { address: config.tokens.SOL, symbol: 'SOL' }, tvl: 30000 - n * 1000,
      pool_config: { bin_step: role === 6 ? 49 : 80, base_fee_pct: 0.8 },
    }));
    const details = pools.map((pool, n) => ({
      pool_address: pool.address, tvl: role === 5 ? 150001 : pool.tvl,
      active_tvl: 20000 + n * 1000, fee_active_tvl_ratio: n === 2 ? 4.9 : 0.5 + (i % 5) / 10 + n / 20,
      volatility: 3, volume: 4000 + i * 50, unique_lps: '40',
      positions_created: '41', active_positions: '42', active_positions_pct: 75,
      token_x: { organic_score: 70 },
    }));
    const chart = { latest: {
      supertrend: { direction: role === 4 ? 'bearish' : 'bullish', value: 0.4 },
      candle: { close: 0.5 }, rsi: { value: 50 }, bollinger: { upper: 0.7, lower: 0.3 },
    } };
    const confirmation = { enabled: true, confirmed: role !== 11, preset: 'supertrend_break',
      reason: 'synthetic bearish', intervals: [{ interval: '5_MINUTE', ok: true,
        confirmed: role !== 11, signal: { supertrendDirection: role === 11 ? 'bearish' : 'bullish' } }] };
    return { mint, symbol, role, token, info, holders, traders, pools, details, chart, confirmation };
  });
  // Rank order intentionally differs from volume order; adjacent volume ties test stability.
  const ranked = [...records.filter((_, i) => i % 2), ...records.filter((_, i) => !(i % 2))].map(r => r.token);
  return { config, records, ranked };
}
