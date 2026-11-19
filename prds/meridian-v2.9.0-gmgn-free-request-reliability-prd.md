# Meridian v2.9.0 GMGN Free Request Reliability PRD

## Status

- Owner: Meridian
- Created: 2026-09-16
- Target: 2.9.0; shipped manifests and current-version contract updated
- Status: implementation certified in isolated tests and independent review; not deployed
- Authorization: implementation and release metadata/docs only; deployment NOT performed or authorized by this record
- Scope: Meridian GMGN request scheduling, shared cooldown, duplicate work, discovery freshness, and operator reporting
- Provider plan: Free, confirmed by the operator
- Mandatory constraint: preserve candidate counts, selection rules, scoring and risk filters
- Charon: entirely out of scope; operator states it uses a different API

This release is separate from the 2.8.0 runtime/accounting work. The last recorded
2.8.0 cutover was blocked by an active position. Do not assume the on-disk package
version proves the running agent version. The reported failing notification
identified v2.7.0. A separately authorized rollout must verify the eventual
deployment baseline without overwriting unrelated work or combining unapproved
migrations.

The acceptance/evidence ledger is `meridian-v2.9.0-rollout-record.md`. Final
independent rereviews report no remaining findings and the final integrated
isolated release run passed. Historical 2.8.0 offline migration evidence
does not replace fresh position/accounting and storage preflight. No live status,
private configuration, logs or provider endpoints were inspected for this update.
The initial wired v2.9 checkpoint passes 128/129 cases; AC11 remains blocked by the
parent-owned omitted-delay correction (350 ms observed, 2500 ms required).
Standalone parity and the retained v2.8/current-version entry pass. The parent
will append final integrated evidence after its correction and run.

## Ringkasan Untuk Operator

Jumlah kandidat tetap. Bot akan mengatur giliran permintaan sesuai bobot data
GMGN Free, bukan meminta lebih sedikit kandidat. Permintaan yang sama dan masih
berjalan dapat dipakai bersama, tanpa menganggap data lama sebagai data baru.

Kalau GMGN membatasi akses, semua jalur Meridian yang memakai GMGN ikut menunggu
sampai waktu yang ditentukan provider. Pemeriksaan posisi, stop-loss dan trailing
tidak ikut dihentikan. Data risiko yang belum tersedia tidak boleh dianggap aman.

Tujuannya mengurangi request bertabrakan, pekerjaan berulang dan percobaan selama
ban. Tidak ada jaminan nol 429 atau profit meningkat. Paket Free tetap membatasi
kecepatan: semua kandidat bisa dipertahankan, tetapi waktu tunggu dapat bertambah.

## Evidence And Limits

Operator-supplied incident:

```text
Screening failed: GMGN /v1/market/token_top_traders HTTP 429:
IP is temporarily banned due to repeated rate limit violations
```

This establishes an upstream refusal on that request, not which earlier request
caused the ban. Telegram delivery and the displayed LLM name are not the failing
data source. No incident request timeline, effective live delay, reset timestamp,
or account quota response was inspected. Runtime logs, private configuration and
process environments were not read for this plan. No live GMGN probes were sent.

The provider's current published token skill, checked during the preceding
analysis on 2026-09-16, specifies Free rate/capacity 5/5, Plus 20/20, Pro 50/50:

https://github.com/GMGNAI/gmgn-skills/blob/main/skills/gmgn-token/SKILL.md#rate-limit-handling

| Endpoint | Weight used for the Free policy |
|---|---:|
| `/v1/market/rank` | 1 |
| `/v1/token/info` | 1 |
| `/v1/market/token_top_holders` | 5 |
| `/v1/market/token_top_traders` | 5 |

Rank weight reference:
https://github.com/GMGNAI/gmgn-skills/blob/main/skills/gmgn-market/SKILL.md#rate-limit-handling

