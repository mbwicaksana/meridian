# v2.9.6 — Configurable blackout

- Disable live screening blackout by user instruction.
- Configure enablement, timezone and HH:mm window through user-config.json.
- Validate startup settings; support overnight and timezone transitions.
- Preserve shared authorization across all existing entry callers.
- Regression coverage includes enabled boundaries, disabled behavior, custom
  window, overnight, DST, invalid settings and existing entry integrations.
- Scope: prds/meridian-v2.9.6-configurable-blackout-prd.md.
