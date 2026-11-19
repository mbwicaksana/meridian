import type { EChartsOption } from "echarts";
import { Chart, Metric, PageHeader, Panel } from "./components";
import { number } from "./api";

// Frozen GeckoTerminal pool OHLC snapshot, retrieved 2026-11-18 15:48 WIB.
// DCI/SOL; DCI decimals 6, SOL decimals 9. Excludes the mixed close minute
// (15:30) and the still-forming 15:48 candle. Values are SOL per DCI.
const candles = [
  [31, 6.379250283586239e-6, 6.084333009572219e-6, 6.084333009572219e-6],
  [32, 6.53358054975842e-6, 6.084333009572219e-6, 6.5335804194921395e-6],
  [33, 6.745177442722739e-6, 6.46736923908468e-6, 6.74517728106742e-6],
  [34, 6.908360078607689e-6, 6.416164686762019e-6, 6.5713899619867e-6],
  [35, 6.85353177425829e-6, 6.571389542806339e-6, 6.85353177425829e-6],
  [36, 6.853534396467309e-6, 6.57138870071019e-6, 6.853534396467309e-6],
  [37, 7.019336281048829e-6, 6.5713899580333795e-6, 7.019336003036329e-6],
  [38, 7.09528941279212e-6, 6.7841440928452595e-6, 6.7841440928452595e-6],
  [39, 7.13209490038295e-6, 6.7841440928452595e-6, 7.13209490038295e-6],
  [40, 7.13209490038295e-6, 6.8384850287204694e-6, 6.8384850287204694e-6],
  [41, 7.132188663744269e-6, 6.6239606951066294e-6, 6.963626909866759e-6],
  [42, 6.963626909866759e-6, 6.36529810235055e-6, 6.41616647047214e-6],
  [43, 6.691645157744639e-6, 6.363635696543599e-6, 6.363635696543599e-6],
  [45, 6.363635696543599e-6, 6.31472698746223e-6, 6.31472698746223e-6],
  [46, 6.585849029794819e-6, 6.26460899283362e-6, 6.3148578420315e-6],
  [47, 7.01933592559921e-6, 6.31472591534787e-6, 7.01933592559921e-6],
];
const bin = (price: number) => Math.log(price * 1000) / Math.log(1.008);
const lower = -631;
const upper = -571;
// Historical high/low/close converted from the same captured OHLCV response.
// Consecutive one-minute candles starting at 14:33 WIB; rounded to 0.001 bin.
const entryBins = [
  [-571.018,-579.865,-571.362],[-571.362,-582.743,-575.362],[-568.999,-580.638,-568.999],
  [-568.999,-579.638,-574.638],[-569.362,-575.663,-574.638],[-574.638,-578.638,-578.638],
  [-575.362,-580.638,-575.362],[-573.54,-579.638,-573.54],[-571.362,-577.644,-571.362],
  [-571.362,-580.309,-580.309],[-580.309,-586.953,-585.638],[-576.868,-585.638,-582.638],
  [-576.362,-583.638,-581.638],[-574.362,-582.638,-574.362],[-573.362,-579.638,-579.638],
  [-573.532,-579.638,-579.638],[-575.362,-580.693,-580.693],[-580.693,-594.638,-594.638],
  [-588.362,-595.638,-588.362],[-586.362,-588.362,-586.362],[-585.78,-592.598,-592.598],
  [-592.598,-595.638,-595.638],[-591.362,-597.638,-591.362],[-591.362,-600.638,-594.092],
  [-589.169,-594.092,-589.169],[-588.362,-611.572,-609.638],[-602.362,-611.638,-610.638],
  [-605.298,-613.638,-608.362],[-603.362,-608.638,-608.638],[-598.362,-609.638,-598.362],
  [-597.362,-603.638,-603.638],[-598.88,-604.637,-603.638],[-598.362,-603.638,-598.362],
  [-594.362,-603.651,-594.362],[-592.362,-599.638,-598.187],[-593.362,-601.638,-595.265],
  [-595.265,-600.639,-600.638],[-594.362,-600.638,-594.362],[-593.362,-594.362,-593.362],
  [-592.362,-597.638,-597.638],[-591.752,-597.638,-591.752],[-591.752,-596.655,-596.655],
  [-591.362,-596.655,-591.362],[-590.362,-597.643,-597.643],[-593.362,-598.638,-593.362],
  [-592.366,-593.362,-592.366],[-592.362,-598.121,-598.121],[-598.121,-603.642,-603.642],
  [-603.642,-607.638,-607.638],[-601.132,-607.638,-601.132],[-601.132,-607.638,-607.638],
  [-607.638,-610.597,-610.597],[-610.597,-613.638,-613.638],[-613.638,-615.708,-615.638],
  [-615.638,-641.46,-634.362],[-628.362,-634.638,-629.362],[-629.362,-639.638,-639.638],
  [-634.319,-640.638,-639.564],
];
// Additional completed close-bin estimates from GeckoTerminal, fetched Nov 19.
// Sequential minutes 15:48 through 17:29 WIB, excluding the 17:30 boundary candle.
const extendedCloses = [
  -630.638,-638.638,-630.476,-634.638,-629.006,-617.362,-614.362,-615.638,-617.247,-618.1,
  -618.638,-611.426,-617.638,-612.362,-620.538,-623.638,-623.916,-619.362,-614.621,-606.362,
  -607.362,-613.477,-612.638,-607.362,-599.362,-592.911,-596.372,-597.638,-582.638,-575.362,
  -576.638,-577.638,-575.644,-567.889,-562.638,-567.362,-563.638,-557.083,-558.626,-556.362,
  -555.638,-557.362,-566.362,-561.638,-565.638,-558.362,-560.985,-559.362,-564.992,-567.645,
  -567.362,-566.362,-563.34,-557.877,-556.362,-557.911,-552.362,-558.638,-566.638,-568.638,
  -576.638,-570.362,-570.362,-576.638,-570.64,-570.362,-570.342,-575.174,-569.362,-567.528,
  -561.816,-559.934,-561.638,-553.431,-557.362,-560.362,-566.585,-569.638,-559.362,-558.638,
  -562.638,-559.369,-565.638,-556.577,-552.728,-554.638,-544.324,-556.362,-558.638,-553.362,
  -555.638,-558.93,-559.347,-567.362,-567.885,-558.452,-563.638,-564.362,-562.878,-562.362,
  -564.638,-569.699,
];
const minutes = Array.from({ length: 75 + extendedCloses.length }, (_, i) => 14 * 60 + 33 + i);
const clock = (minute: number) => `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, "0")}`;
const pool = "GAfi45KUZHSmMf1q6xMCRV2dQSMxEX7qiNrQcQhaL5fG";