The installed skill copy still describes a generic 20/20 bucket, so it must not
be treated as proof of this operator's quota. Published defaults are an initial
contract, not an assurance that all upstream IP/account limits are identical.
Observed 429/reset signals always take precedence over optimistic local budgets.

### Pre-Implementation Source Findings

These line references describe the captured baseline, not the updated source.

| Finding | Reference | Consequence |
|---|---|---|
| Timestamp/sleep pacing has no exclusive slot reservation | `tools/gmgn.js:26-32` | Concurrent callers can wake and send together |
| Main config fallback is 350 ms, while transport/example say 2500 ms | `config.js:393-396`, `gmgn-config.example.json:8-10` | An omitted setting can behave much faster than the example |
| Ban and exhausted-retry paths throw before parsing Retry-After | `tools/gmgn.js:209-222` | Caller receives no enforceable shared provider reset |
| Discovery uses a fixed 60-second backoff | `tools/screening.js:565-599` | May resume before an actual ban expires |
| Force-fresh bypasses backoff and shared in-flight discovery | `tools/screening.js:698-706` | Freshness requests can bypass safety/coalescing |
| Top holders/traders requested again on every fresh discovery | `tools/gmgn.js:914-989` | Info-token cache does not eliminate the heavy requests |
| Exact-candidate revalidation repeats full discovery | `index.js:2081-2089` | Rechecks unrelated candidates before one deployment |
| Deployment token-age reads use the same transport outside discovery | `tools/gmgn.js:237-249`, `tools/dlmm.js:2486-2502` | Discovery-only throttling is insufficient |

Baseline behavior already stops the remaining candidates on an explicit ban.
Preserve that protection rather than continuing to query each token during a ban.
`test/test-gmgn-upstream-hardening.js:397-443` contains a mocked exact-message
case. Existing pacing tests set delay to zero; they do not prove concurrent
weighted admission works. No new tests were run while writing the original plan;
subsequent implementation evidence is tracked separately in the rollout record.

### Workload Illustration, Not Incident Measurement

For rank requests R, token-info misses M, and Stage-2 survivors S:

```text
logical GMGN requests = R + M + 2*S
weighted units        = R + M + 10*S
```

For R=1 and M=S=20, this is 61 requests / 221 units. With all token info cached,
the same 20 survivors cost 41 requests / 201 units. At the proposed 4-unit/second
budget, 221 units represent roughly 55 seconds of refill work, not guaranteed
wall-clock latency. Retries, transport duration, initial balance and other
Meridian callers also affect elapsed time. **Do not change M/S limits to achieve
the target.** Existing provider rank caps are retained, not expanded or reduced.

## Goals And Non-Goals

Goals:

- All Meridian GMGN attempts obey one atomic weighted admission policy.
- Every 429 creates a common reset-aware cooldown, even with no retries remaining.
- Compatible duplicate reads share work without weakening freshness or identity.
- All currently eligible candidate work remains represented, completed or explicitly deferred.
- Required risk evidence remains mandatory before deployment.
- Cooldown and data freshness are visible without exposing keys or raw responses.

Non-goals:

- No reduction of rank count, enrichment count, final candidate count or holders/traders response limits.
- No new sampling, truncation, ranking change, filter reorder, score change or early selection from a partial scan.
- No longer holders/traders cache TTL as a shortcut; no change to existing info/discovery/stale TTL values.
- No change to screening/opportunity cron frequency, entry sizing, SL, trailing, cap, or strategy.
- No Charon changes, cross-application broker, key sharing, proxy/IP rotation, quota evasion or plan upgrade.
- No model switch, alternative provider substitution, or automatic use of missing data as an empty list.
- No fixes to unrelated 2.8.0 migration/deployment requirements.

Preserving candidate coverage is not a promise of identical decisions in a moving
market: later observations can legitimately change eligibility. Never freeze old
risk evidence solely to force the same trade result.

## Requirements

### W1. Atomic Weighted Admission

