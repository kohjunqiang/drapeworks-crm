import { describe, expect, it } from "vitest";

import { formatSGD } from "@/lib/money";
import type { CalcAssumptions } from "@/lib/pricing/calculator";
import { CURTAIN_RATE_KEYS, type CurtainRates } from "@/lib/pricing/curtain-package-rules";
import { quickQuote, type QuickQuoteData } from "@/lib/pricing/quick-quote";
import { calculatorDefaults, newCalculatorWindow, type CalculatorValues } from "@/lib/validation/pricing-calculator";
import {
  attachmentReadiness,
  calculatorLeavePrompt,
  estimatePriceChangeNote,
  INVALID_FINAL_PRICE_MESSAGE,
  jsonDeepEqual,
  pricesChangedSinceEstimate,
  sameWorksheet,
} from "./estimate-worksheet";

function values() {
  return {
    ...calculatorDefaults,
    rooms: [{
      id: "living",
      label: "Living Room",
      windows: [{ ...newCalculatorWindow("window"), active: true, width: "300" }],
    }],
  };
}

const assumptions: CalcAssumptions = {
  fxSgdToRmb: 53000,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
  bundleDiscountBps: 2000,
  styleMultiplier: 20000,
  handymanSingleSgdCents: 6000,
  handymanDoubleSgdCents: 10000,
  handymanBlindsSgdCents: 8000,
  seaFreightRmbCentsPerM3: 40000,
  airFreightRateBps: 6000,
  airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 140000,
  meshAirFreightCapRmbCents: 400000,
  trackCostRmbCentsPerM: 2500,
};
const rates = Object.fromEntries(CURTAIN_RATE_KEYS.map((key) => [key, 5000])) as CurtainRates;
const quoteData: QuickQuoteData = {
  options: [
    { id: "day", name: "Essential", category: "Day", productLine: "curtain", costRmbCents: 2500, saleSgdCents: 6000 },
    { id: "night", name: "Performance", category: "Night", productLine: "curtain", costRmbCents: 4500, saleSgdCents: 12000 },
  ],
  config: {
    assumptions,
    curtainRates: rates,
    minMarginBps: 3500,
    minMarginCarousellBps: 3000,
    addonCatalogue: [],
  },
  packages: [],
  combos: [],
};

function pricedValues() {
  const input = values();
  input.rooms[0].windows[0].dayId = "day";
  input.rooms[0].windows[0].nightId = "night";
  return input;
}

describe("worksheet baseline comparison", () => {
  it("matches JSON-equivalent objects regardless of key order or absent optional keys", () => {
    const baseline = values();
    const reordered = {
      ...baseline,
      rooms: baseline.rooms.map((room) => ({
        label: room.label,
        id: room.id,
        windows: room.windows.map((window) => {
          const entries = Object.entries(window).reverse();
          return Object.fromEntries(entries);
        }),
      })),
    } as unknown as CalculatorValues;
    expect(jsonDeepEqual(reordered, baseline)).toBe(true);
    expect(sameWorksheet(reordered, null, { values: baseline, override: null })).toBe(true);
  });

  it("detects a value or override difference and a clean worksheet", () => {
    const baseline = values();
    const changed = values();
    changed.rooms[0].windows[0].width = "301";
    expect(sameWorksheet(changed, null, { values: baseline, override: null })).toBe(false);
    expect(sameWorksheet(baseline, "2200", { values: baseline, override: null })).toBe(false);
    expect(sameWorksheet(baseline, null, { values: baseline, override: null })).toBe(true);
  });
});

describe("leave prompt copy", () => {
  it("uses the unattached scratch wording only when dirty", () => {
    expect(calculatorLeavePrompt(true)).toBe("Leave the calculator? This quote is not attached to an appointment.");
    expect(calculatorLeavePrompt(false)).toBeNull();
  });

  it("uses the estimate wording only when dirty", () => {
    expect(calculatorLeavePrompt(true, "Bren")).toBe("Leave without updating the estimate for Bren? Your changes will be lost.");
    expect(calculatorLeavePrompt(false, "Bren")).toBeNull();
  });
});

describe("attachment readiness", () => {
  it("uses the required incomplete and invalid-final-price reasons", () => {
    expect(attachmentReadiness(240000, 120000, null, false)).toMatchObject({
      canAttach: false,
      reason: "Complete the estimate to attach",
    });
    expect(attachmentReadiness(240000, 120000, "1.234", true)).toMatchObject({
      canAttach: false,
      reason: INVALID_FINAL_PRICE_MESSAGE,
    });
    expect(attachmentReadiness(240000, 120000, "2200", true)).toMatchObject({
      canAttach: true,
      reason: null,
    });
  });
});

describe("estimate catalogue price comparison", () => {
  function storedEstimate() {
    const savedValues = pricedValues();
    const storedQuote = quickQuote(savedValues, quoteData);
    return {
      values: savedValues,
      calculatedPriceCents: storedQuote.quote.discountedSaleSgdCents,
      netCostCents: storedQuote.quote.netCostSgdCents,
      finalPriceCents: storedQuote.quote.discountedSaleSgdCents,
      override: null,
    };
  }

  it("ignores live worksheet edits while the catalogue is unchanged", () => {
    const estimate = storedEstimate();
    const editedValues = structuredClone(estimate.values);
    editedValues.rooms[0].windows[0].width = "301";
    const editedQuote = quickQuote(editedValues, quoteData);

    expect(editedQuote.quote.discountedSaleSgdCents).not.toBe(estimate.calculatedPriceCents);
    expect(estimatePriceChangeNote(estimate, quoteData)).toBeNull();
  });

  it("reports a change when the saved worksheet is repriced against a changed catalogue", () => {
    const estimate = storedEstimate();
    const changedData = structuredClone(quoteData);
    changedData.options[1].saleSgdCents += 100;

    expect(estimatePriceChangeNote(estimate, changedData)).toContain("Prices changed since this estimate");
  });
});

describe("prices changed note", () => {
  it("uses the required calculated-price wording without an override", () => {
    expect(pricesChangedSinceEstimate({
      recomputedCalculatedCents: 270000,
      recomputedNetCostCents: 100000,
      storedCalculatedCents: 240000,
      storedNetCostCents: 90000,
      storedFinalCents: 240000,
      override: null,
    })).toBe(`Prices changed since this estimate — calculated price now ${formatSGD(270000)} (was ${formatSGD(240000)})`);
  });

  it("adds the fixed final price and current margin with an override", () => {
    expect(pricesChangedSinceEstimate({
      recomputedCalculatedCents: 270000,
      recomputedNetCostCents: 100000,
      storedCalculatedCents: 240000,
      storedNetCostCents: 90000,
      storedFinalCents: 220000,
      override: "2200",
    })).toBe(`Prices changed since this estimate — calculated price now ${formatSGD(270000)} (was ${formatSGD(240000)}); final price stays ${formatSGD(220000)}; margin now 54.5%`);
  });

  it("is null when calculated price and net cost are unchanged", () => {
    expect(pricesChangedSinceEstimate({
      recomputedCalculatedCents: 240000,
      recomputedNetCostCents: 90000,
      storedCalculatedCents: 240000,
      storedNetCostCents: 90000,
      storedFinalCents: 240000,
      override: null,
    })).toBeNull();
  });
});
