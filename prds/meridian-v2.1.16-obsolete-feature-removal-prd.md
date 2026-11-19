# Meridian v2.1.16 Obsolete Feature Removal PRD

## Status

Proposed executable PRD. This document specifies a future cleanup release only.
Creating this PRD does not authorize deleting files, changing production
configuration, restarting Meridian, modifying runtime state, or committing the
implementation.

The implementation requires separate approval and must start from the committed
baseline:

```text
baseline commit: de69542d05ab6c1339a2681c10b9ad2101b9de92
baseline version: 2.1.15
target version:   2.1.16
release type:     patch cleanup
```

Versioning is not automatic. The implementation must explicitly update both
`package.json` and `package-lock.json` from `2.1.15` to `2.1.16`. `version.js`
must continue resolving the package version rather than introducing a second
hard-coded version authority.

## Intent

Remove abandoned, disconnected, misleading, or operationally dead features and
data from Meridian while preserving every active trading, accounting, risk,
screening, dashboard, and audit contract.

The cleanup must remove each retired feature end to end. Deleting only a data
file while leaving a producer, consumer, tool, setting, endpoint, prompt, or
documentation contract is not acceptable.

## Approved Deletion Decisions

The operator has explicitly approved all of the following decisions:

1. Remove `.sisyphus/` permanently. Its plans, drafts, notepads, metadata, and
   evidence do not require migration or archival preservation beyond the
   pre-implementation full backup.
2. Remove the broken manual `/evolve` command in the same cleanup. Do not replace
   it with another manual evolution command in v2.1.16.
3. Remove all Discord integration, including the standalone local listener,
   local queue contract, remote Agent Meridian Discord candidate source,
   settings, metadata, UI controls, prompts, and documentation.
4. Remove `scripts/filter-effectiveness-monitor.js` as obsolete. Do not replace
   it with a new monitor in this release.
5. Delete `trade_history/trade_history_170726.md` permanently. Do not relocate or
   preserve the report in the repository.
6. Delete `deployer-blacklist.json` and its four legacy pool entries permanently.
   Do not migrate those pool IDs to a token, developer, or pool denylist.
7. Remove the complete strategy-library feature and delete
   `strategy-library.json` permanently. The five stored playbooks have no
   remaining value and require no migration or archival document.

## Evidence Summary

### `.sisyphus/` and `/evolve`

`.sisyphus/` is an ignored development-agent workspace containing cancelled
work metadata, plans, notes, and implementation evidence from May 2026. No
trading or accounting subsystem reads it.

The only active-source path reference is the interactive `/evolve` branch in
`index.js`, which tries to execute:

```text
scripts/run-manual-evolve-shadow.js
```

That script does not exist. The command is therefore already broken. Automatic
threshold evolution in `lessons.js` is a separate active mechanism and does not
read `.sisyphus/`.

### Discord

The local `discord-listener/` package is not installed, configured, or running.
It writes `discord-signals.json`, but the current CLI and main screener do not
consume that local queue.

The current screener has a separate optional remote Discord candidate path via
Agent Meridian. Production configuration has `useDiscordSignals: false`. The
operator no longer wants either local or remote Discord integration.

### Filter monitor

`scripts/filter-effectiveness-monitor.js` has no runtime, package, service, or
test caller. It reads legacy log paths, requires unused decision data, and
contains stale policy thresholds and hard-coded historical estimates.

### Underscore trade history

`trade_history/trade_history_170726.md` is an unreferenced static Markdown
summary. It is not an accounting ledger, immutable trade record, dashboard
input, test fixture, or runtime report source.

It is distinct from the active paths:

```text
trade-history.js
trade-history/
```

### Legacy deployer blacklist

`deployer-blacklist.json` has an empty `addresses` array and four records under
`pools`. No active deployment guard reads the `pools` map. The main screener uses
the separate canonical `dev-blocklist.js` and `token-blacklist.js` systems.

The only source readers are the retired Discord listener and a dashboard legacy
display field. The operator has explicitly retired all four pool decisions.

### Strategy library

`strategy-library.json` is read during screening, but only three fields from its
active record are inserted as advisory LLM text. Stored token criteria, entry,
range, and exit rules are not mechanically applied.

Actual deployment strategy authority is independent:

```text
explicit deploy strategy, when authorized
otherwise config.strategy.strategy
executor safety checks
tools/dlmm.js SDK strategy mapping
```

The active library preference conflicts with production config, stored records
violate the current tool schema, and the tool descriptions overstate what is
executed. The feature must be removed rather than left as misleading context.