Introduce one small transport admission component, used by `gmgnFetch` on every
attempt, including retries, ranking recovery, fresh token-age checks and direct
Meridian CLI callers. Initial policy: 4 units/second refill, capacity 5 units,
one active network request. The 20% margin below the documented Free rate is a
conservative engineering choice, not a provider guarantee.

Reserve weight atomically immediately before dispatch. Refill never exceeds
capacity; a holders/traders call requires all 5 units. Cost is consumed once an
attempt is dispatched, including an error/timeout; do not refund failures and
accidentally exceed upstream limits. Every retry gets a new reservation. Generate
the authenticated request timestamp after admission, not before queue waiting.

Keep configured `requestDelayMs` as an additional minimum start-spacing, not a
substitute for weights. Reconcile omitted defaults to 2500 ms. Do not rewrite the
operator's installed numeric value or lower it automatically. Reject nonfinite,
negative or otherwise malformed delay/retry settings explicitly; even an explicit
zero legacy delay cannot bypass weighted admission. Unknown endpoints require a
reviewed weight; reject safely rather than assume weight 1.

The scope of coordination is all Meridian processes for the same installation,
provider origin and credential generation. A module-local timestamp alone is
insufficient for separately launched CLI commands. Use a private local admission
record/lease via the existing persistence/locking facilities; no daemon or new
dependency is required. Never persist credentials, full URLs or raw responses.
Any opaque internal credential partition identifier must not appear in logs.

Persist token balance/reservation time, next permitted send, cooldown and the
single recovery-probe lease so a restart cannot clear a ban or grant a fresh
burst. Unknown/corrupt shared state blocks admission rather than resetting it to
full capacity. Clean first initialization starts empty. Clock rollback cannot
mint tokens; owner death recovery must not release another process's live lease.
Document wall-clock/monotonic conversion and test clock changes across restarts.

Use cancellable asynchronous waiting, never block the event loop or hold a
filesystem lock while sleeping/networking. Retain concurrency occupancy until
transport/body handling has settled or cancellation is confirmed; an ignoring
dependency cannot produce overlapping requests through premature slot release.

### W2. Reset-Aware Cooldown

On HTTP 429, structured `RATE_LIMIT_EXCEEDED`/`RATE_LIMIT_BANNED`, or the recognized
temporary-ban message, update shared cooldown before returning an error. This is
required on the first error, the last retry, and a ban that is never retried.

Parse only allowlisted fields:

- `Retry-After`: duration seconds or valid HTTP date.
- `X-RateLimit-Reset`: Unix seconds, according to the published contract.
- Body `reset_at`: Unix seconds.

Validate types/units and bound date arithmetic. Never convert missing/null/empty
headers to zero. Use the latest valid deadline when signals disagree, preserve
any later existing deadline, and add a 2-second safety margin. Without a usable
future deadline, pause for 5 minutes plus margin, explicitly labeled a local
fallback estimate. Do not retry earlier just because a supplied deadline is
unexpectedly far away; hold safely and request review instead of clamping it down.

Cooldown blocks *all* new Meridian GMGN dispatches, including force-fresh and
deploy-age requests. Do not sleep inside a screening/entry critical section for
the full ban duration: return typed `deferred_rate_limit` with `retry_at`, release
workflow resources and let future scheduling observe the common gate. Do not
increase the normal request retry budget or add a second independent retry loop.

After expiry admit one ordinary queued request as a recovery probe, not an extra
quota-check call. Other admissions remain closed until that probe receives a
valid non-rate-limited response. A new 429 extends cooldown; network/5xx failure
uses bounded existing retry/backoff plus jitter without releasing an uncontrolled
queue burst. Existing per-request timeout/retry behavior remains bounded.

