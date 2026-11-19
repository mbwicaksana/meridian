import OpenAI from "openai";
import { jsonrepair } from "jsonrepair";
import { buildSystemPrompt } from "./prompt.js";
import { executeTool } from "./tools/executor.js";
import { tools } from "./tools/definitions.js";
import { getFallbackModel, getToolChoice } from "./agent-provider-policy.js";
import { filterBlackoutEntryTools } from "./screening-blackout.js";
import { applyDeploySessionResult } from "./deploy-failure-classification.js";

const MANAGER_TOOLS  = new Set(["close_position", "claim_fees", "swap_token", "get_position_pnl", "get_my_positions", "get_wallet_balance", "set_position_note"]);
const SCREENER_TOOLS = new Set(["deploy_position", "get_active_bin", "get_top_candidates", "check_smart_wallets_on_pool", "get_token_holders", "get_token_narrative", "get_token_info", "search_pools", "get_pool_memory", "get_wallet_balance", "get_my_positions"]);
const HEALTH_TOOLS = new Set(["get_position_pnl", "get_my_positions", "get_wallet_balance", "get_performance_history"]);
const BLACKOUT_ENTRY_TOOLS = new Set([
  "deploy_position",
  "discover_pools",
  "get_top_candidates",
  "search_pools",
  "get_pool_detail",
  "get_active_bin",
  "check_smart_wallets_on_pool",
  "get_token_holders",
  "get_token_narrative",
  "get_token_info",
]);
const GENERAL_INTENT_ONLY_TOOLS = new Set([
  "self_update",
  "update_config",
  "add_to_blacklist",
  "remove_from_blacklist",
  "block_deployer",
  "unblock_deployer",
  "add_pool_note",
  "set_position_note",
  "add_smart_wallet",
  "remove_smart_wallet",
  "add_lesson",
  "pin_lesson",
  "unpin_lesson",
  "clear_lessons",
]);

// Intent → tool subsets for GENERAL role
const INTENT_TOOLS = {
  decisions:   new Set(["get_recent_decisions"]),
  deploy:      new Set(["deploy_position", "get_top_candidates", "get_active_bin", "get_pool_memory", "check_smart_wallets_on_pool", "get_token_holders", "get_token_narrative", "get_token_info", "search_pools", "get_wallet_balance", "get_my_positions", "add_pool_note"]),
  close:       new Set(["close_position", "get_my_positions", "get_position_pnl", "get_wallet_balance", "swap_token"]),
  claim:       new Set(["claim_fees", "get_my_positions", "get_position_pnl", "get_wallet_balance"]),
  swap:        new Set(["swap_token", "get_wallet_balance"]),
  config:      new Set(["update_config"]),
  blocklist:   new Set(["add_to_blacklist", "remove_from_blacklist", "list_blacklist", "block_deployer", "unblock_deployer", "list_blocked_deployers"]),
  selfupdate:  new Set(["self_update"]),
  balance:     new Set(["get_wallet_balance", "get_my_positions", "get_wallet_positions"]),
  positions:   new Set(["get_my_positions", "get_position_pnl", "get_wallet_balance", "set_position_note", "get_wallet_positions"]),
  screen:      new Set(["get_top_candidates", "get_token_holders", "get_token_narrative", "get_token_info", "search_pools", "check_smart_wallets_on_pool", "get_pool_detail", "get_my_positions", "discover_pools"]),
  memory:      new Set(["get_pool_memory", "add_pool_note", "list_blacklist", "add_to_blacklist", "remove_from_blacklist"]),
  smartwallet: new Set(["add_smart_wallet", "remove_smart_wallet", "list_smart_wallets", "check_smart_wallets_on_pool"]),
  study:       new Set(["study_top_lpers", "get_top_lpers", "get_pool_detail", "search_pools", "get_token_info", "discover_pools", "add_smart_wallet", "list_smart_wallets"]),
  performance: new Set(["get_performance_history", "get_my_positions", "get_position_pnl"]),
  lessons:     new Set(["add_lesson", "pin_lesson", "unpin_lesson", "list_lessons", "clear_lessons"]),
};

