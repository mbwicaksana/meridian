const LAMPORTS_PER_SOL = 1_000_000_000;
const capabilities = new WeakMap();

export function amountToLamports(value) {
  if (typeof value === "string") {
    const text = value.trim();
    const match = text.match(/^(?:0|[1-9]\d*)(?:\.(\d{1,9}))?$/);
    if (!match) return null;
    const [wholeText, fractionText = ""] = text.split(".");
    const whole = Number(wholeText);
    const fraction = Number(fractionText.padEnd(9, "0"));
    const lamports = whole * LAMPORTS_PER_SOL + fraction;
    return Number.isSafeInteger(lamports) && lamports > 0 ? lamports : null;
  }

  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const lamports = Math.round(value * LAMPORTS_PER_SOL);
  return Number.isSafeInteger(lamports) && Math.abs(value - lamports / LAMPORTS_PER_SOL) <= Number.EPSILON * Math.max(1, value) * 4
    ? lamports
    : null;
}

export function createOperatorAmountCapability(amount) {
  const lamports = amountToLamports(amount);
  if (lamports === null) throw new Error("Operator amount must be a positive SOL amount with at most 9 decimal places.");
  const capability = Object.freeze({});
  capabilities.set(capability, { lamports, active: false, used: false });
  return capability;
}

export function activateOperatorAmountCapability(capability, requestedLamports) {
  const record = capabilities.get(capability);
  if (!record || record.used || record.lamports !== requestedLamports) return false;
  record.active = true;
  record.used = true;
  return true;
}

export function inspectOperatorAmountCapability(capability) {
  const record = capabilities.get(capability);
  return record?.active === true ? Object.freeze({ lamports: record.lamports, provenance: "operator_explicit" }) : null;
}

export function deactivateOperatorAmountCapability(capability) {
  const record = capabilities.get(capability);
  if (record) record.active = false;
}
