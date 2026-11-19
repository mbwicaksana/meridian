# Meridian v2.1.3 GMGN Upstream Error Hardening Plan

## Status

Proposed executable PRD. This document specifies a future patch only. It does
not change runtime code, configuration, process state, screening thresholds, or
on-chain behavior.

## Intent

Make GMGN screening degrade safely and readably when the upstream API or its
Cloudflare gateway returns an HTTP error, non-JSON response, timeout, or network
failure.

The patch must:

1. prevent raw HTML or arbitrary upstream response bodies from entering logs,
   filter reasons, LLM context, or Telegram reports;
2. retry a small, explicit set of transient failures;
3. bound each HTTP attempt with a timeout;
4. preserve the existing fail-closed screening gates; and
5. keep funnel output concise and useful to the operator.

This is availability and observability hardening. It must not weaken token,
holder, trader, pool, indicator, eligibility, or risk filters.

## Incident Summary

On 24 July 2026, GMGN returned an HTTP `502 Bad Gateway` response from
Cloudflare for a Stage 3 request. The response body was a complete HTML error
page.

The screening report contained:

```text
S3 pool:
  • King: <!DOCTYPE html> ... gmgn.ai | 502: Bad gateway ...
```

The `King` token name was valid. The HTML after the colon was the rejection
reason, not a pool name. The report renderer concatenated the valid token name
with an unsafe raw upstream error body.

The funnel also reported:

```text
GMGN funnel: ranked=97 -> S1=16 -> S2=9 -> S3=2 -> S4=1 -> final=1
No candidates available.
```

These statements refer to different boundaries:

- `final=1` is the GMGN Stage 5 candidate count; and
- `No candidates available` may be produced after later Meridian eligibility,
  risk, or enrichment handling leaves no candidate available to the screening
  cycle.

This PRD does not redefine funnel stage counts. It only requires the final report
to keep stage labels clear and error reasons safe.

## Root Cause

The primary defect is in `tools/gmgn.js:gmgnFetch()`.

Current behavior:

1. Read every response as text.
2. Attempt `JSON.parse(text)`.
3. On parse failure, store the complete body as `{ raw: text }`.
4. Build the thrown error message from:

   ```text
   payload.message || payload.error || payload.raw || status fallback
   ```

5. For a Cloudflare HTML response, `payload.raw` is the complete HTML page.
6. Stage 2, 3, or 5 catches store `error.message` as the filtered reason.
7. `index.js:buildGmgnFunnelReport()` renders the reason without normalization or
   a length bound.

The existing `response.ok` check correctly prevents the HTTP 502 response from
being treated as successful JSON. It does not prevent the unsafe body from
becoming an operator-facing error string.

Additional gaps:

- HTTP 5xx responses are not retried;
- GMGN fetch attempts have no explicit timeout;
- a `200` HTML/challenge response is not rejected as an invalid response;
- stage filter reasons have no central length or control-character bound; and
- the funnel renderer has no final defensive normalization.

## Decision Summary

| Area | v2.1.3 decision |
|---|---|
| Non-2xx response body | Never expose raw body |
| JSON error message | Allow only normalized, bounded text from explicit JSON fields |
| HTML or non-JSON success | Reject as invalid upstream response |
| HTTP 429 | Preserve Retry-After/rate-limit handling |
| HTTP 500/502/503/504 | Retry with bounded exponential backoff |
| Timeout/network failure | Retry within the same attempt budget |
| Other HTTP 4xx | Do not retry, except explicit retryable statuses |
| Stage failure | Skip affected token with a concise safe reason |
| Rank endpoint failure | Fail discovery with a concise safe error |
| Funnel report | Normalize and truncate name/reason defensively |
| Screening filters | No change |
| Discovery stage counts | No semantic change |
| Dependencies/services | Do not add |

## Goals

1. Replace Cloudflare HTML output with a concise reason such as:

   ```text
   GMGN /v1/market/token_top_holders HTTP 502 (Bad Gateway)
   ```

2. Retry transient gateway failures before skipping a token or failing rank
   discovery.
3. Ensure every attempt terminates within a bounded time.
4. Prevent upstream text from creating oversized Telegram messages or polluting
   logs and LLM context.
