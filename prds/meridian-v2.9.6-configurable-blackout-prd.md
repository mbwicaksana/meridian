# Meridian v2.9.6 — Configurable screening blackout

## Goal
Disable live blackout at user request and move its enablement, timezone, and
daily time window into user configuration. All existing entry authorization
paths must share one evaluator.

## Contract
- `screeningBlackoutEnabled`: boolean, default false; live false.
- `screeningBlackoutTimezone`: Intl-supported timezone, default Asia/Jakarta.
- `screeningBlackoutStart`: HH:mm, default 01:00.
- `screeningBlackoutEnd`: HH:mm, default 04:00.
- Startup-loaded settings; restart required after edits.
- Enabled windows are start-inclusive/end-exclusive, including overnight windows.
- Equal start/end and invalid settings reject startup with a config error.
- Disabled policy never blocks entries, even during the former blackout window.
- Enabled invalid clock evaluation remains fail-closed. Resume time follows the
  configured timezone, including timezone offset transitions.
- Screening, opportunity, CLI, tool visibility, executor, and last-mile deploy
  checks continue using the shared evaluator. Management/close stay available.
- Decision/rejection metadata describes the configured window, not a fixed one.

## Scope and acceptance
Implement config validation, shared evaluator, regression coverage for enabled
and disabled modes, custom/overnight windows, boundaries, timezone, invalid
config/clock, and existing entry integrations. Bump package and lockfile to 2.9.6.
Document live config, review scoped diff, commit scoped changes, restart PM2 and
verify LIVE startup, scheduler, runtime version and disabled policy. No changes
to exit rules, sizing, RPC settings, or daily profit cap are required.
