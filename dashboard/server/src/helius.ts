import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

export function heliusCredentials(root: string) {
  let env: Record<string, string | undefined> = {};
  try { env = parseEnv(fs.readFileSync(path.join(root, ".env"), "utf8")); } catch { /* Unconfigured */ }
  const value = (key: string) => env[key] ?? process.env[key] ?? "";
  let apiKey = value("HELIUS_API_KEY").trim();
  if (!apiKey) {
    try {
      const rpc = new URL(value("RPC_URL"));
      if (rpc.hostname.endsWith(".helius-rpc.com") || rpc.hostname.endsWith(".helius.xyz")) apiKey = rpc.searchParams.get("api-key") ?? "";
    } catch { /* No Helius RPC configured */ }
  }
  return { projectId: value("HELIUS_PROJECT_ID").trim(), apiKey };
}

export function createHeliusUsage(credentials: () => { projectId: string; apiKey: string }, request: typeof fetch = fetch, now = Date.now) {
  let cached: Record<string, unknown> | undefined;
  let expires = 0;
  let pending: Promise<Record<string, unknown>> | undefined;
  const unavailable = (reason: string) => ({ status: "unavailable", reason, checkedAt: new Date(now()).toISOString() });
  async function load(): Promise<Record<string, unknown>> {
    const { projectId, apiKey } = credentials();
    if (!projectId || !apiKey) return { ...unavailable("Configure HELIUS_PROJECT_ID and a matching Helius API key in .env"), status: "not_configured" };
    try {
      const response = await request(`https://admin-api.helius.xyz/v0/admin/projects/${encodeURIComponent(projectId)}/usage`, {
        headers: { "X-Api-Key": apiKey }, signal: AbortSignal.timeout(8_000), redirect: "error",
      });
      if (!response.ok) return unavailable(({ 400: "Project ID does not match API key", 401: "Invalid API key", 403: "Admin API is not enabled for this project", 429: "Helius rate limit reached" } as Record<number, string>)[response.status] ?? "Helius usage service unavailable");
      const data = await response.json();
      const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
      const limit = data?.subscriptionDetails?.creditsLimit;
      if (![data?.creditsUsed, data?.creditsRemaining, limit, data?.prepaidCreditsUsed, data?.prepaidCreditsRemaining].every(finite)) return unavailable("Invalid usage response from Helius");
      return {
        status: "ok", checkedAt: new Date(now()).toISOString(),
        creditsUsed: data.creditsUsed, creditsRemaining: data.creditsRemaining, creditsLimit: limit,
        prepaidCreditsRemaining: data.prepaidCreditsRemaining,
        rpcCreditsUsed: finite(data.credits?.rpc) ? data.credits.rpc : null,
        cycleEnd: /^\d{4}-\d{2}-\d{2}$/.test(data.creditCycle?.end) ? data.creditCycle.end : null,
        usagePct: limit > 0 ? Math.max(0, data.creditsUsed - data.prepaidCreditsUsed) / limit * 100 : null,
        plan: typeof data.subscriptionDetails.plan === "string" ? data.subscriptionDetails.plan : null,
        resetAt: /^\d{4}-\d{2}-\d{2}$/.test(data.creditCycle?.end) ? data.creditCycle.end : null,
      };
    } catch { return unavailable("Helius usage request failed or timed out"); }
  }
  return async () => {
    if (cached && now() < expires) return cached;
    if (!pending) pending = load().then(result => { cached = result; expires = now() + 300_000; return result; }).finally(() => { pending = undefined; });
    return pending;
  };
}
