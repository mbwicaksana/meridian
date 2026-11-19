# Deterministic live runtime

Main index now imports deterministic-runtime instead of agent.js. No OpenAI client
is initialized by this runtime. Scheduled screening ranks the existing passing
shortlist and executes through the existing toolExecutionContext, executor and
tool-finish hooks. All generation, opportunity, lock and preflight guards remain.
Canonical sizing is used; no explicit amount is supplied. One attempt per cycle
is the conservative limit: blocked/pending/ambiguous results do not trigger a
fallback order. This intentionally defers the PRD's optional three-attempt fallback.

Legacy free-text tool calls (Telegram chat, TTY numeric/auto via agent and learn)
now return a disabled/help response, without inference or writes. Structured
commands continue their existing handlers. Scheduled screening remains automatic.
Legacy position text instructions are explicitly unsupported; standard exit
guards remain active. Health performs a fresh position scan and logs its status.
Old model fields and prompt construction remain compatibility scaffolding and
do not select a provider. The old agent module remains on disk for rollback/tests.

Verification: runtime imports/tests with LLM environment keys removed, injected
executor single-attempt behavior, pending results, guard failure, natural-language
disable response, selector tests and five actual entry callback/preflight tests
passed. This is not a full-process credential-free startup test or evidence of a
completed live deployment cycle. No profitability improvement is claimed.

Rollback requires reverting this release and restarting only after reconciliation
of any pending transaction. Preserve all exposure and transaction ledgers.
