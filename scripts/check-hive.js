import { isHiveMindEnabled, pullHiveMindLessons, pullHiveMindPresets, registerHiveMindAgent, ensureAgentId } from "../hivemind.js";
import { config } from "../config.js";

async function main() {
  console.log("=== HIVE MIND STATUS ===");
  console.log("URL:", config.hiveMind?.url || "NOT SET");
  console.log("Agent ID:", config.hiveMind?.agentId || "NOT SET");
  console.log("");

  if (!isHiveMindEnabled()) {
    console.log("❌ Hive Mind not configured. Set hiveMindUrl and hiveMindApiKey in user-config.json");
    process.exit(1);
  }

  // Register / heartbeat
  console.log("=== CONNECTION ===");
  const reg = await registerHiveMindAgent({ reason: "manual_check" });
  if (reg) {
    console.log("Status: ✅ CONNECTED");
    console.log("First seen:", reg.firstSeenAt);
    console.log("Last seen:", reg.lastSeenAt);
  } else {
    console.log("Status: ❌ FAILED");
  }
  console.log("");

  // Pull lessons
  console.log("=== SHARED LESSONS ===");
  const lessons = await pullHiveMindLessons(12);
  console.log("Total:", lessons?.length || 0);
  if (lessons?.length > 0) {
    lessons.forEach((l, i) => {
      const score = l.score != null ? ` (score: ${l.score})` : "";
      console.log(`${i + 1}. ${l.rule?.substring(0, 120)}${score}`);
    });
  }
  console.log("");

  // Pull presets
  console.log("=== SHARED PRESETS ===");
  const presets = await pullHiveMindPresets();
  console.log("Total:", presets?.length || 0);
  if (presets?.length > 0) {
    presets.forEach((p, i) => {
      console.log(`${i + 1}. ${p.name || p.id || "unnamed"}`);
    });
  }

  console.log("");
  console.log("✅ Done!");
}

main().catch((e) => {
  console.error("Error:", e.message);
  process.exit(1);
});
