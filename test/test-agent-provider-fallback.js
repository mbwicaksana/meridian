import assert from "node:assert/strict";
import fs from "node:fs";
import { getFallbackModel, getToolChoice } from "../agent-provider-policy.js";

assert.equal(getToolChoice({
  step: 0,
  actionIntent: true,
  mustUseRealTool: true,
  sawToolCall: false,
}), "required");

assert.equal(getToolChoice({
  step: 1,
  actionIntent: true,
  mustUseRealTool: true,
  sawToolCall: false,
}), "required", "required-tool requests must remain required after a no-tool response");

assert.equal(getToolChoice({
  step: 2,
  actionIntent: true,
  mustUseRealTool: true,
  sawToolCall: true,
}), "auto", "tool choice may relax only after a real tool call");

assert.equal(getToolChoice({
  step: 0,
  actionIntent: false,
  mustUseRealTool: false,
  sawToolCall: false,
}), "auto", "ordinary text requests must not require tools");

assert.equal(getFallbackModel({
  mustUseRealTool: true,
  sawToolCall: false,
  fallbackModel: "deepseek-v4-flash",
  toolFallbackModel: "gpt-5.4",
}), "gpt-5.4");

assert.equal(getFallbackModel({
  mustUseRealTool: false,
  sawToolCall: false,
  fallbackModel: "deepseek-v4-flash",
  toolFallbackModel: "gpt-5.4",
}), "deepseek-v4-flash");

const source = fs.readFileSync(new URL("../agent.js", import.meta.url), "utf8");
assert.match(source, /Primary model returned no tool call . switching to fallback model/);
assert.match(source, /preferredClient = fallbackClient/);
assert.match(source, /preferredModel = TOOL_FALLBACK_MODEL/);
assert.match(source, /defaultHeaders: \{ "Accept-Encoding": "identity" \}/);

console.log("agent provider fallback policy: passed");