5. Preserve per-token isolation for Stage 2, 3, and 5 failures.
6. Preserve all current hard screening thresholds and fail-closed behavior.
7. Add deterministic tests using mocked HTTP responses, with no live GMGN calls.

## Non-Goals

1. Changing GMGN ranking, filtering, or candidate scoring.
2. Changing Stage 1 through Stage 8 definitions or counts.
3. Treating an upstream failure as a passing token or pool.
4. Falling back from GMGN screening to Meteora screening automatically.
5. Adding a circuit breaker, queue, proxy, database, service, or dependency.
6. Persisting raw GMGN response bodies for debugging.
7. Logging Cloudflare HTML, cookies, headers, API keys, or full request URLs.
8. Retrying every HTTP 4xx response.
9. Changing discovery cache TTL, stale window, or rate-limit backoff policy unless
   a focused test proves a compatibility fix is required.
10. Changing the v2.1.2 risk-calibration, stop-loss, management, transaction, or
    OOR-below contracts.
11. Restarting Meridian or changing production config as part of offline
    implementation.

## Authoritative Contracts

### A. Safe GMGN response parsing

`gmgnFetch()` must distinguish these response classes before returning or
throwing:

1. successful JSON;
2. successful non-JSON or malformed JSON;
3. non-2xx JSON error;
4. non-2xx HTML/text error;
5. timeout; and
6. network/fetch failure.

Successful JSON requirements:

- HTTP status is in the `2xx` range;
- response body parses as JSON; and
- parsed value is a JSON object or array accepted by the existing downstream
  unwrapping logic.

A `2xx` response with HTML, empty malformed content, or another non-JSON body is
not success. It must produce a safe `invalid_response` failure and participate in
the transient retry policy.

For non-2xx responses:

- never use the raw body as `Error.message`;
- never include HTML tags or a response-body excerpt in operator output;
- an explicit JSON `message` or `error` string may be used only after
  normalization and truncation; and
- status/path context must remain present even when a safe JSON message exists.

Approved message forms:

```text
GMGN /v1/token/info HTTP 400: <safe JSON message>
GMGN /v1/market/token_top_holders HTTP 502 (Bad Gateway)
GMGN /v1/market/rank invalid JSON response
GMGN /v1/token/info request timed out
GMGN /v1/token/info network error
```

Exact punctuation may vary, but tests must assert these machine-significant
facts:

- provider is `GMGN`;
- endpoint pathname is present;
- status or failure class is present;
- raw HTML is absent; and
- message length is bounded.

### B. Error text normalization

Implement one small shared normalizer for GMGN operator-facing error text. It
must:

1. accept only strings;
2. replace CR, LF, tabs, and repeated whitespace with one space;
3. trim leading/trailing whitespace;
4. reject or replace strings that look like HTML, including `<!DOCTYPE`,
   `<html`, `<head`, `<body`, or Cloudflare error markup;
5. remove control characters;
6. cap safe JSON error detail at 200 characters; and
7. return a status-based fallback when no safe detail remains.

Do not build a general HTML sanitizer. Upstream HTML is not useful operator
detail and should be discarded, not cleaned for display.

The normalizer must not receive or emit:

- `X-APIKEY`;
- GMGN API key values;
- credential-bearing URLs;
- request headers;
- response cookies; or
- the complete upstream body.

### C. Retry policy

The existing `config.gmgn.maxRetries` remains the retry budget. Its meaning is:

```text
total attempts = 1 + maxRetries
```

With the existing default `maxRetries=2`, GMGN may be attempted at most three
times per request.

Retry these failures:

- HTTP `408` Request Timeout;
- HTTP `425` Too Early;
- HTTP `429` Too Many Requests;
- HTTP `500` Internal Server Error;
- HTTP `502` Bad Gateway;
- HTTP `503` Service Unavailable;
- HTTP `504` Gateway Timeout;
- fetch/network errors; and
- timeout/abort errors caused by the per-attempt timeout;
- `2xx` malformed/non-JSON responses, because Cloudflare challenge/error pages
  can occasionally use a successful status.

Do not retry ordinary `400`, `401`, `403`, `404`, `409`, or other non-transient
4xx responses unless GMGN explicitly returns `429` or a documented temporary-ban
message.

Backoff:

