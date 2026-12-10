import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LoadedAppointmentEstimate } from "@/lib/db/appointment-estimates";
import type { CalcAssumptions } from "@/lib/pricing/calculator";
import type { CurtainRates } from "@/lib/pricing/curtain-package-rules";
import { CURTAIN_RATE_KEYS } from "@/lib/pricing/curtain-package-rules";
import { pricesChangedSinceEstimate } from "@/lib/pricing/estimate-worksheet";
import { quickQuote, type QuickQuoteData } from "@/lib/pricing/quick-quote";
import { calculatorDefaults, newCalculatorWindow, type CalculatorValues } from "@/lib/validation/pricing-calculator";

const mocks = vi.hoisted(() => ({
  readDraft: vi.fn(),
  writeDraft: vi.fn(),
  clearDraft: vi.fn(),
  attachEstimate: vi.fn(),
  removeEstimate: vi.fn(),
  listAttachableAppointments: vi.fn(),
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  usePathname: () => "/pricing-calculator",
  useSearchParams: () => new URLSearchParams(),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));
vi.mock("@/lib/pricing/quick-quote-draft", () => ({
  readQuickQuoteDraft: mocks.readDraft,
  writeQuickQuoteDraft: mocks.writeDraft,
  clearQuickQuoteDraft: mocks.clearDraft,
}));
vi.mock("@/lib/actions/appointment-estimates", () => ({
  attachEstimate: mocks.attachEstimate,
  removeEstimate: mocks.removeEstimate,
  listAttachableAppointments: mocks.listAttachableAppointments,
}));

import { PricingCalculatorForm } from "./index";

const PROFILE = "00000000-0000-4000-8000-000000000002";
const APPOINTMENT = "00000000-0000-4000-8000-000000000004";
const LEAD = "00000000-0000-4000-8000-000000000003";

const assumptions: CalcAssumptions = {
  fxSgdToRmb: 53000,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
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
const data: QuickQuoteData = {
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

function worksheet(): CalculatorValues {
  return {
    ...calculatorDefaults,
    rooms: [{
      id: "living",
      label: "Living Room",
      windows: [{
        ...newCalculatorWindow("window"),
        active: true,
        width: "300",
        dayId: "day",
        nightId: "night",
      }],
    }],
  };
}

function estimate(overrides: Partial<LoadedAppointmentEstimate> = {}): LoadedAppointmentEstimate {
  const values = worksheet();
  const result = quickQuote(values, data);
  return {
    appointmentId: APPOINTMENT,
    leadId: LEAD,
    leadName: "Bren",
    appointmentDate: new Date("2026-12-12T06:00:00Z"),
    appointmentStatus: "scheduled",
    values,
    override: null,
    calculatedPriceCents: result.quote.discountedSaleSgdCents,
    finalPriceCents: result.quote.discountedSaleSgdCents,
    netCostCents: result.quote.netCostSgdCents,
    marginBps: 5000,
    updatedAt: new Date("2026-12-10T02:00:00Z"),
    updatedByName: "Alicia",
    revision: 2,
    ...overrides,
  };
}

const clean = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readDraft.mockReturnValue(null);
});

describe("pricing calculator scratch and estimate modes", () => {
  it("scratch mode reads the tab-memory draft and keeps the required footer copy", () => {
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={data} profileId={PROFILE} />,
    ));

    expect(mocks.readDraft).toHaveBeenCalledWith(PROFILE);
    expect(html).toContain("Attach to appointment");
    expect(html).toContain("Not saved until attached to an appointment. Attaching does not create an order or send a quotation.");
    expect(html).toContain("Reset");
  });

  it("estimate mode does not touch the scratch draft store and renders the estimate controls", () => {
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={data} profileId={PROFILE} estimate={estimate()} />,
    ));

    expect(mocks.readDraft).not.toHaveBeenCalled();
    expect(mocks.writeDraft).not.toHaveBeenCalled();
    expect(mocks.clearDraft).not.toHaveBeenCalled();
    expect(html).toContain("Estimate for Bren");
    expect(html).toContain("Quoted");
    expect(html).toContain("by Alicia");
    expect(html).toContain("Update estimate for Bren");
    expect(html).toContain("Revert to saved");
    expect(html).toContain("New calculation");
    expect(html).toContain("Remove estimate");
    expect(html).toContain("Attach to appointment");
  });

  it("renders the exact prices-changed note in estimate mode", () => {
    const stored = estimate();
    const changed = estimate({
      calculatedPriceCents: stored.calculatedPriceCents - 100,
      netCostCents: stored.netCostCents,
    });
    const note = pricesChangedSinceEstimate({
      recomputedCalculatedCents: stored.calculatedPriceCents,
      recomputedNetCostCents: stored.netCostCents,
      storedCalculatedCents: changed.calculatedPriceCents,
      storedNetCostCents: changed.netCostCents,
      storedFinalCents: changed.finalPriceCents,
      override: changed.override,
    });
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={data} profileId={PROFILE} estimate={changed} />,
    ));

    expect(note).not.toBeNull();
    expect(html).toContain(note!);
  });

  it("keeps a cancelled appointment editable but disables Update with the required reason", () => {
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={data} profileId={PROFILE} estimate={estimate({ appointmentStatus: "cancelled" })} />,
    ));

    expect(html).toContain("This appointment is cancelled — attach to another appointment instead");
    expect(html).toContain("Attach to appointment");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Update estimate for Bren<\/button>/);
  });
});