const INTENT_PATTERNS = [
  { intent: "decisions",   re: /\b(why did you|why'd you|why was (?:this|that|it)|what made you|what was the reason|why no deploy|why didn't you deploy|why did you close|why did you deploy|why did you skip)\b/i },
  { intent: "deploy",      re: /\b(deploy|open|add liquidity|lp into|invest in)\b/i },
  { intent: "close",       re: /\b(close|exit|withdraw|remove liquidity|shut down)\b/i },
  { intent: "claim",       re: /\b(claim|harvest|collect)\b.*\bfee/i },
  { intent: "swap",        re: /\b(swap|convert|sell|exchange)\b/i },
  { intent: "selfupdate",  re: /\b(self.?update|git pull|pull latest|update (the )?bot|update (the )?agent|update yourself)\b/i },
  { intent: "blocklist",   re: /\b(blacklist|block|unblock|blocklist|blocked deployer|rugger|block dev|block deployer)\b/i },
  { intent: "config",      re: /\b(config|setting|threshold|update|set |change)\b/i },
  { intent: "balance",     re: /\b(balance|wallet|sol|how much)\b/i },
  { intent: "positions",   re: /\b(position|portfolio|open|pnl|yield|range)\b/i },
  { intent: "screen",      re: /\b(screen|candidate|find pool|search|research|token)\b/i },
  { intent: "memory",      re: /\b(memory|pool history|note|remember)\b/i },
  { intent: "smartwallet", re: /\b(smart wallet|kol|whale|watch.?list|add wallet|remove wallet|list wallet|tracked wallet|check pool|who.?s in|wallets in|add to (smart|watch|kol))\b/i },
  { intent: "study",       re: /\b(study top|top lpers?|best lpers?|who.?s lping|lp behavior|lpers?)\b/i },
  { intent: "performance", re: /\b(performance|history|how.?s the bot|how.?s it doing|stats|report)\b/i },
  { intent: "lessons",     re: /\b(lesson|learned|teach|pin|unpin|clear lesson|what did you learn)\b/i },
];

function getToolsForRole(agentType, goal = "") {
  let selected;
  if (agentType === "MANAGER") selected = tools.filter(t => MANAGER_TOOLS.has(t.function.name));
  else if (agentType === "SCREENER") selected = tools.filter(t => SCREENER_TOOLS.has(t.function.name));
  else if (agentType === "HEALTH") selected = tools.filter(t => HEALTH_TOOLS.has(t.function.name));

  if (!selected) {
    // GENERAL: match intent from goal, combine matched tool sets
    const matched = new Set();
    for (const { intent, re } of INTENT_PATTERNS) {
      if (re.test(goal)) {
        for (const t of INTENT_TOOLS[intent]) matched.add(t);
      }
    }
    selected = matched.size === 0
      ? tools.filter(t => !GENERAL_INTENT_ONLY_TOOLS.has(t.function.name))
      : tools.filter(t => matched.has(t.function.name));
  }

  return filterBlackoutEntryTools(selected, BLACKOUT_ENTRY_TOOLS);
}
import { getWalletBalances } from "./tools/wallet.js";
import { getMyPositions } from "./tools/dlmm.js";
import { log } from "./logger.js";
import { config, reloadManagementConfig } from "./config.js";
import { getStateSummary } from "./state.js";
import { getLessonsForPrompt, getPerformanceSummary } from "./lessons.js";
import { getDecisionSummary } from "./decision-log.js";

// Supports OpenRouter (default) or any OpenAI-compatible local server (e.g. LM Studio)
// To use LM Studio: set LLM_BASE_URL=http://localhost:1234/v1 and LLM_API_KEY=lm-studio in .env
const client = new OpenAI({
  baseURL: process.env.LLM_BASE_URL || "https://openrouter.ai/api/v1",
  apiKey: process.env.LLM_API_KEY || process.env.OPENROUTER_API_KEY,
  timeout: 5 * 60 * 1000,
});

// Fallback client — used when primary model fails (429, 500, 502, 503, timeout).
// Priority: LLM_FALLBACK_BASE_URL (dedicated fallback provider) → OpenRouter → same client.
const fallbackClient = process.env.LLM_FALLBACK_BASE_URL
  ? new OpenAI({
      baseURL: process.env.LLM_FALLBACK_BASE_URL,
      apiKey: process.env.LLM_FALLBACK_API_KEY || process.env.LLM_API_KEY,
      defaultHeaders: { "Accept-Encoding": "identity" },
      timeout: 5 * 60 * 1000,
    })
  : (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== process.env.LLM_API_KEY)
  ? new OpenAI({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: process.env.OPENROUTER_API_KEY,
      timeout: 5 * 60 * 1000,
    })
  : client; // same client if no separate fallback configured

