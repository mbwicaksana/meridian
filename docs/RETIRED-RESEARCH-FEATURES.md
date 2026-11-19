# Retired research features — 2026-10-11

Trailing Shadow, Insights and Evidence (post-close productivity) have been
removed from dashboard navigation, routes and APIs. Their collectors, workers,
post-close hooks, estimators, replay CLIs and feature-specific tests are removed.
Historical PRDs describe retired functionality, not current supported features.

Existing trailing-shadow/, post-close-shadow/ and post-close-productivity/
historical data remain on disk as archives. The application no longer writes or
reads these research stores. Historical PRDs and changelogs remain for provenance.

Live trailing, inventory guard, transaction submission evidence, pending close
accounting, settlement reconciliation and trade history remain operational.
