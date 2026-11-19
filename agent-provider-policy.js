export function getToolChoice({ step, actionIntent, mustUseRealTool, sawToolCall }) {
  return ((step === 0 && actionIntent) || (mustUseRealTool && !sawToolCall))
    ? "required"
    : "auto";
}

export function getFallbackModel({ mustUseRealTool, sawToolCall, fallbackModel, toolFallbackModel }) {
  return mustUseRealTool && !sawToolCall ? toolFallbackModel : fallbackModel;
}