1. Preserve a valid `Retry-After` header for HTTP 429.
2. Preserve the existing 60-second temporary-ban delay.
3. Otherwise use bounded exponential delays based on the current pattern:

   ```text
   min(30 seconds, 3 seconds * 2 ^ attempt_index)
   ```

4. Do not sleep after the final failed attempt.
5. Existing request pacing still applies before each attempt.

Retries must not change filtering authority. Exhaustion returns one safe failure;
it never converts the response into a candidate.

### D. Per-attempt timeout

Every GMGN request attempt must use an explicit 30-second timeout.

Use the existing platform facilities already used elsewhere in Meridian, such as
`AbortSignal.timeout(30_000)`. Do not add a timeout dependency or a new required
configuration key.

The timeout applies per attempt, not to the complete discovery cycle. Existing
request pacing and retry backoff remain outside the request timeout.

If future operators need configurable timeouts, that requires separate evidence;
v2.1.3 must not add speculative config surface.

### E. Stage failure behavior

Stage 1 rank request:

- if retries are exhausted, `discoverGmgnPools()` fails with one concise safe
  error;
- it does not fabricate an empty successful rank response; and
- the shared discovery caller may apply its existing cache/error behavior.

Stage 2 token info:

- an exhausted upstream failure skips only that token;
- the token-info cache entry is evicted as today;
- the filtered entry uses the token symbol/mint as `name`; and
- `reason` uses the safe GMGN error.

Stage 3 holders/traders:

- an exhausted failure skips only that token;
- the valid token symbol remains the name;
- the safe error becomes the reason; and
- raw response data never enters `holders`, `traders`, or the report.

Stage 5 pool selection:

- preserve existing per-token catch behavior;
- normalize its operator-facing reason through the same bounded path even when
  the source is not GMGN HTTP; and
- do not change pool-selection criteria.

Stage 4 indicator behavior is unchanged.

### F. Filter reason contract

Every `filtered_examples` / `all_filtered` entry exposed by GMGN discovery must
have:

```text
stage: finite integer
name: non-empty single-line text, max 80 characters
reason: non-empty single-line text, max 240 characters
```

Apply normalization at the point a caught error becomes a filtered reason. Do
not alter deterministic filter reasons such as:

```text
insider 35% > max 20%
bot degen 55.56% > max 50%
total fee 2.3137 SOL < min 8 SOL
```

These ordinary reasons must remain semantically and numerically intact.

If a token symbol itself is malformed, use its mint or `unknown` rather than
rendering HTML or multiline content.

### G. Funnel report defense in depth

`index.js:buildGmgnFunnelReport()` remains a renderer. It must not learn HTTP
status semantics or duplicate GMGN parsing logic.

Before interpolation, it must defensively normalize:

- `name` to one line and at most 80 characters; and
- `reason` to one line and at most 240 characters.

The renderer must never emit:

- `<!DOCTYPE`;
- `<html`, `<head`, or `<body`;
- more than one line for one filtered bullet because of untrusted input; or
- an unbounded reason.

The renderer may use a generic fallback such as `upstream error details omitted`
if an unsafe reason reaches this layer. This is defense in depth; the primary
sanitization remains in `tools/gmgn.js`.

Do not truncate the funnel counts or deterministic stage headings.

### H. Logging contract

GMGN failure logs must remain useful but bounded.

Approved example:

```text
[GMGN] Stage3 skip King: GMGN /v1/market/token_top_holders HTTP 502 (Bad Gateway)
```

Logs must not contain the raw Cloudflare page. One final exhausted failure should
produce one stage-skip log entry. Per-attempt retry logs may include endpoint,
status/failure class, attempt count, and delay, but not body content or API keys.

This patch does not require a new durable event schema.

### I. Cache behavior

Preserve current cache contracts:

- Stage 2 token-info cache stores successful analysis results;
- a Stage 2 fetch error evicts that mint so a later cycle can retry;
- shared discovery cache TTL remains 60 seconds;
- stale discovery window remains 180 seconds; and
- rate-limit discovery backoff remains 60 seconds.

Do not cache HTML, malformed responses, timeout results, network errors, or safe
error strings as successful token information.

