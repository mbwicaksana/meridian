import OpenAI from "openai";
import { config } from "../config.js";

async function main() {
  const baseURL = process.env.LLM_BASE_URL || "http://localhost:8430/v1";
  const apiKey = process.env.LLM_API_KEY || process.env.OPENROUTER_API_KEY;
  const defaultModel = process.env.LLM_MODEL
    || config.llm?.generalModel
    || config.llm?.managementModel
    || config.llm?.screeningModel;
  const models = [
    { name: "defaultModel", id: defaultModel },
    { name: "screeningModel", id: config.llm?.screeningModel },
    { name: "managementModel", id: config.llm?.managementModel },
    { name: "generalModel", id: config.llm?.generalModel },
  ];

  console.log("=== MODEL CHECK ===");
  console.log("Base URL:", baseURL);
  console.log("API Key:", apiKey ? apiKey.substring(0, 12) + "..." : "NOT SET");
  console.log("");

  const client = new OpenAI({ baseURL, apiKey, timeout: 30000 });

  for (const m of models) {
    if (!m.id) {
      console.log(`${m.name}: NOT SET`);
      continue;
    }

    console.log(`--- ${m.name}: ${m.id} ---`);
    try {
      const res = await client.chat.completions.create({
        model: m.id,
        messages: [
          { role: "system", content: "You are a test bot. Reply in 1 short sentence." },
          { role: "user", content: "What model are you? Reply with your exact model name only." },
        ],
        max_tokens: 50,
        temperature: 0,
        stream: false,
      });

      const reply = res.choices?.[0]?.message?.content || "NO RESPONSE";
      const returnedModel = res.model || "unknown";
      console.log("  Status: ✅ OK");
      console.log("  Returned model:", returnedModel);
      console.log("  Response:", reply);
    } catch (e) {
      console.log("  Status: ❌ FAILED");
      console.log("  Error:", e.message);
    }
    console.log("");
  }

  console.log("✅ Done!");
}

main().catch((e) => {
  console.error("Error:", e.message);
  process.exit(1);
});