If the probe exhausts retries, loses all subscribers or its owner exits, release
only its own probe lease and keep admission closed with a next-probe deadline.
For terminal network/5xx failure use 30 seconds plus 0-5 seconds of jitter; for
cancellation before dispatch, return the role to the next eligible ordinary
request without consuming quota. Cancellation after dispatch requires confirmed
transport termination before transfer. A later ordinary request may become the
next probe at that deadline. Authentication/permission errors stay explicitly
blocked for operator correction, not endlessly probed. This state machine must
neither reopen optimistically nor strand cooldown on a request that no longer
exists; it does not extend any individual request's retry budget.

### W3. Compatible Coalescing And Freshness

Merge in-flight *read* requests only when provider/credential generation, method,
path, normalized params/body and freshness requirements match. Exclude generated
timestamp/client ID from the identity. Different mint, chain, holder limit, sort
order or tags must not share a result. Do not coalesce write/transaction requests.

Each consumer has its own cancellation/deadline. One consumer abort must not
cancel work still needed by others; a failed request must not become cached
success. Release all subscribers on failure and keep queue bounds explicit.

Force-fresh means bypass reusable cached results, **not bypass admission or
cooldown**. It may join an in-flight fetch only if the fetch's actual request time
meets its minimum observation requirement. Otherwise queue one compatible fresh
generation. Preserve true `requested_at`/`received_at`; do not stamp an older
observation with a new time when another consumer joins it. Deployment-age checks
remain subject to their original freshness/identity gates.

Discovery coalescing must match the full effective filter/scoring configuration
and candidate envelope, not only an unkeyed global promise. A consumer requesting
more candidates cannot silently inherit a smaller in-flight result. Coalesce
compatible concurrent scans; incompatible scans wait fairly, without dropping
their candidate requests or restarting the completed work of another scan.

### W4. Preserve Candidates And Conditional Target Revalidation

Keep the same rank snapshot, Stage-1/Stage-2 enrichment envelope, final limits,
filter inputs and scoring rules for each equivalent input fixture. In successful
runs every candidate that previously reached a stage must still reach it, unless
the unchanged rule rejects it. Do not process only a convenient subset to finish
earlier. All candidates must be assessed before making a full-scan ranking claim.

Replace opportunity's whole-universe revalidation before deployment with a
target-specific refresh only if it can establish the **same admission contract**:
exact mint/pool, ranking eligibility where required, all relevant risk checks,
fresh price/pool/age evidence and unchanged fallback ordering. Share underlying
per-candidate evaluation with full discovery rather than duplicate divergent
logic. Refresh the shared rank data when rank membership/order itself is part of
admission. A target refresh is not permission to bypass ranking gates.

If full-discovery equivalence cannot be established for a branch, retain its
complete fresh discovery behind the limiter instead of weakening admission.
This fallback preserves candidates at a latency cost. Document the branch and
request counts; do not claim eliminated work that still runs.

Implementation decision: use `full_discovery_fallback` for expired exact-candidate
revalidation. No target-only equivalence or unrelated holder/trader savings is
claimed. At most one complete force-fresh `getTopCandidates({limit:10})` scan runs
with the unchanged configured enrichment envelope and normal bounded workflow
budget, before entry/wallet ownership. Exact pool/mint must remain in the final
shortlist; original parent fallback order is retained.

The baseline exact-only 60-second revalidation clock begins at successful FULL
evaluation completion, not rank request time. `requested_at` and `received_at`
remain actual observations; `raw_completed_at` fixes the original raw-cache expiry;
immutable `completed_at` records the first full evaluation for that generation.
Delivery, subscriber joins, repeated post-enrichment and LLM completion cannot
renew it. In-process provenance and final synchronous generation checks follow the
last availability await. An expired refreshed generation defers without a loop.
This introduces no universal 60-second rank/competitor gate and does not weaken
separate response-receipt token-age, pool/mint, wallet, exposure/cap or pre-sign
checks. It does not assert simultaneous or uniformly sub-60-second observations.
Existing 60-second raw, five-minute info and 30-second OKX cache TTLs are unchanged;
force-fresh still honors minimum request time, cache bypass and common admission.

