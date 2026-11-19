/**
 * Optional integration smoke test for the full agent loop.
 *
 * Run only when you explicitly want a live LLM-backed check:
 *   MERIDIAN_ENABLE_LIVE_AGENT_TEST=true node test/test-agent.js
 */

import "dotenv/config";

process.env.DRY_RUN ||= "true";

async function main() {
  if (process.env.MERIDIAN_ENABLE_LIVE_AGENT_TEST !== "true") {
    console.log("=== Skipping live agent integration test ===");
    console.log("Set MERIDIAN_ENABLE_LIVE_AGENT_TEST=true to run it.");
    return;
  }

  const apiKey = process.env.LLM_API_KEY || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.log("=== Skipping live agent integration test ===");
    console.log("No LLM API key configured.");
    return;
  }

  const { agentLoop } = await import("../agent.js");

  console.log("=== Testing Agent Loop (DRY RUN) ===\n");
  console.log("Goal: Discover top pools and summarize 3 LP opportunities without mutating state\n");

  const result = await agentLoop(
    "Run get_top_candidates. Summarize the top 3 LP opportunities and explain why the #1 candidate stands out. Do not deploy, swap, close, or change any configuration.",
    5,
    [],
    "SCREENER",
  );

  if (!result?.content) {
    throw new Error("Agent loop returned no content");
  }

  console.log("\n=== Agent Response ===");
  console.log(result);
  console.log("\n=== Test complete ===");
}

main().catch(console.error);
