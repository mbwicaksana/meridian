# Documentation audit — 2026-11-15

Scope: all Markdown under docs/, headings and content overlap, setup entry points,
root-config ownership and historical/version claims. Exact-content hashing found
no byte-identical files. Broad manuals repeated overlapping runtime/setup content
and contradicted current code (LLM requirement, Node 18, daily profit cap, obsolete
supervisor, sizing, blackout, defaults/). They are preserved under archive/ with
explicit historical warnings rather than silently presented as current manuals.

Removed the duplicated corrupted 2.9.4 changelog section, retaining the intact
historical entry. Current setup instructions now have one entry point README.md,
one installation guide installation.md and one ownership guide configuration.md.
Detailed auto-bin tuning lives only in auto-bins-offset.md. Audits moved to dated
audits/ filenames. Historical PRDs may mention old paths as historical artifacts.
Other topic-specific notes retain paths for compatibility and are classified in
the index; they are not blanket-certified as current config values.

## Path migration

| Former path in docs/ | Current path |
|---|---|
| README.md (old body) | archive/legacy-readme.md |
| meridian-docs.md | archive/legacy-codebase-reference.md |
| meridian-docs-human.md | archive/legacy-operator-runbook.md |
| user-config-details.md | archive/legacy-user-config-reference.md |
| gmgn-config-details.md | archive/legacy-gmgn-config-reference.md |
| INSTALL-CONFIG.md | installation.md |
| AUTO-BINS-OFFSET.md | auto-bins-offset.md |
| RANGE-WIDTH-AUDIT-20261115.md | audits/2026-11-15-range-width.md |
| TRADING-AUDIT-20261115.md | audits/2026-11-15-trading.md |

No trading configuration or runtime behavior changed. Archived manuals preserve
historical prose/code samples, not executable installation instructions. Read the
current guides rather than following old commands inside those documents.
