# Bulk historical candle fetch

Post-close Analysis offers Fetch all candles for the current closed STOP_LOSS /
RECOVERY_GUARD list. Each trade covers deployment through close + two hours.
One background job runs per server, duplicate starts reuse it, and six-page
batches continue until their actual termination condition. Existing valid cache
is reused. Progress persists across refresh; a server restart marks an unfinished
job interrupted and the next click reuses candle checkpoints.

All outbound requests from this service, including retries and mint-decimal RPC
reads, share a serial limiter initially spaced six seconds apart (10 RPM).
429 doubles spacing up to 30 seconds; retries also honor Retry-After up to the
existing 60-second cap. This is an operating starting point, not a measured
provider maximum, and does not limit requests from other processes.

Request attempts are appended to dashboard/data/post-close/requests.jsonl with
provider category, attempt, HTTP status, latency, rolling 60-second request count,
configured RPM and job ID. URLs/keys are excluded. UI polls job status every two
seconds and displays progress, current trade, available/partial/unavailable,
recent results and rate-limit counts. Cached jobs need fewer remote calls.

Checks: dashboard build/typecheck, pagination/retry regression extended with job
completion, duplicate-start and credential-free logging checks. Bulk live fetch
is user-triggered; no safe maximum RPM is claimed before observing real runs.
