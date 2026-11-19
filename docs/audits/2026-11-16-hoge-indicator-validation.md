# HOGE indicator validation correction

On 16 November 2026 at 11:19 WIB, cached and refresh requests for mint
`FVzqGqRmr4UH1Fif6dewmwbJ1p4YUZCu8dcw4Efopump` returned HTTP 200,
89 fifteen-minute candles and non-stale metadata. Validation rejected the
negative lower Bollinger band, incorrectly reporting unavailable evidence.

Independent calculation over the last 20 closes (population standard deviation,
two deviations) matched the returned bands: lower -0.000003545049,
middle 0.000007527971, upper 0.000018600991. Negative statistical bounds are valid.

Validation now requires finite, ordered bands rather than positive lower bounds.
Positive candle close and Supertrend value, RSI bounds, direction and boolean
state validation remain enforced. Error diagnostics distinguish missing/invalid
fields, timeout, cancellation, HTTP errors and malformed JSON. Valid indicators
that fail entry rules are logged as rejected rather than unavailable.

The observed HOGE Supertrend was bearish without a bullish break, so this payload
still fails the existing bullish-entry requirement. This change does not imply
historical HOGE entries would have passed; their raw responses were not retained.

Regression tests cover negative/zero bands, missing/nonfinite bands, malformed
evidence and diagnostic categories. Entry eligibility regressions also pass.
