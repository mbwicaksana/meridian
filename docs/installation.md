# Installation configuration

Start with [the documentation index](README.md) and [configuration](configuration.md).
Use Node.js >=22.13.0 (package.json is authoritative), then `npm install`.
Copy `.env.example` to `.env` and fill the required environment credentials.
The deterministic main runtime does not require an LLM/OpenRouter key.
Run `npm run setup` only if you want to edit the shipped root configurations.
Start the managed runtime with `npm start`; inspect ownership using the PM2
control script documented in [PM2 recovery](pm2-recovery.md).

Use `user-config.json` and `gmgn-config.json` in the repository root directly.
These tracked files ship with the installation and supply setup starting values.
There are no separate `defaults/` JSON templates. `npm run setup` merges changes
into the root files; both files must exist. Preset choices remain available.
For another server, review and tune its root configurations independently.
Credentials remain in `.env` (see `.env.example`).
