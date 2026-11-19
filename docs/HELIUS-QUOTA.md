# Dashboard Helius quota

Set `HELIUS_PROJECT_ID` in the root `.env`. Optionally set `HELIUS_API_KEY`;
otherwise the server uses the key from a Helius `RPC_URL`. The key must belong
to the specified project and that project must have Admin API access enabled.
No secrets or project identifiers are returned to the browser.

Official API: https://www.helius.dev/docs/api-reference/admin/get-project-usage
`GET https://admin-api.helius.xyz/v0/admin/projects/{id}/usage`, `X-Api-Key` header.

The Overview panel uses `/api/helius-usage` and refreshes every 5 minutes. Server cache TTL is 5 minutes,
including failures; concurrent requests share a single fetch (8-second timeout).
Configuration is reread after cache expiry, so .env edits need no restart.
Missing configuration, HTTP errors and malformed responses show Unavailable.
Plan usage excludes prepaid consumption; total used includes it. Reset is the
credit-cycle end in UTC, not the invoicing cycle. No quota is estimated from local RPC counts.