## Goals

1. Remove every approved obsolete file and feature without leaving dead source,
   configuration, UI, tests, or active documentation.
2. Preserve production behavior for active screening, deployment, management,
   close accounting, daily profit cap, PnL, GMGN, dashboard, and Telegram paths.
3. Reduce false operator confidence from settings, blocklists, commands, and
   strategy rules that are not enforced.
4. Ensure deleted ignored data cannot be silently recreated by remaining code.
5. Produce a reversible tracked cleanup commit and a verified backup path for
   ignored files.
6. Release the cleanup explicitly as Meridian `2.1.16`.

## Non-Goals

1. Changing trading thresholds, position sizing, take profit, trailing take
   profit, stop loss, OOR behavior, claims, swaps, schedules, or daily cap.
2. Redesigning threshold evolution or adding a replacement `/evolve` command.
3. Adding a new Discord source, webhook, bot, queue, or candidate adapter.
4. Building a replacement filter-effectiveness monitor.
5. Changing the active immutable trade-history system.
6. Creating a permanent pool-address denylist for the four retired legacy pools.
7. Migrating legacy pool IDs into token or developer blocklists.
8. Removing canonical token or developer blocklist features.
9. Removing `config.strategy.strategy` or the actual DLMM strategy concept.
10. Redesigning reusable strategy policy in this release.
11. Removing Agent Meridian API capabilities unrelated to Discord.
12. Rewriting historical logs, changelogs, completed PRDs, trade records, or
    action audit data merely because they mention a removed feature.
13. Cleaning unrelated dead code discovered during implementation.
14. Deleting the eight pre-existing untracked PRDs present at the baseline.

## Safety Invariants

The implementation must satisfy all of these invariants:

1. `trade-history.js`, `trade-history/records/`, `trade-history/index.json`, and
   `trade-history/trades.csv` remain intact.
2. `lessons.json` remains the realized-performance accounting authority and is
   not rewritten by this cleanup.
3. Daily realized-profit-cap authorization remains fail-closed and unchanged.
4. `config.strategy.strategy` remains the autonomous DLMM strategy authority.
5. Actual strategy metadata remains recorded in state, lessons, close records,
   and immutable trade-history projections.
6. Canonical `token-blacklist.js` and `dev-blocklist.js` remain available.
7. Agent Meridian smart-wallet, LP study, HiveMind, relay, chart, and other
   non-Discord API functionality remains available.
8. GMGN discovery and its v2.1.15 timestamp, pacing, serial Stage 3, retry, and
   rate-limit behavior remain unchanged.
9. Removing Discord must not broaden or narrow launchpad rules for ordinary
   Meteora or GMGN candidates.
10. Removing strategy-library advisory text must not alter deploy strategy
    resolution or executor enforcement.
11. Historical runtime logs and immutable records are not normalized or edited.
12. No credential, wallet key, API token, or private runtime data is added to
    Git, test fixtures, documentation, or command output.
13. No on-chain transaction is submitted as part of implementation or
    verification.
14. Runtime restart requires separate rollout approval after offline tests pass.

## Scope

### A. Remove `.sisyphus/` and broken manual evolution

Delete the ignored directory:

```text
.sisyphus/
```

Remove from `index.js`:

1. the `/evolve` interactive branch;
2. its help-text entry;
3. the `spawnSync` import if it has no remaining caller;
4. any command-specific output or error text.

Remove `/evolve` from active command documentation, including `docs/README.md`.

Do not remove from `lessons.js`:

```text
MIN_EVOLVE_POSITIONS
evolveThresholds()
```

Automatic evolution is active and independent of `.sisyphus/`.

If `.git/info/exclude` contains only a stale `.sisyphus/` rule, removing that
local rule is permitted during implementation cleanup but must not be included
as a tracked repository change.

### B. Remove all Discord integration

Delete the complete tracked package:

```text
discord-listener/index.js
discord-listener/pre-checks.js
discord-listener/package.json
discord-listener/package-lock.json
```

Remove from `tools/screening.js`:

1. `fetchDiscordSignalCandidates()`;
2. the `/signals/discord/candidates` request;
3. merge/only candidate integration;
4. Discord-specific filtering logs;
5. all `discord_signal*` output fields;
6. any Discord-only branch around launchpad checks.

General `allowedLaunchpads` and `blockedLaunchpads` controls must remain. The
cleanup must preserve their existing non-Discord behavior and must not use this
release to reinterpret launchpad policy.

Remove the two configuration keys everywhere:

