# Environment-only credentials

Configure credentials in `.env`, using `.env.example` for variable names.
JSON settings no longer supply wallet keys, RPC URLs, LLM keys, GMGN keys,
HiveMind keys or Public API keys. Setup does not prompt for or persist these
fields. Runtime config updates cannot update these credentials.

For existing installations, run `node scripts/migrate-config-credentials.js`
from the repository root while the bot is stopped. It rejects conflicting
values, writes `.env` with mode 0600 before removing JSON fields, and cleans
current config, examples and config backups. It never prints credential values.
This migration does not rewrite Git history. Restart is required to load changed
environment variables. Keep `RPC_URL_FALLBACK=` empty when no fallback is wanted.
