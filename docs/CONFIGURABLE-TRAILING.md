# Dynamic trailing tiers

Live settings in `user-config.json`:

```json
{
  "trailingTriggerPct": 4,
  "trailingDropPct": 1,
  "trailingDropTiers": [
    { "peakPct": 5, "dropPct": 1 },
    { "peakPct": 10, "dropPct": 1.5 }
  ]
}
```

Add, remove or change any tier. `peakPct` is an inclusive minimum peak;
`dropPct` is the allowed decline in percentage points. The highest matching
threshold wins. Below the first threshold, `trailingDropPct` applies. An empty
array disables tier overrides. Activation still uses `trailingTriggerPct`.

Thresholds must be finite nonnegative numbers, without duplicates. Drops must
be finite positive numbers. Input order does not matter. Invalid reloads retain
the previous tier list. Config reload occurs on management cycles; after the
initial code deployment, editing these settings does not require a restart.
Legacy installations without a tier list retain the prior 5/10 thresholds.

Example custom tiers: 3% → 0.8 pp, 8% → 1.2 pp, 17% → 3 pp.
Close threshold = authoritative peak minus the selected gap; settlement can differ.
