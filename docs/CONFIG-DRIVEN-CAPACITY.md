# Config-driven deployment capacity

With `activePositionTierSizingEnabled: false`, `maxPositions` is any positive
safe integer. It controls both the capacity limit and the remaining-slot divisor.
Live setting: `maxPositions: 5`.

Allocation = floor to 0.01 SOL of min((free SOL - gasReserve) / remaining slots,
maxDeployAmount). Existing sizing/admission validity and minimum checks apply.
Reserved deployments consume slots. Five slots use divisors 5, 4, 3, 2, 1.
Open positions are not resized. Management config reload picks up future changes.
Legacy tier sizing (`true`) retains its separate eight-position policy.
