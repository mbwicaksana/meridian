# Meridian documentation

[Project overview](../README.md) · [Bahasa Indonesia](../README.id.md) · [Panduan instalasi](installation.id.md)

## Start here — installation and tuning

1. [Installation](installation.md): dependencies, local files, credentials, PM2 and dashboard startup.
2. [Configuration](configuration.md): which file owns each setting and how to tune.
3. [Environment credentials](ENV-CREDENTIALS.md): credentials and restart requirements.
4. [Deterministic runtime](DETERMINISTIC-LIVE.md): current orchestration contract.
5. [PM2 operations and recovery](pm2-recovery.md).
6. [Automatic range offsets](auto-bins-offset.md): per-bin-step widening experiment.

## Configuration sources

Read package.json for version/Node requirements. Read this installation's root
user-config.json and gmgn-config.json for selected settings; config.js and the
implementing code determine effective behavior. Documentation does not override
them. On a new installation, `npm run init:local` copies the shared
[user](../user-config.example.json) and [GMGN](../gmgn-config.example.json)
templates. Each server owns its local files.
Current main-path orchestration is deterministic; legacy LLM instructions are not
supported trading interfaces. Do not restore daily profit caps or old fixed
blackout/sizing values from historical documents.

## Focused implementation references

- Capacity: CONFIG-DRIVEN-CAPACITY.md; trailing: CONFIGURABLE-TRAILING.md.
- Entry: ENTRY-ELIGIBILITY-1.2.1.md, DEPLOY-PREFLIGHT-REJECTION.md.
- Dashboard: WALLET-CALENDAR.md, WALLET-CAPITAL-FLOWS.md, PNL-CARD-EXPORT.md.
- Credential migration: ENV-CREDENTIALS.md; development: local-git-workflow.md.

These explain mechanisms; numeric live settings still come from root configs.

## Historical material — never use as installation defaults

- `archive/`: superseded broad manuals; retained for historical code context.
- `audits/`: dated evidence and counterfactual limitations, not proven returns.
- `changes/`, `RELEASE-*.md`, `CHANGELOG.md`, `CONFIG-HISTORY.md`: historical changes.
- Dated BLACKOUT, ENTRY-FILTER, RISK-ADJUSTMENTS, STAGNATION and CLOSE-RECOVERY
  notes are point-in-time changes. Shadow/replay documents describe experiments,
  not permission to enable them. DETERMINISTIC-SHADOW is the earlier rollout.

Naming for new docs: lowercase-kebab-case.md for maintained guides;
audits/YYYY-MM-DD-topic.md for audits; archive/legacy-topic.md for superseded
manuals. Existing focused implementation-note paths are retained for callers.

See [documentation audit](audits/2026-11-15-documentation.md) for consolidation scope.