The implementation must verify whether transient HTTP 5xx should activate the
existing discovery stale-cache path. Unless an executable test demonstrates an
existing contract already does so, v2.1.3 must not silently broaden discovery
backoff semantics. Retry at the HTTP layer is sufficient for this patch.

## User-Visible Behavior

Before:

```text
S3 pool:
  • King: <!DOCTYPE html> ... thousands of characters ...
```

After retries are exhausted:

```text
S3 pool:
  • King: GMGN /v1/market/token_top_holders HTTP 502 (Bad Gateway)
```

If a later retry succeeds, `King` continues through Stage 3 normally and no
failure reason is emitted for that request.

The report may still say `No candidates available` when all candidates are
filtered or unavailable after the relevant stages. This patch improves the
reason; it does not force a candidate through.

## Required Tests

Tests must use mocked `fetch` responses and isolated config paths. They must not
call live GMGN, Meteora, Cloudflare, or Telegram endpoints.

### Response parsing and sanitization

1. HTTP 502 plus Cloudflare HTML produces a concise status/path error.
2. The thrown error contains no `<!DOCTYPE`, `<html`, `<head`, `<body`, or HTML
   excerpt.
3. HTTP 400 JSON `{ "message": "bad address" }` preserves bounded safe detail.
4. HTTP 400 HTML ignores the body and reports status/path only.
5. HTTP 200 valid JSON returns the parsed payload unchanged.
6. HTTP 200 HTML is rejected as `invalid JSON response`.
7. HTTP 200 malformed JSON is rejected and never returned as `{ raw: ... }`.
8. Multiline/control-character JSON error detail becomes one bounded line.
9. Oversized JSON error detail is truncated to the approved bound.
10. API key/header values never appear in errors or retry logs.

### Retry and timeout

1. HTTP 502 followed by success retries once and returns the success payload.
2. HTTP 503/504 use the same transient retry contract.
3. HTTP 429 honors a valid `Retry-After` value.
4. Temporary-ban message preserves the existing delay behavior.
5. HTTP 400 is not retried.
6. A fetch rejection is retried within `1 + maxRetries` attempts.
7. A timeout/abort is retried and ends with a safe timeout error after exhaustion.
8. No sleep occurs after the final attempt.
9. Attempt count never exceeds `1 + maxRetries`.
10. Tests inject or fake sleep/time; they must not wait real 3-, 6-, 30-, or
    60-second delays.

### Pipeline behavior

1. Stage 2 exhausted 502 creates one filtered entry with the original token name
   and a safe bounded reason.
2. Stage 2 error evicts cached token info for that mint.
3. Stage 3 exhausted 502 skips only the affected token.
4. Another token can still reach Stage 5 after one token fails.
5. Stage 1 exhausted failure rejects discovery rather than fabricating success.
6. Deterministic filter reasons and numeric thresholds remain unchanged.
7. No malformed/error response is cached as successful token info.

### Funnel rendering

1. A deliberately injected HTML reason cannot appear as HTML in the rendered
   report.
2. Embedded newlines cannot create extra bullets or headings.
3. Name is bounded to 80 characters.
4. Reason is bounded to 240 characters.
5. Funnel counts and S2-S8 headings remain unchanged.
6. A normal reason such as `insider 35% > max 20%` is rendered unchanged.

Tests must invoke production functions or the actual discovery/report path.
Source-substring assertions alone do not satisfy acceptance.

## Rollout

### Phase 0. Baseline

1. Record the current `screeningSource`, GMGN base host, `maxRetries`, and request
   pacing without exposing the API key.
2. Record one sanitized example of the observed 502 incident.
3. Run the focused GMGN filter tests and default suite before implementation.
4. Record pre-existing unrelated failures without weakening assertions.

### Phase 1. Offline implementation

1. Implement safe response classification and bounded error construction.
2. Add transient retry and per-attempt timeout.
3. Normalize stage caught errors.
4. Add funnel defense in depth.
5. Run mocked focused tests, syntax checks, and `npm test`.
6. Do not restart or modify the running production process during this phase.

### Phase 2. Runtime activation

1. Restart the existing Meridian process only after tests pass and operator
   approval is obtained.
2. Confirm one process is running and the screening source is unchanged.
3. Trigger or wait for one normal screening cycle.
4. Verify no raw HTML appears in agent logs or Telegram output.
5. If GMGN is healthy, verify candidate and filter behavior is unchanged.
6. If GMGN is still returning 502, verify retries occur and the final reason is
   concise.