When cooldown or deadlines interrupt a scan, report `deferred`/`incomplete`, never
complete with fewer candidates. Retain a bounded accounting of the selected
cohort and unfinished work. Resume only where evidence remains within existing
freshness limits; otherwise supersede/revalidate the generation explicitly.
Do not reuse a pre-ban risk snapshot as current or retain an unbounded queue of
obsolete market generations. Expiry/supersession is visible, not silent filtering.

### W5. Backpressure And Protection

Network-attempt timeouts start at dispatch; caller freshness/deadlines also cover
queue waiting. Queue capacity, consumer deadline and per-scan selected count are
separate concepts: a full transport queue defers the workflow, it must not lower
`enrichLimit` or throw away the last candidates. Bound memory and subscribers;
expired/cancelled work cannot starve newer scans. Establish and test explicit
fairness between discovery and time-sensitive fresh-evidence reads.

If sustained demand exceeds Free capacity, show backlog/age and defer entry where
required evidence expires. Do not hide the limitation by claiming the same scan
speed or promising preserved profit. The only levers in this release are valid
work sharing, correct pacing and explicit waiting, not reduced candidates.

Do not hold `_managementBusy`, `_entryBusy`, wallet leases or close serialization
while waiting minutes on a GMGN cooldown. An entry requiring GMGN can be deferred;
SL/trailing and risk-reducing close paths must remain executable using their own
valid evidence. Do not route unrelated Meteora/RPC/Telegram calls through the
GMGN limiter or pause all autonomous management.

### W6. Operator Reporting

Replace a known rate-limit failure's generic cycle message with a clear reason,
retry time and coverage state, for example:

```text
Screening ditunda: GMGN sedang membatasi akses.
Percobaan berikutnya paling cepat 21:05:02 WIB (waktu dari GMGN).
Kandidat tidak dikurangi; pemeriksaan belum lengkap.
```

That is the earliest permitted request time, not a promise the next cron runs at
that instant. If time is estimated, say so. Only say position protection remains
active when the reporting path can establish that state; otherwise make no health
claim. Preserve existing notification delivery/deduplication contracts and avoid
one ban notification per candidate or per blocked subscriber.

Allowlisted diagnostics: endpoint enum, caller enum, attempt, weight, queue wait,
HTTP status, in-flight share outcome, cooldown source/deadline and scan stage
counts. No API keys, credential hashes, full request URLs, raw bodies, cookies or
arbitrary provider instructions. Show missing risk evidence as unavailable, never
as zero holders/traders or a passing candidate.

## Test And Acceptance Matrix

Tests must first reproduce the pacing/cooldown bypasses with fake clocks/network,
then assert corrected behavior. Use the existing source-only network-disabled
sandbox, synthetic config and isolated persistence; no real GMGN stress tests.

| ID | Required acceptance |
|---|---|
| AC01 | Concurrent 1/5-weight requests and retries never exceed capacity/refill; heavy-heavy and heavy-light spacing follows available units, not wake-up races |
| AC02 | Multiple Meridian processes and restart share budget/cooldown; clock shifts, corrupt files and crashed owners cannot grant an unsafe burst |
| AC03 | Ban and final-attempt 429 update cooldown before exit; reset seconds/date/body, absent header, conflicting deadlines and invalid timestamps covered |
| AC04 | No GMGN dispatch during cooldown from cron, manual, opportunity, force-fresh, token-age or retry paths; exactly one recovery probe across processes; exhausted/cancelled/dead-owner probes transfer safely without permanent deadlock or retry storms |
| AC05 | Same compatible concurrent read makes one upstream call; different parameters/identity/freshness stay separate; one cancelled subscriber does not cancel others |
| AC06 | Force-fresh skips cache but honors limiter; data older than a consumer's required time cannot be relabeled fresh |
| AC07 | Identical 20/40/60-candidate fixtures retain every stage's candidate IDs, counts, ordering, scores and exclusions; limits and risk thresholds unchanged |
| AC08 | Exact-target refresh passes the same applicable admission gates; no unrelated holder/trader calls when equivalence is proven; fallback keeps full discovery otherwise |
| AC09 | Cooldown/deadline/queue saturation marks scans deferred, not successfully smaller; pending cohort and expiration/supersession are explicit and bounded |
| AC10 | Injected GMGN ban/slow transport does not block independent SL/trailing management or leak entry/wallet leases; missing GMGN evidence never authorizes entry |
| AC11 | Missing/invalid delay and retry config cannot disable admission; configured minimum delay is respected and no installed values silently rewritten |
| AC12 | Telegram receives one honest deferred summary with validated WIB retry time/source; secrets/raw upstream content absent from all diagnostics |
| AC13 | Existing upstream hardening, rank, screening, opportunity, deployment-age, daily-cap and exit suites plus full isolated release tests/builds pass |