```text
useDiscordSignals
discordSignalMode
```

Required surfaces include:

```text
config.js defaults and hot reload
tools/executor.js config mapping and type lists
tools/definitions.js update_config contract
setup.js questions
user-config.example.json
user-config.json installed values
index.js Telegram settings display, routing, and toggle
```

Remove stale local queue contracts:

```text
discord-signals.json ignore rule
node cli.js discord-signals instructions
Discord priority-candidate workflow
Discord-specific confidence guidance
```

Remove active documentation for:

```text
discord-listener/
DISCORD_USER_TOKEN
DISCORD_GUILD_ID
DISCORD_CHANNEL_IDS
DISCORD_MIN_FEES_SOL
useDiscordSignals
discordSignalMode
remote Discord candidate integration
```

Do not remove `config.api.url`, Agent Meridian API authentication, or any shared
API helper solely because the retired Discord route used them.

### C. Remove obsolete filter monitor

Delete:

```text
scripts/filter-effectiveness-monitor.js
```

Remove it from active support-file inventories and current operational guidance.
Do not rewrite historical documents under `docs/changes/` or historical plans
solely to erase factual mentions. Those documents may retain references as
historical records, provided no active index presents the command as supported.

### D. Delete underscore trade-history report

Delete permanently:

```text
trade_history/trade_history_170726.md
```

The empty `trade_history/` directory then disappears from Git. No relocation,
migration, or replacement report is required.

Do not change:

```text
trade-history.js
trade-history/
scripts/backfill-trade-history.js
package.json trade-history commands
dashboard trade-history readers
test/test-trade-history.js
```

### E. Delete legacy deployer blacklist

Delete permanently:

```text
deployer-blacklist.json
```

The four pool records are intentionally retired. Do not resolve, migrate, or
copy their identifiers into another datastore.

Remove the dashboard `blacklists.legacy` response field and its test fixture.
The Discord consumer disappears under scope B.

Preserve canonical current systems:

```text
dev-blocklist.js
dev-blocklist.json ignore rule
token-blacklist.js
token-blacklist.json ignore rule
dashboard token/developer blacklist display
```

Adding executor-boundary blocklist enforcement may be valuable, but it is a
separate safety project and is out of scope for this deletion-only release.

### F. Remove strategy library completely

Delete tracked feature code and ignored data:

```text
strategy-library.js
strategy-library.json
strategy-library.json.tmp, if present
```

Remove from `index.js`:

1. `getActiveStrategy` import;
2. active library lookup;
3. strategy-library advisory prompt block.

Remove all strategy-library CRUD tools:

```text
add_strategy
list_strategies
get_strategy
set_active_strategy
remove_strategy
```

Required surfaces include tool definitions, executor imports/mappings, GENERAL
tool exposure, and strategy-library intent routing. Generic conversation about
the actual configured DLMM strategy must remain possible without the library
tools.

Remove dashboard strategy-library exposure:

```text
strategies file resource
GET /api/strategies
strategy-library.json test fixture
generated server references after rebuild
```

Rename dashboard wording from `Lessons & strategies` to `Lessons` wherever the
page only consumes lessons.

Remove the `strategy-library.json` ignore rule after no remaining code can
recreate it.

Remove active architecture, persistence, tool, and module documentation for the
library. Review `.claude` strategy playbooks and remove only content that claims
to represent or apply the deleted strategy library. Preserve instructions about
the actual `config.strategy.strategy` only when consistent with current
single-side-SOL and executor guardrails.

Do not remove or rename generic actual-deployment fields named `strategy` in:

```text
config.js
user-config.json
tools/dlmm.js
state.js
lessons.js
trade-history.js
position and close records
```

### G. Version and release documentation

Update:

```text
package.json        2.1.15 -> 2.1.16
package-lock.json   2.1.15 -> 2.1.16
docs/CHANGELOG.md   add v2.1.16 entry
active overview and technical docs where version-specific behavior is stated
```

The changelog entry must describe removals accurately and must not imply trading
policy changes. `version.js` must require no hard-coded edit if it already reads
the package version.

## Protected Files and Systems

The following are explicitly protected from deletion or semantic modification:

```text
.env
gmgn-config.json
user-config.json keys unrelated to Discord
state.json
lessons.json
live-positions.json
pool-memory.json
trade-history/
trade-history.js
positive-exit-authority.js
daily-realized-profit-cap.js
tools/gmgn.js
tools/dlmm.js actual strategy execution
token-blacklist.js
dev-blocklist.js
signal-tracker.js
signal-weights.js
```