const DEFAULT_MODEL = process.env.LLM_MODEL || "MiMo-V2.5";

const MUTATING_TOOL_INTENTS = /\b(deploy|open position|add liquidity|lp into|invest in|close|exit|withdraw|remove liquidity|claim|harvest|collect|swap|convert|sell|exchange|block|unblock|blacklist|add smart wallet|remove smart wallet|add wallet|remove wallet|pin|unpin|clear lesson|add lesson|set |change |update |self.?update|pull latest|git pull|update yourself)\b/i;
const LIVE_DATA_TOOL_INTENTS = /\b(balance|wallet|position|portfolio|pnl|yield|range|show positions|open positions|screen|candidate|find pool|search|research|analyze|check pool|token holders|narrative|study top|top lpers?|lp behavior|who.?s lping|performance|history|stats|report|list smart wallets|list blacklist|list blocked deployers|list lessons)\b/i;
const CONFIG_READ_ONLY_INTENTS = /\b(check|show|what(?:'s| is)?|review|inspect|see)\b.*\b(config|settings?|thresholds?)\b/i;
const DECISION_EXPLANATION_INTENTS = /\b(why did you|why'd you|why was (?:this|that|it)|what made you|what was the reason|why no deploy|why didn't you deploy|why did you close|why did you deploy|why did you skip)\b/i;

function shouldRequireRealToolUse(goal, agentType, interactive = false) {
  if (agentType === "MANAGER") return false;
  if (DECISION_EXPLANATION_INTENTS.test(goal)) return false;
  if (CONFIG_READ_ONLY_INTENTS.test(goal)) return false;
  if (MUTATING_TOOL_INTENTS.test(goal)) return true;
  return interactive && LIVE_DATA_TOOL_INTENTS.test(goal);
}

function buildMessages(systemPrompt, sessionHistory, goal, providerMode = "system") {
  if (providerMode === "user_embedded") {
    return [
      ...sessionHistory,
      {
        role: "user",
        content: `[SYSTEM INSTRUCTIONS]\n${systemPrompt}\n\n[USER REQUEST]\n${goal}`,
      },
    ];
  }

  return [
    { role: "system", content: systemPrompt },
    ...sessionHistory,
    { role: "user", content: goal },
  ];
}

function isSystemRoleError(error) {
  const message = String(error?.message || error?.error?.message || error || "");
  return /invalid message role:\s*system/i.test(message);
}

function isToolChoiceRequiredError(error) {
  const message = String(error?.message || error?.error?.message || error || "");
  if (!/tool_choice/i.test(message)) return false;
  // Match the various provider rejections we've seen for tool_choice:
  //  - "tool_choice ... required"          (OpenAI/Anthropic)
  //  - "Thinking mode does not support this tool_choice" (DeepSeek thinking)
  //  - "does not support tool_choice"      (generic provider rejection)
  //  - "Invalid tool_choice"               (parameter validation)
  return /required|does not support|not support|invalid|unsupported|thinking mode/i.test(message);
}

const TRANSIENT_PROVIDER_STATUSES = new Set([401, 403, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

function parseStatusCode(value) {
  if (value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function getErrorStatusCode(error) {
  const candidates = [
    error?.status,
    error?.statusCode,
    error?.response?.status,
    error?.cause?.status,
    error?.cause?.statusCode,
    error?.error?.status,
  ];
  for (const candidate of candidates) {
    const parsed = parseStatusCode(candidate);
    if (parsed != null) return parsed;
  }

  const message = String(error?.message || error?.error?.message || "");
  const match = message.match(/\b(?:status(?:\s+code)?|http)\s*(\d{3})\b/i);
  if (match) {
    const parsed = parseStatusCode(match[1]);
    if (parsed != null) return parsed;
  }
  return null;
}

function getResponseStatusCode(response) {
  const candidates = [
    response?.error?.status,
    response?.error?.statusCode,
    response?.error?.code,
  ];
  for (const candidate of candidates) {
    const parsed = parseStatusCode(candidate);
    if (parsed != null) return parsed;
  }
  return null;
}

function getErrorCode(error) {
  return String(error?.code || error?.cause?.code || "").trim().toUpperCase();
}

function isTransientProviderError(error) {
  const status = getErrorStatusCode(error);
  if (status != null && TRANSIENT_PROVIDER_STATUSES.has(status)) return true;

  const code = getErrorCode(error);
  if (code && TRANSIENT_NETWORK_CODES.has(code)) return true;

  const message = String(error?.message || error?.error?.message || "").toLowerCase();
  return /abort|timeout|timed out|socket hang up|connection reset|premature close|invalid response body|temporar|econnreset|econnrefused|etimedout|eai_again|enotfound|no body/.test(message);
}

function isTransientProviderResponse(response) {
  const status = getResponseStatusCode(response);
  return status != null && TRANSIENT_PROVIDER_STATUSES.has(status);
}

function describeTransientIssue(error, response) {
  const status = error ? getErrorStatusCode(error) : getResponseStatusCode(response);
  if (status != null) return `status ${status}`;

  const code = error ? getErrorCode(error) : "";
  if (code) return code;

  const message = error
    ? String(error?.message || error?.error?.message || "").trim()
    : String(response?.error?.message || "").trim();
  return message || "transient provider error";
}

/**
 * Core ReAct agent loop.
 *
 * @param {string} goal - The task description for the agent
 * @param {number} maxSteps - Safety limit on iterations (default 20)
 * @returns {string} - The agent's final text response
 */
export async function agentLoop(goal, maxSteps = config.llm.maxSteps, sessionHistory = [], agentType = "GENERAL", model = null, maxOutputTokens = null, options = {}) {
  const { interactive = false, onToolStart = null, onToolFinish = null, toolExecutionContext = null } = options;
  reloadManagementConfig();
  // Build dynamic system prompt with current portfolio state
  const [portfolio, positions] = await Promise.all([getWalletBalances(), getMyPositions()]);
  const stateSummary = getStateSummary();
  const lessons = getLessonsForPrompt({ agentType });
  const perfSummary = getPerformanceSummary();
  const decisionSummary = agentType === "SCREENER" ? null : getDecisionSummary();
  let weightsSummary = null;
  if (agentType === "SCREENER") {
    try {
      const { getWeightsSummary } = await import("./signal-weights.js");
      const { config } = await import("./config.js");
      if (config.darwin?.enabled) weightsSummary = getWeightsSummary();
    } catch { /* signal-weights not critical */ }
  }
  const systemPrompt = buildSystemPrompt(agentType, portfolio, positions, stateSummary, lessons, perfSummary, weightsSummary, decisionSummary);

  let providerMode = "system";
  let messages = buildMessages(systemPrompt, sessionHistory, goal, providerMode);

  // Track write tools fired this session — prevent the model from calling the same
  // destructive tool twice (e.g. swap twice after auto-swap, close twice)
  const ONCE_PER_SESSION = new Set(["deploy_position", "swap_token", "close_position"]);
  // deploy_position uses per-pool lock (not tool-level) so LLM can cycle through
  // ranked candidates when one is blocked by safety (vol, fee/TVL, cooldown).
  // DEPLOY_SOFT_CAP bounds total attempts as defensive measure.
  const DEPLOY_SOFT_CAP = 5;
  const firedOnce = new Set();       // keys: "tool" OR "deploy_position:<poolAddr>"
  let deployAttemptCount = 0;
  let deploySessionStopped = false;
  const mustUseRealTool = shouldRequireRealToolUse(goal, agentType, interactive);
  let sawToolCall = false;
  let noToolRetryCount = 0;
  const MAX_429_RETRIES = 5;
  let retry429Count = 0;
  const FALLBACK_MODEL = process.env.LLM_FALLBACK_MODEL || "openrouter/quasar-alpha";
  const TOOL_FALLBACK_MODEL = process.env.LLM_TOOL_FALLBACK_MODEL || FALLBACK_MODEL;
  let preferredClient = client;
  let preferredModel = model || DEFAULT_MODEL;

  let emptyStreak = 0;
  for (let step = 0; step < maxSteps; step++) {
    log("agent", `Step ${step + 1}/${maxSteps}`);

    try {
      // Retry up to 3 times on transient provider/network errors
      const RETRY_DELAYS_MS = [2000, 5000, 10000];
      let response;
      let usedModel = preferredModel;
      let activeClient = preferredClient;
      // Force a tool call on step 0 for action intents — prevents the model from inventing deploy/close outcomes
      const ACTION_INTENTS = /\b(deploy|open|add liquidity|close|exit|withdraw|claim|swap|block|unblock)\b/i;
      let toolChoice = getToolChoice({
        step,
        actionIntent: ACTION_INTENTS.test(goal),
        mustUseRealTool,
        sawToolCall,
      });

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const abortController = new AbortController();
          const abortTimeout = setTimeout(() => abortController.abort(), 3 * 60 * 1000); // 3 min hard kill
          try {
            response = await activeClient.chat.completions.create({
              model: usedModel,
              messages,
              tools: getToolsForRole(agentType, goal),
              tool_choice: toolChoice,
              temperature: config.llm.temperature,
              max_tokens: maxOutputTokens ?? config.llm.maxTokens,
              stream: false,
            }, { signal: abortController.signal });
          } finally {
            clearTimeout(abortTimeout);
          }
        } catch (error) {
          if (providerMode === "system" && isSystemRoleError(error)) {
            providerMode = "user_embedded";
            messages = buildMessages(systemPrompt, sessionHistory, goal, providerMode);
            log("agent", "Provider rejected system role — retrying with embedded system instructions");
            attempt -= 1;
            continue;
          }
          if (toolChoice === "required" && isToolChoiceRequiredError(error)) {
            toolChoice = "auto";
            log("agent", "Provider rejected tool_choice=required — retrying with tool_choice=auto");
            attempt -= 1;
            continue;
          }

          if (isTransientProviderError(error)) {
            const issue = describeTransientIssue(error, null);
            const status = getErrorStatusCode(error);
            const isAuthError = status === 401 || status === 403;
            const fallbackModel = getFallbackModel({
              mustUseRealTool,
              sawToolCall,
              fallbackModel: FALLBACK_MODEL,
              toolFallbackModel: TOOL_FALLBACK_MODEL,
            });
            if (attempt === 1 && (activeClient !== fallbackClient || usedModel !== fallbackModel)) {
              usedModel = fallbackModel;
              activeClient = fallbackClient;
              preferredModel = usedModel;
              preferredClient = activeClient;
              log("agent", `Transient provider error (${issue}) — switching to fallback model ${usedModel} on ${activeClient === client ? "primary" : "fallback"} client`);
            }
            if (isAuthError) {
              if (attempt < 2) continue; // skip retry delay — auth error won't self-heal
              const finalError = new Error(`LLM provider auth failed (${issue})`);
              finalError.cause = error;
              throw finalError;
            }
            if (attempt < 2) {
              const wait = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
              log("agent", `Transient provider error (${issue}), retrying in ${Math.round(wait / 1000)}s (attempt ${attempt + 1}/3)`);
              await sleep(wait);
              continue;
            }
            const finalError = new Error(`LLM provider unavailable after retries (${issue})`);
            finalError.cause = error;
            throw finalError;
          }

          throw error;
        }
        if (response.choices?.length) break;
        if (isTransientProviderResponse(response)) {
          const issue = describeTransientIssue(null, response);
          const fallbackModel = getFallbackModel({
            mustUseRealTool,
            sawToolCall,
            fallbackModel: FALLBACK_MODEL,
            toolFallbackModel: TOOL_FALLBACK_MODEL,
          });
          if (attempt === 1 && (activeClient !== fallbackClient || usedModel !== fallbackModel)) {
            usedModel = fallbackModel;
            activeClient = fallbackClient;
            preferredModel = usedModel;
            preferredClient = activeClient;
            log("agent", `Transient provider response (${issue}) — switching to fallback model ${usedModel} on ${activeClient === client ? "primary" : "fallback"} client`);
          }
          if (attempt < 2) {
            const wait = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
            log("agent", `Transient provider response (${issue}), retrying in ${Math.round(wait / 1000)}s (attempt ${attempt + 1}/3)`);
            await sleep(wait);
            continue;
          }
          throw new Error(`LLM provider unavailable after retries (${issue})`);
        } else {
          break;
        }
      }
      // Reset 429 counter on successful response — transient rate limits shouldn't accumulate
      retry429Count = 0;

      if (!response.choices?.length) {
        log("error", `Bad API response: ${JSON.stringify(response).slice(0, 200)}`);
        throw new Error(`API returned no choices: ${response.error?.message || JSON.stringify(response)}`);
      }
      const msg = response.choices[0].message;
      // Repair malformed tool call JSON before pushing to history —
      // the API rejects the next request if history contains invalid JSON args
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          if (tc.function?.arguments) {
            try {
              JSON.parse(tc.function.arguments);
            } catch {
              try {
                tc.function.arguments = JSON.stringify(JSON.parse(jsonrepair(tc.function.arguments)));
                log("warn", `Repaired malformed JSON args for ${tc.function.name}`);
              } catch {
                tc.function.arguments = "{}";
                tc._unrepairableArgs = true;
                log("error", `Could not repair JSON args for ${tc.function.name} — cleared to {}, will skip execution`);
              }
            }
          }
        }
      }
      messages.push(msg);

      // If the model didn't call any tools, it's done
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        // Hermes sometimes returns null content — pop the empty message and retry once
        if (!msg.content) {
          messages.pop(); // remove the empty assistant message
          log("agent", "Empty response, retrying...");
          continue;
        }
        if (mustUseRealTool && !sawToolCall) {
          noToolRetryCount += 1;
          messages.pop();
          log("agent", `Rejected no-tool final answer (${noToolRetryCount}/2) for tool-required request`);
          if (preferredClient !== fallbackClient || preferredModel !== TOOL_FALLBACK_MODEL) {
            preferredClient = fallbackClient;
            preferredModel = TOOL_FALLBACK_MODEL;
            log("agent", `Primary model returned no tool call — switching to fallback model ${TOOL_FALLBACK_MODEL}`);
          }
          if (noToolRetryCount >= 2) {
            return {
              content: "I couldn't complete that reliably because no tool call was made. Please retry after checking the logs.",
              userMessage: goal,
            };
          }
          messages.push({
            role: providerMode === "system" ? "system" : "user",
            content: providerMode === "system"
              ? "You have not used any tool yet. This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result."
              : "[SYSTEM REMINDER]\nYou have not used any tool yet. This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result.",
          });
          continue;
        }
        log("agent", "Final answer reached");
        log("agent", msg.content);
        return { content: msg.content, userMessage: goal };
      }
      sawToolCall = true;

      // Execute tool calls sequentially to prevent ONCE_PER_SESSION race conditions
      const toolResults = [];
      for (const toolCall of msg.tool_calls) {
        const toolResult = await (async (toolCall) => {
        const functionName = toolCall.function.name.replace(/<.*$/, "").replace(/^default_api[._]/, "").trim();
        let functionArgs;

        try {
          functionArgs = JSON.parse(toolCall.function.arguments);
        } catch {
          try {
            functionArgs = JSON.parse(jsonrepair(toolCall.function.arguments));
            log("warn", `Repaired malformed JSON args for ${functionName}`);
          } catch (parseError) {
            log("error", `Failed to parse args for ${functionName}: ${parseError.message}`);
            functionArgs = {};
          }
        }

        // Skip execution for tool calls whose args were unrepairable — prevents
        // mutating tools (deploy/close/swap) from executing with empty {} args
        if (toolCall._unrepairableArgs) {
          const reason = `Arguments for ${functionName} were malformed and could not be repaired. Re-call the tool with valid arguments.`;
          log("agent", `Skipping ${functionName} — unrepairable args`);
          await onToolFinish?.({
            name: functionName,
            args: functionArgs,
            result: { error: reason },
            success: false,
            step,
          });
          return {
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ error: reason }),
          };
        }

        // Compute per-pool lock key for deploy_position; others keyed by tool name
        const lockKey = functionName === "deploy_position"
          ? `deploy_position:${functionArgs.pool_address || "unknown"}`
          : functionName;

        // Soft cap for deploy_position: bound total attempts per session
        if (functionName === "deploy_position" && deploySessionStopped) {
          const reason = "deploy session stopped because a prior submission is confirmation-pending; do not attempt another pool.";
          log("agent", "Blocked deploy_position — prior submission confirmation pending");
          await onToolFinish?.({ name: functionName, args: functionArgs, result: { blocked: true, reason, deploy_failure_class: "confirmation_pending" }, success: false, step });
          return { role: "tool", tool_call_id: toolCall.id, content: JSON.stringify({ blocked: true, reason, deploy_failure_class: "confirmation_pending" }) };
        }
        if (functionName === "deploy_position" && deployAttemptCount >= DEPLOY_SOFT_CAP) {
          log("agent", `Blocked deploy_position — soft cap ${DEPLOY_SOFT_CAP} attempts reached`);
          const reason = `deploy attempt budget exhausted (${DEPLOY_SOFT_CAP} attempts). Stop and report NO DEPLOY with list of attempted pools and block reasons.`;
          await onToolFinish?.({
            name: functionName,
            args: functionArgs,
            result: { blocked: true, reason },
            success: false,
            step,
          });
          return {
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ blocked: true, reason }),
          };
        }

        // Block once-per-session tools from firing a second time (per-pool for deploy_position)
        if (ONCE_PER_SESSION.has(functionName) && firedOnce.has(lockKey)) {
          const reason = functionName === "deploy_position"
            ? `deploy_position for pool ${functionArgs.pool_address?.slice(0, 8) || "?"} already attempted this session. Try a different candidate from the ranked list, or report NO DEPLOY if all exhausted.`
            : `${functionName} already attempted this session — do not retry. If it failed, report the error and stop.`;
          log("agent", `Blocked duplicate ${lockKey} call`);
          await onToolFinish?.({
            name: functionName,
            args: functionArgs,
            result: { blocked: true, reason },
            success: false,
            step,
          });
          return {
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ blocked: true, reason }),
          };
        }

        await onToolStart?.({ name: functionName, args: functionArgs, step });
        let result;
        try {
          const trustedContext = typeof toolExecutionContext === "function"
            ? await toolExecutionContext({ name: functionName, args: functionArgs, step })
            : toolExecutionContext;
          result = await executeTool(functionName, functionArgs, trustedContext || {});
        } catch (toolErr) {
          log("error", `Tool "${functionName}" threw: ${toolErr.message}`);
          result = { success: false, error: toolErr.message };
        }
        let deployClassification = null;
        let deployStateTransition = null;
        if (functionName === "deploy_position") {
          deployStateTransition = applyDeploySessionResult({
            deploy_attempt_count: deployAttemptCount,
            deploy_session_stopped: deploySessionStopped,
          }, result, result?.success !== false && !result?.error && !result?.blocked);
          deployClassification = deployStateTransition.classification;
          result = { ...result, deploy_failure_class: deployClassification.class, ...deployClassification };
        }
        await onToolFinish?.({
          name: functionName,
          args: functionArgs,
          result,
          success: result?.success !== false && !result?.error && !result?.blocked,
          step,
        });

        // Local argument/preflight errors can be corrected on the same pool and
        // do not consume deploy budget. Eligibility blocks and submitted calls
        // still lock the pool for this screening session.
        // close/swap: lock only on success so genuine failures can be retried.
        if (functionName === "deploy_position") {
          deployAttemptCount = deployStateTransition.deploy_attempt_count;
          deploySessionStopped = deployStateTransition.deploy_session_stopped;
          if (deployStateTransition.lock_pool) firedOnce.add(lockKey);
        } else if (ONCE_PER_SESSION.has(functionName) && result.success === true) {
          firedOnce.add(functionName);
        }

        return {
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify(result),
        };
      })(toolCall);
        toolResults.push(toolResult);
      }

      messages.push(...toolResults);
    } catch (error) {
      log("error", `Agent loop error at step ${step}: ${error.message}`);

      // If it's a rate limit, wait and retry (with cap to prevent infinite loop)
      if (error.status === 429) {
        retry429Count++;
        if (retry429Count > MAX_429_RETRIES) {
          log("agent", `Rate limit retry cap (${MAX_429_RETRIES}) exceeded — aborting agent loop`);
          throw new Error(`Rate limit retry cap exceeded after ${MAX_429_RETRIES} attempts`);
        }
        log("agent", `Rate limited (${retry429Count}/${MAX_429_RETRIES}), waiting 30s...`);
        await sleep(30000);
        continue;
      }

      // For other errors, break the loop
      throw error;
    }
  }

  log("agent", "Max steps reached without final answer");
  return { content: "Max steps reached. Review logs for partial progress.", userMessage: goal };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
