# Entry risk adjustment — November 5

Approved scope: main instance blackout 21:00–02:00 and 04:00–06:00 WIB;
automatic first base-mint exposure under 24 hours uses 50% canonical sizing.
Exactly 24 hours and repeat exposure retain full size. Explicit operator amounts
retain existing override behavior. Floor to cents once; never clamp upward to
minimum. Existing downstream minimum admission remains authoritative.

No change to exits, other entry filters, or second-server configuration. Existing
positions continue management during blackout. Historical benefits from these
two rules overlap and must not be added together as expected profits.

Acceptance: age boundaries, 12–24h reduction, repeat and explicit overrides,
rounding/no-clamp tests; blackout 01:59 blocked / 02:00 open, 04:00 blocked /
06:00 open. Commit scoped files and restart main Meridian. Review after seven
days, extending observation if the new first-exposure cohort remains small.