Runtime data may change naturally while Meridian is running. The implementation
must not overwrite those concurrent changes while removing unrelated ignored
files or installed Discord keys.

## Implementation Sequence

### Phase 0: Establish rollback boundary

1. Confirm tracked worktree has no modifications relative to `de69542`, apart
   from this approved PRD and the eight pre-existing untracked PRDs.
2. Record `git status`, `git diff`, and current commit.
3. Create a fresh full archive containing everything except `node_modules`.
4. Verify archive gzip integrity, listability, size, and SHA-256 checksum.
5. Confirm the archive contains ignored deletion targets and current runtime
   data without printing secret contents.

The existing full archive may be retained as an additional fallback, but a fresh
archive is required because runtime state may have changed since it was created.

### Phase 1: Add failing structural regression coverage

Before deleting implementations, add focused source-level or functional tests
that define the post-cleanup contract:

1. no Discord candidate endpoint or config keys;
2. no Discord metadata in condensed candidates;
3. no strategy-library tools or endpoint;
4. no broken `/evolve` command or missing-script reference;
5. no legacy dashboard blacklist field;
6. package version resolves to `2.1.16`;
7. protected active modules and commands remain present.

Tests must use temporary fixtures and must not read or mutate production
credential or runtime files.

### Phase 2: Remove source and tracked data

Delete tracked files and remove all source consumers, producers, config surfaces,
tool contracts, UI controls, tests, and active documentation described above.

Do not use broad path globs that could confuse `trade_history` with
`trade-history`.

### Phase 3: Remove ignored local data and installed keys

After source can no longer recreate the retired files:

1. delete `.sisyphus/`;
2. delete `strategy-library.json` and stale temp file if present;
3. remove only `useDiscordSignals` and `discordSignalMode` from installed
   `user-config.json` using the project's safe JSON editing practice;
4. preserve every unrelated installed config value exactly.

Because ignored files are not recoverable through Git, this phase must occur
only after the fresh archive passes validation.

### Phase 4: Rebuild generated dashboard output

If dashboard `dist/` is an expected generated runtime artifact, rebuild it from
the edited TypeScript source. Do not hand-maintain generated files unless the
repository's established build workflow requires that approach.

Verify that the running dashboard is not restarted during offline
implementation unless rollout is separately authorized.

### Phase 5: Version, documentation, and validation

1. update package versions to `2.1.16`;
2. update active documentation and changelog;
3. run structural absence scans;
4. run syntax checks and focused tests;
5. run full `npm test`;
6. validate Markdown fences, local links, diff whitespace, and secret absence;
7. inspect the final tracked and ignored file state.

### Phase 6: Commit and rollout

Implementation commit and runtime rollout are separate actions.

The implementation commit must stage only intended tracked changes. It must not
stage the eight pre-existing untracked PRDs unless separately requested.

Runtime restart, smoke observation, and push require separate operator approval.

## Verification Matrix

| Area | Required verification |
|---|---|
| Baseline | `HEAD` descends from `de69542` and intended diff is isolated |
| Archive | full archive excluding only `node_modules`, valid gzip/tar and SHA-256 |
| `.sisyphus` | directory absent and no active-source `.sisyphus` reference |
| Manual evolve | no `/evolve`, `spawnSync`, missing shadow script, or active docs contract |
| Auto evolve | `MIN_EVOLVE_POSITIONS` and `evolveThresholds()` tests still pass |
| Discord files | listener package and local queue contract absent |
| Discord source | no remote endpoint, config keys, metadata, toggle, or prompt guidance |
| Agent Meridian | non-Discord API clients and features still compile and test |
| Filter monitor | script absent and not listed as an active support command |
| Underscore report | `trade_history/` absent |
| Active trade history | immutable records, index, CSV, commands, tests, and dashboard reader intact |
| Legacy blacklist | file and `blacklists.legacy` absent |
| Canonical blocklists | token and developer modules and dashboard fields intact |
| Strategy library | JSON, module, tools, prompt context, endpoint, fixture, and ignore rule absent |
| Actual strategy | config, DLMM mapping, state, lessons, and trade record fields intact |
| Installed config | only the two Discord keys removed; all other values preserved |
| Version | package, lockfile, runtime resolver, and changelog agree on `2.1.16` |
| Tests | focused cleanup tests and full `npm test` pass |
| Secrets | no credential-bearing ignored data enters tracked diff or logs |

## Required Absence Scans

The implementation must verify no active-source or active-documentation matches
remain for:

