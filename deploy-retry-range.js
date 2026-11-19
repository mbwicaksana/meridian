// Re-anchor a previously validated bin width; never widen it during replacement.
export function reanchorDeployRetryRange(activeBinId, binsBelow, binsAbove = 0) {
  if (!Number.isSafeInteger(activeBinId) || !Number.isSafeInteger(binsBelow) ||
      !Number.isSafeInteger(binsAbove) || binsBelow < 0 || binsAbove < 0 ||
      binsBelow + binsAbove > 69) {
    throw new Error("Invalid standard deploy retry range");
  }
  return { minBinId: activeBinId - binsBelow, maxBinId: activeBinId + binsAbove };
}
