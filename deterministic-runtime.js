import { selectDeterministicCandidate } from "./deterministic-selector.js";
import { config } from "./config.js";
import { executeTool } from "./tools/executor.js";
import { feePriority } from "./pool-entry-policy.js";
import { log } from "./logger.js";

export async function executeDeterministicCycle(options, execute = executeTool) {
  const selected = selectDeterministicCandidate({ candidates: options.candidates,
    settings: { screening: config.screening, strategy: config.strategy, gmgn: { athFilterPct: config.gmgn?.athFilterPct } }, opportunity: options.opportunity });
  if (config.screening.feeActiveTvlPriorityEnabled) {
    log("screening", JSON.stringify({ event: "POOL_ENTRY_SELECTION", policy: selected.policy, selected: selected.selected_pool,
      ranked: selected.ranked.map(({pool, fee}) => ({pool, fee_active_tvl_ratio: fee, preferred: !!feePriority(fee, config.screening)})),
      rejected: selected.rejected }));
  }
  if (!selected.selected_pool) return { content: `⛔ NO DEPLOY\nDeterministic selection: ${selected.status}` };
  // Conservative first release: one attempt. Never retry an unknown submission.
  const candidate = options.candidates.find(p => p.pool === selected.selected_pool);
  const poolName = typeof candidate?.name === "string" && candidate.name.trim()
    ? candidate.name.replace(/[\r\n\t]/g, " ").slice(0, 120) : selected.selected_pool;
  const args = { pool_address: selected.selected_pool, pool_name: poolName, strategy: config.strategy.strategy, amount_x: 0 };
  const name = "deploy_position";
  const context = await options.toolExecutionContext({ name, args });
  await options.onToolStart?.({ name, args });
  let result;
  try { result = await execute(name, args, context); }
  catch (error) {
    await options.onToolFinish?.({ name, args, result: { error: "Execution failed; reconcile before retry" }, success: false });
    throw error;
  }
  const success = result?.success === true && !result.error && !result.blocked;
  await options.onToolFinish?.({ name, args, result, success });
  return { content: success
    ? `🚀 DEPLOYED\n${poolName}\n${selected.selected_pool}\nDeterministic policy ${selected.policy}\nConfirmed executor result. Canonical sizing and configured range applied.`
    : `⛔ NO DEPLOY\n${poolName}\n${selected.selected_pool}\n${result?.reason || result?.error || "No confirmed deployment; check reconciliation status."}` };
}

// Compatibility boundary: no inference client is imported or constructed.
export async function agentLoop(_goal, _steps, _history, role = "GENERAL", _model, _tokens, options = {}) {
  if (options.candidates && options.toolExecutionContext) return executeDeterministicCycle(options);
  if (role === "HEALTH") {
    const { getMyPositions } = await import("./tools/dlmm.js");
    const scan = await getMyPositions({ force: true, silent: true });
    const content = scan.complete === true && Array.isArray(scan.positions)
      ? `Deterministic health: ${scan.positions.length} open positions. Position scan complete.`
      : "Deterministic health: position scan unavailable or incomplete.";
    log("health", content);
    return { content };
  }
  if (role === "MANAGER") return { content: "Legacy text position instructions are unsupported in deterministic mode. Standard SL and configured exit guards remain active. Replace text instructions with supported configuration." };
  return { content: "Deterministic mode: natural-language tool execution is disabled. Use /status, /candidates and structured Telegram commands. Automatic screening uses deterministic ranking." };
}