```text
discord-listener
discord-signals
/signals/discord/candidates
useDiscordSignals
discordSignalMode
discord_signal
DISCORD_USER_TOKEN
DISCORD_GUILD_ID
DISCORD_CHANNEL_IDS
DISCORD_MIN_FEES_SOL
strategy-library
add_strategy
list_strategies
get_strategy
set_active_strategy
remove_strategy
scripts/run-manual-evolve-shadow.js
.sisyphus/evidence/auto-evolve
deployer-blacklist.json
filter-effectiveness-monitor.js
trade_history/trade_history_170726.md
```

Expected historical matches in immutable logs, changelogs, completed PRDs, or
Git history do not fail the release. The scanner must classify paths rather than
rewriting historical evidence.

## Test Requirements

### Focused regression tests

Add the smallest maintainable regression coverage necessary to prove:

1. the screening module no longer contains or calls a Discord candidate source;
2. candidate output no longer includes Discord metadata;
3. removed config keys are not accepted or advertised by `update_config`;
4. setup and Telegram settings do not expose Discord controls;
5. no strategy-library tools are exposed to any role;
6. screening still uses `config.strategy.strategy` exactly;
7. actual deployment strategy resolution remains unchanged;
8. dashboard wallets expose canonical token/developer lists without `legacy`;
9. dashboard no longer exposes `/api/strategies` and labels the page `Lessons`;
10. auto-evolve remains active while manual `/evolve` is absent;
11. active trade-history tests continue to pass;
12. runtime version resolves to `2.1.16`.

### Full verification

At minimum run:

```text
git diff --check
npm test
```

Run dashboard server/client tests and builds when they are not already included
in root `npm test`. Validate Markdown fence balance and repository-local links
for every edited active documentation file.

## Rollback Plan

### Before implementation commit

Tracked edits can be discarded selectively against the baseline, but destructive
Git commands are not required. Ignored deletions must be restored only from the
fresh full archive.

### After implementation commit

Rollback tracked changes by reverting the single cleanup commit:

```text
git revert <v2.1.16-cleanup-commit>
```

Do not rewrite history or use `git reset --hard` as the normal rollback method.

After reverting tracked source, restore ignored files only if the retired
feature is intentionally reactivated:

```text
.sisyphus/
strategy-library.json
user-config.json Discord keys
```

Restore those paths from the verified pre-cleanup archive without overwriting
newer unrelated runtime state. A full-directory extraction over a live Meridian
installation is prohibited.

If rollback requires restarting Meridian or the dashboard, perform that as a
separately approved production action after source and installed config are
consistent.

## Acceptance Criteria

The release is complete only when all of the following are true:

1. Every approved deletion target is absent.
2. No remaining code can recreate `.sisyphus`, the local Discord queue, or
   `strategy-library.json`.
3. No Discord request, setting, metadata field, prompt, or UI control remains in
   active product surfaces.
4. Manual `/evolve` is absent and automatic evolution remains tested and active.
5. `trade_history/` is absent while `trade-history/` and its active subsystem are
   intact.
6. `deployer-blacklist.json` and dashboard legacy exposure are absent while
   canonical token/developer blocklists remain intact.
7. Strategy-library data, module, CRUD tools, prompt context, dashboard endpoint,
   and active docs are absent.
8. Actual DLMM strategy authority and historical actual-strategy fields are
   unchanged.
9. `scripts/filter-effectiveness-monitor.js` is absent and no active docs claim
   it is supported.
10. Package and lockfile report `2.1.16`; runtime version resolution agrees.
11. Focused regression tests, dashboard verification, and full `npm test` pass.
12. Diff validation and secret scan pass.
13. The implementation diff contains no unrelated cleanup.
14. The eight pre-existing untracked PRDs remain excluded from any cleanup
    commit unless separately approved.

## Deliverables

1. One focused tracked implementation diff for Meridian `2.1.16`.
2. Focused regression coverage for removed surfaces and protected active paths.
3. Updated active documentation and changelog.
4. Fresh pre-cleanup full archive path and SHA-256 recorded in the rollout
   evidence, not embedded with secret contents in Git.
5. Test and validation evidence.
6. A single reversible cleanup commit when commit approval is provided.

## Approval Boundary

This PRD authorizes planning only. It does not yet authorize:

```text
deleting any tracked or ignored file
editing installed user-config.json
updating package versions
running dashboard builds that alter generated files
restarting Meridian or dashboard processes
creating the cleanup commit
pushing to a remote
```

Implementation begins only after explicit operator approval of this PRD.
