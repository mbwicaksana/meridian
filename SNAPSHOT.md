# Private source snapshot

Fresh repository snapshot from Meridian commit ad1e0fe, including subsequent
environment-only and unused-config cleanup already contained in that commit.
Live user configuration includes maxDeployAmount 20, minFeePerTvl24h 20 and
solMode true. Legacy Git history, local agent skills, runtime state, backups,
logs, dependencies and private environment files are excluded.

Embedded Jupiter and public study API key fallbacks were removed from this
snapshot. Configure JUPITER_API_KEY and PUBLIC_API_KEY through your private
environment when needed. The production working directory is not rewritten.
