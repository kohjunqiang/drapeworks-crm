import { formatSGD } from "@/lib/money";
import { marginBps } from "@/lib/pricing/calculator";
import { finalQuoteMetrics, quickQuote, type QuickQuoteData } from "@/lib/pricing/quick-quote";
import type { CalculatorValues } from "@/lib/validation/pricing-calculator";

export const INVALID_FINAL_PRICE_MESSAGE = "Enter a final price greater than S$0, with at most two decimal places.";
export const CANCELLED_UPDATE_MESSAGE = "This appointment is cancelled — attach to another appointment instead";

export function marginPercent(bps: number): string {
  return `${(bps / 100).toFixed(1)}%`;
}

export function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return left === right;
  if (left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => jsonDeepEqual(value, right[index]));
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftObject = left as Record<string, unknown>;
    const rightObject = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(leftObject), ...Object.keys(rightObject)]
      .filter((key) => leftObject[key] !== undefined || rightObject[key] !== undefined));
    for (const key of keys) {
      if (!jsonDeepEqual(leftObject[key], rightObject[key])) return false;
    }
    return true;
  }
  return false;
}

export function sameWorksheet(
  values: CalculatorValues,
  override: string | null,
  baseline: { values: CalculatorValues; override: string | null },
): boolean {
  return override === baseline.override && jsonDeepEqual(values, baseline.values);
}

export function calculatorLeavePrompt(dirty: boolean, estimateLeadName?: string): string | null {
  if (!dirty) return null;
  return estimateLeadName
    ? `Leave without updating the estimate for ${estimateLeadName}? Your changes will be lost.`
    : "Leave the calculator? This quote is not attached to an appointment.";
}

export function attachmentReadiness(
  calculatedCents: number,
  netCostCents: number,
  override: string | null,
  complete: boolean,
) {
  const metrics = finalQuoteMetrics(calculatedCents, netCostCents, override, complete);
  if (!complete) return { canAttach: false as const, reason: "Complete the estimate to attach", metrics };
  if (!metrics.valid) return { canAttach: false as const, reason: INVALID_FINAL_PRICE_MESSAGE, metrics };
  return { canAttach: true as const, reason: null, metrics };
}

export function pricesChangedSinceEstimate(input: {
  recomputedCalculatedCents: number;
  recomputedNetCostCents: number;
  storedCalculatedCents: number;
  storedNetCostCents: number;
  storedFinalCents: number;
  override: string | null;
}): string | null {
  const changed = input.recomputedCalculatedCents !== input.storedCalculatedCents
    || input.recomputedNetCostCents !== input.storedNetCostCents;
  if (!changed) return null;
  const note = `Prices changed since this estimate — calculated price now ${formatSGD(input.recomputedCalculatedCents)} (was ${formatSGD(input.storedCalculatedCents)})`;
  if (input.override === null) return note;
  const marginNow = marginBps(input.recomputedNetCostCents, input.storedFinalCents);
  return `${note}; final price stays ${formatSGD(input.storedFinalCents)}; margin now ${marginPercent(marginNow)}`;
}

export function estimatePriceChangeNote(estimate: {
  values: CalculatorValues;
  calculatedPriceCents: number;
  netCostCents: number;
  finalPriceCents: number;
  override: string | null;
}, data: QuickQuoteData): string | null {
  const recomputed = quickQuote(estimate.values, data);
  return pricesChangedSinceEstimate({
    recomputedCalculatedCents: recomputed.quote.discountedSaleSgdCents,
    recomputedNetCostCents: recomputed.quote.netCostSgdCents,
    storedCalculatedCents: estimate.calculatedPriceCents,
    storedNetCostCents: estimate.netCostCents,
    storedFinalCents: estimate.finalPriceCents,
    override: estimate.override,
  });
}