export function PostClosePage() {
  const deepest = Math.min(...candles.map(row => bin(row[2])));
  const latest = extendedCloses[extendedCloses.length - 1];
  const option: EChartsOption = {
    tooltip: { trigger: "axis", valueFormatter: value => {
      if (value == null || value === "" || !Number.isFinite(Number(value))) return "No candle data";
      return `${Number(value).toFixed(2)} bins`;
    } },
    legend: { data: ["Candle close"], bottom: 0 },
    grid: { left: 65, right: 24, top: 40, bottom: 65 },
    xAxis: { type: "category", data: minutes.map(clock), name: "WIB" },
    yAxis: { type: "value", min: -12, max: 90, name: "Bins above lower boundary" },
    series: [{
      name: "Candle close", type: "line",
      connectNulls: true, symbolSize: 5,
      data: minutes.map((m, i) => {
        if (i >= 75) return Number((extendedCloses[i - 75] - lower).toFixed(3));
        const row = candles.find(c => c[0] === m - 15 * 60);
        const value = i < entryBins.length ? entryBins[i][2] - lower
          : row && Number.isFinite(row[3]) && row[3] > 0 ? bin(row[3]) - lower : null;
        return value !== null && Number.isFinite(value) ? Number(value.toFixed(3)) : null;
      }),
      lineStyle: { width: 3 },
      itemStyle: { color: "#2563eb" },
        markArea: { silent: true, itemStyle: { color: "rgba(22,163,74,0.08)" }, data: [[{ name: "Original range", yAxis: 0 }, { yAxis: 60 }]] },
        markLine: { symbol: "none", data: [
          { yAxis: 0, name: "Lower boundary", label: { formatter: "Lower boundary" } },
          { xAxis: "14:33", label: { show: false } },
          { xAxis: "15:30", label: { show: false } },
        ] },
    }],
  };
  return <div className="page">
    <PageHeader eyebrow="Historical replay / Preview" title="Post-close Analysis" intro="What happened after the exit? One recorded DCI trade, reconstructed from historical pool candles. All times WIB." />
    <Panel title="DCI-SOL" kicker="Stop loss · 18 November 2026" action={<a className="text-link" href="/trades">Trade history →</a>}>
      <p><strong>Fell further, recovered, then climbed above the original range.</strong> The two-hour replay shows an initial rebound with renewed dips, followed by a stronger recovery. The final completed candle closed above the upper boundary.</p>
      <div className="metric-grid">
        <Metric label="Settled P&L" value="−$60.70" note="−11.92% · 6.8 SOL deployed" tone="negative" />
        <Metric label="Deepest after close" value={`${number(lower - deepest, 1)} bins`} note={`${number(upper - deepest, 1)} bins below entry upper boundary`} />
        <Metric label="First return candle" value="15:33 WIB" note="About 3 minutes after close; candle precision" />
        <Metric label="Last completed candle" value="Above range" note={`17:29–17:30 · ${number(latest - upper, 1)} bins above upper boundary`} tone="positive" />
      </div>
    </Panel>
    <Panel title="From deployment to after close" kicker="1-minute candles · 14:33–17:30 WIB · 2 hours after close">
      <Chart option={option} ariaLabel="DCI estimated bin movement from deployment through stop loss and recovery, relative to the original lower range boundary" />
      <p>Zero = lower boundary (bin −631). The shaded area is the original 60-bin range, up to bin −571. Negative values are below range. Only candle closes are plotted. Missing candles (15:44) are bridged visually between valid points; no price is recorded for the missing minute. Deepest-drop metrics still use candle lows.</p>
    </Panel>
    <div className="split wide-left"><Panel title="Exit and recovery timeline">
      <dl className="definition-list">
        <div><dt>14:33:22 · Entry</dt><dd>6.8 SOL · bid/ask · 60 bins below · bin step 80</dd></div>
        <div><dt>15:29:49 · SL trigger</dt><dd>Observed active bin −636: 5 bins below range. Trigger P&L −15.27%.</dd></div>
        <div><dt>15:30:05 · Closed</dt><dd>Authoritative settlement −$60.70, including $21.90 earned fees.</dd></div>
        <div><dt>15:31 · Further decline</dt><dd>Lowest post-close candle price in the two-hour sample: estimated bin {number(deepest, 2)}.</dd></div>
        <div><dt>15:33 · First return</dt><dd>Candle high and close returned inside the original range.</dd></div>
        <div><dt>15:42–15:46 · Below again</dt><dd>Candle closes below range; no candle returned for 15:44.</dd></div>
        <div><dt>15:47 · Returned again</dt><dd>Candle closed inside range; further dips followed.</dd></div>
        <div><dt>16:21 · Above upper boundary</dt><dd>First post-close candle close above the original range, estimated bin −567.89.</dd></div>
        <div><dt>17:29–17:30 · Two-hour endpoint</dt><dd>Final completed candle closed at estimated bin {number(latest, 2)}, above the upper boundary.</dd></div>
      </dl>
    </Panel><Panel title="Evidence & coverage" kicker="Frozen snapshot · Not live">
      <p>Source: GeckoTerminal public pool OHLCV, extended with a historical fetch on 19 November. {entryBins.length + candles.length + extendedCloses.length} completed candles across {minutes.length} minute slots, starting at the deployment minute. Post-close candle lows were checked across the full two-hour window.</p>
      <p>Prices are SOL per DCI. Estimated bin = ln(price × 1,000) / ln(1.008), using DCI decimals 6 and SOL decimals 9.</p>
      <p>The entry and close markers identify their one-minute candles, which contain trades on both sides of those events. Post-close metrics use only 15:31 onward. The target endpoint is 17:30:05 WIB (close + 2 hours); the last included candle is 17:29–17:30. The 17:30 candle extends beyond the endpoint and is excluded. This is reconstructed candle data, not exact on-chain active-bin history.</p>
      <p>Returning to range does not establish that holding would have recovered the position’s P&L.</p>
      <a className="text-link" href={`https://www.geckoterminal.com/solana/pools/${pool}`} target="_blank" rel="noreferrer">View source pool ↗</a>
    </Panel></div>
  </div>;
}