No configuration migration is required.

## Rollback

1. Revert only the v2.1.3 code/test/docs changes.
2. Restart the existing process using the prior release.
3. Do not change screening thresholds or the GMGN API key during rollback.
4. Preserve sanitized logs and test evidence.

Rollback may restore the prior verbose-error defect, so it should be used only
for a confirmed behavioral regression, not because GMGN remains unavailable.

## Risks And Mitigations

### Retries increase screening latency

Three attempts plus pacing/backoff can delay a token. Keep the existing retry
budget, use only explicit transient classes, cap backoff, and enforce per-attempt
timeouts.

### Retrying during a broad outage increases request volume

The attempt budget is small and request pacing still applies. Do not add
unbounded retries or per-stage parallel retry storms.

### Sanitization hides useful provider detail

Preserve endpoint, status, standard status text, failure class, and safe bounded
JSON messages. Raw Cloudflare HTML is not useful diagnostic detail.

### HTML is returned with HTTP 200

Require valid JSON for success. Treat malformed/non-JSON success responses as
transient invalid upstream responses.

### Renderer and fetcher sanitization drift

Primary normalization belongs in GMGN HTTP/stage handling. The renderer performs
only small generic one-line/length defense. Test both boundaries.

### Existing ordinary filter reasons are altered

Normalize only whitespace/control characters and enforce bounds. Add regression
tests for current numeric reasons and stage headings.

### “final=1” still appears with no available candidates

That can be valid because Stage 5 and later Meridian availability are different
boundaries. Preserve counts. Clarify labels in docs/report only if needed; do not
change stage semantics in this patch.

## Acceptance Criteria

1. A mocked Cloudflare HTTP 502 cannot place raw HTML in an error, filter entry,
   log, LLM context, or funnel report.
2. Non-2xx errors include safe provider, endpoint, and status context.
3. Safe JSON error detail is one line and bounded.
4. A `2xx` HTML or malformed body is rejected, never treated as a payload.
5. HTTP 500/502/503/504, network errors, and timeouts retry within the existing
   `1 + maxRetries` budget.
6. Ordinary non-transient 4xx responses do not retry.
7. Existing HTTP 429 `Retry-After` and temporary-ban handling remains intact.
8. Every request attempt has a 30-second timeout.
9. Stage 2/3 failures skip only the affected token after retry exhaustion.
10. Stage 1 exhaustion rejects discovery with a concise error.
11. Filter names are single-line and at most 80 characters.
12. Filter reasons are single-line and at most 240 characters.
13. The funnel renderer cannot emit HTML or multiline injected bullets.
14. Existing deterministic filter reasons, thresholds, stage counts, and
    candidate selection behavior are unchanged.
15. No error response is cached as successful token information.
16. No API key, auth header, credential URL, cookie, or raw response body appears
    in output.
17. Focused tests use mocked HTTP and do not perform network requests or real
    backoff sleeps.
18. Syntax checks, focused GMGN tests, and the unchanged default suite pass.
19. No dependency, service, database, queue, config key, or transaction path is
    added.
20. Production runtime/config are untouched until a separately approved rollout.

## Expected Future Implementation Files

The future patch should touch the smallest necessary subset:

- `tools/gmgn.js` for response classification, retry, timeout, and stage reason
  normalization;
- `index.js` for final funnel-renderer defense in depth;
- focused GMGN behavioral tests, preferably extending
  `test/test-gmgn-filter-reasons.js` or adding one narrowly scoped test file;
- `package.json` only if a new focused test must enter the default chain; and
- docs/changelog after implementation.

Do not modify screening thresholds, `user-config.json`, `gmgn-config.json`,
state, lessons, pool memory, executor, DLMM transaction code, wallet code, or
runtime process state for this patch.

## Definition Of Done

The patch is done when a GMGN/Cloudflare 502 is retried within a bounded attempt
and timeout contract, then either succeeds normally or produces one concise safe
stage reason; raw HTML cannot reach logs, filter telemetry, LLM context, or
Telegram; existing screening filters and stage semantics remain unchanged; and
all focused plus default tests pass.
