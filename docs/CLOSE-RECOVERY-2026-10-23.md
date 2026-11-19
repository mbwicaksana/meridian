# Interrupted close recovery

Position `2WMA9k2cqk2EwGkJVMzUW3Np1BUxiUJz5VzgND1j7xoD` had pending attempt
`f70223a7-2aa6-4502-8875-04fad7ca9d6d` created at 02:55:43 UTC. The process
received SIGINT at 02:55:43.893, immediately after the close preflight began.
Reconciliation correctly reported still_open but could not resolve the marker.

Recovery was performed with the bot stopped. Finalized position signature history
contained only the deployment transaction at 02:15:37 UTC, and the finalized
position account remained present. The old transaction validity window had long
elapsed. The existing resolvePerformancePendingFailure helper cleared that exact
attempt; no accounting settlement was fabricated. The bot was then started to
resume normal exit evaluation.

Shutdown now waits up to 45 seconds for management-dispatch closes tracked in
_closeInFlightPositions and ignores duplicate shutdown signals. This reduces
restart interruption; it does not provide durable submission journaling or cover
all execution paths, forced kills, or closes exceeding the drain deadline.
