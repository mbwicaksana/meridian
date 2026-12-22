function formatAmount(value, maxDecimals = 9) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "?";
  return number.toFixed(maxDecimals).replace(/\.?0+$/, "");
}

export function buildDeploySizingReportDetails(result) {
  const policy = result?.policy || {};
  const sizing = result?.sizing || {};
  const classification = policy.exposure_classification;
  const multiplier = Number(policy.multiplier);
  const finalAmount = result?.amount_y ?? policy.adjusted_amount_sol;

  if (policy.explicit_override) return null;

  if (
    !["first", "repeat"].includes(classification)
    || !Number.isFinite(Number(sizing.deployable_free_sol))
    || !Number.isFinite(Number(sizing.allocation_divisor))
    || !Number.isFinite(Number(policy.canonical_amount_sol))
    || !Number.isFinite(multiplier)
    || !Number.isFinite(Number(finalAmount))
  ) {
    return null;
  }

  return [
    sizing.status === 'wallet_calendar_allocation'
      ? `First/repeat: ${classification} | Wallet Calendar: ${formatAmount(sizing.calendar_balance_lamports / 1e9)} SOL / ${sizing.allocation_divisor} slots (${sizing.calendar_captured_at}) | Free after gas: ${formatAmount(sizing.deployable_free_sol)} SOL`
      : `First/repeat: ${classification} | Deployable: ${formatAmount(sizing.deployable_free_sol)} SOL | Divisor: ${formatAmount(sizing.allocation_divisor)}`,
    `Canonical: ${formatAmount(policy.canonical_amount_sol)} SOL | Multiplier: ${formatAmount(multiplier * 100, 4)}% | Final deploy: ${formatAmount(finalAmount)} SOL` +
      (policy.calendar_captured_at && finalAmount < policy.desired_adjusted_amount_sol ? ' (limited by free SOL)' : ''),
  ].join("\n");
}

export function insertDeploySizingReportDetails(report, result) {
  const details = buildDeploySizingReportDetails(result);
  if (!details || !report) return report;
  const lines = String(report)
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .split("\n")
    .filter((line) => {
      const normalized = line.trim().replace(/[*_`]/g, "");
      return !/^First\/repeat:/i.test(normalized)
        && !/^Sizing:\s*(first|repeat)\b/i.test(normalized)
        && !/^Canonical:.*Final deploy:/i.test(normalized);
    });

  let anchor = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const normalized = lines[index].trim().replace(/[*_`]/g, "");
    if (/^Range cover(?:age)?:/i.test(normalized)) {
      anchor = index;
    } else if (anchor < 0 && (/^Range:/i.test(normalized) || /^◎\s/.test(normalized))) {
      anchor = index;
    }
  }
  lines.splice(anchor >= 0 ? anchor + 1 : lines.length, 0, ...details.split("\n"));
  return lines.join("\n").trim();
}

export function enforceDeployReportOutcome(report, succeeded, result) {
  if (succeeded) return report;
  const pending = result?.ambiguous === true || result?.partial === true ||
    result?.deploy_failure_class === "confirmation_pending" || result?.stop_deploy_session === true ||
    result?.block_code === "finalized_position_pending";
  const label = pending ? "⏳ DEPLOY PENDING — belum terkonfirmasi" : "⛔ NO DEPLOY — tidak ada deploy terkonfirmasi";
  const cleaned = String(report || "")
    .replace(/🚀\s*(?:\*\*)?DEPLOYED(?:\*\*)?/gi, label)
    .replace(/^(?:⛔ NO DEPLOY|⏳ DEPLOY PENDING)(?:[^\n]*)$/gm, label);
  return cleaned.includes(label) ? cleaned : `${label}\n\n${cleaned}`;
}