Performance report must give cold/warm request counts, weighted units, total scan
time, queue p95/max, evidence age and duplicate work avoided for the unchanged
candidate fixtures. Use zero-429 compliant mock provider behavior as a test, not
as a production guarantee. Include a second uncoordinated mock caller/IP limit to
prove real 429 signals still stop Meridian even when its local budget is legal.

## Implementation Sequence

1. Capture source baseline and relevant incident metadata available without private logs/config. Pin reviewed provider weights/reset semantics and record assumptions.
2. Add failing concurrency, ban-reset, force-fresh and subscriber-freshness tests with synthetic data.
3. Implement the common admission/cooldown component and wire every Meridian GMGN caller, including CLI. Keep credentials outside persistent state.
4. Route shared and force-fresh discovery through the gate; add compatible read sharing and candidate-coverage reporting.
5. Use the permitted complete-discovery fallback where target-specific equivalence is not proven; do not claim target-only savings. Add operator summaries and safe metrics.
6. Run the acceptance matrix and full sandbox regression/build checks. Review candidate parity and fresh-evidence ages, not merely fewer 429 messages.
7. Prepare approved 2.9.0 version/changelog/rollout metadata, append final review/run evidence, and certify implementation separately from deployment. Review the historical 2.8.0 baseline under fresh preflight and obtain separate deployment approval.

Likely files: `tools/gmgn.js`, `tools/screening.js`, `config.js`, `index.js`,
GMGN call boundaries in `tools/dlmm.js`/`tools/executor.js`, a small provider
admission helper, and focused tests. Touch CLI/Telegram only for shared admission
and reporting where necessary. No unrelated storage, trading or Charon changes.

## Rollout And Rollback

- Inspect only approved safe settings/status to verify actual deployment baseline and Free-policy selection; do not expose configuration secrets.
- Deploy only after separate approval and position/accounting preflight; the existence of this PRD is not restart authorization.
- First live observation uses normal candidate counts and ordinary scheduling, not quota-saturation tests. Record safe request/cooldown metadata and scan completeness.
- Stop rollout for any candidate truncation, evidence-freshness bypass, unexpected entry authorization, protection stall, secret leakage or request dispatch during a known ban.
- Preserve the latest cooldown across rollback/restart; do not revert to a client that immediately forgets an active provider ban.
- Do not reduce candidate counts or disable risk filters as an automatic rollback measure. No IP/key rotation or Charon change is authorized.

## Honest Completion Criteria

Implementation is complete only when all acceptance cases are evidenced and every
Meridian GMGN path uses the same applicable safety gate. Deployment completion is
separate and must include real observation of normal scans and a safe cooldown
transition if one naturally occurs. Lack of a new ban during a short observation
window is not proof that bans can never recur.

Open validation points for implementation: provider header presence for this
account, any additional upstream IP/account limits, actual concurrent Meridian
CLI use, and observed freshness/backlog under unchanged candidate demand. None
justifies reducing the operator's candidate universe or assuming Charon caused
the original ban.
