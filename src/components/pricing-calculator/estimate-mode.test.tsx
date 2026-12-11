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
import { QuoteSummary } from "./summary";

const PROFILE = "00000000-0000-4000-8000-000000000002";
const APPOINTMENT = "00000000-0000-4000-8000-000000000004";
const LEAD = "00000000-0000-4000-8000-000000000003";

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
const mixedData: QuickQuoteData = {
  ...data,
  mesh: {
    assumptions: { ...assumptions, handymanMeshSgdCents: 6000 },
    minMarginBps: 3500,
    minMarginCarousellBps: 3000,
    categories: [{ id: "home", name: "HomeGuard", selectable: true }],
    colours: [{ id: "black", name: "Black", selectable: true }],
    book: {
      rules: {
        home: {
          name: "HomeGuard",
          doubleDrawDynamicEnabled: false,
          doubleDrawMinSurchargeBps: 1000,
          doubleDrawMarginStepBps: 100,
          singleDrawMaxCm: 300,
          doubleDrawMaxCm: 600,
          overLimitAction: "block",
          allowsSlidingDoor: true,
          allowsLShape: true,
        },
      },
      rates: { home: { costRmbCentsPerSqm: 23800, saleSgdCentsPerSqm: 24000, minimumOrderSgdCents: 0 } },
      colours: { black: { costRmbCents: null, saleSgdCents: null } },
      costBasis: { fxSgdToRmb: 53000, gstBps: 900, otherCostBps: 1000, handymanMeshSgdCents: 6000 },
      bands: [{ maxWidthCm: 380, singleSystem: "55", doubleSystem: "55" }],
      doubleSurcharges: { "55": { costRmbCents: 1000 } },
      minimumAreas: {},
    },
  },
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

function meshWorksheet(includeCurtain: boolean): CalculatorValues {
  const input = worksheet();
  if (!includeCurtain) input.rooms[0].windows = [];
  input.rooms[0].windows.push({
    ...newCalculatorWindow("mesh", "mesh"),
    active: true,
    width: "200",
    height: "150",
    meshCategoryId: "home",
    meshColourId: "black",
    meshDraw: "Single Left",
  });
  return input;
}

function estimate(overrides: Partial<LoadedAppointmentEstimate> = {}, quoteData: QuickQuoteData = data): LoadedAppointmentEstimate {
  const values = overrides.values ?? worksheet();
  const result = quickQuote(values, quoteData);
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
    expect(html).toContain('role="tablist"');
    expect(html).toContain("Curtains &amp; blinds · 0");
    expect(html).toContain("Mesh · 0");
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

  it("opens a saved mesh-only estimate on the Mesh tab with its row and a clean update state", () => {
    const input = meshWorksheet(false);
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={mixedData} profileId={PROFILE} estimate={estimate({ values: input }, mixedData)} />,
    ));

    expect(html).toContain("Curtains &amp; blinds · 0");
    expect(html).toContain("Mesh · 1");
    expect(html).toMatch(/<button[^>]*id="worksheet-tab-mesh"[^>]*aria-selected="true"/);
    expect(html).toContain("Dimensions (cm) W/H");
    expect(html).not.toContain(">Type</th>");
    expect(html).toContain('id="width-mesh"');
    expect(html).toContain('title="No changes to update"');
  });

  it("counts curtain and mesh rows separately while the saved mesh row is on the hidden tab", () => {
    const input = meshWorksheet(true);
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={mixedData} profileId={PROFILE} estimate={estimate({ values: input }, mixedData)} />,
    ));

    expect(html).toContain("Curtains &amp; blinds · 1");
    expect(html).toContain("Mesh · 1");
    expect(html).toMatch(/<button[^>]*id="worksheet-tab-curtains"[^>]*aria-selected="true"/);
    expect(html).toContain('id="width-window"');
    expect(html).not.toContain('id="width-mesh"');
    expect(html).toContain('title="No changes to update"');
  });

  it("shows a textual Needs input marker on the tab with a pending included row", () => {
    const input = meshWorksheet(false);
    input.rooms[0].windows[0].meshCategoryId = "";
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={mixedData} profileId={PROFILE} estimate={estimate({ values: input }, mixedData)} />,
    ));

    const tab = /<button[^>]*id="worksheet-tab-mesh"[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
    expect(tab).toContain("Mesh · 1");
    expect(tab).toContain("Needs input");
  });

  it("renders a stable mesh placeholder for a room with no mesh row and hides its trash control", () => {
    const input = meshWorksheet(false);
    input.rooms[0].id = "meshroom";
    input.rooms[0].label = "Mesh Room";
    input.rooms.push({ id: "empty", label: "Empty Room", windows: [] });
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={mixedData} profileId={PROFILE} estimate={estimate({ values: input }, mixedData)} />,
    ));

    expect(html).toContain('id="width-empty-mesh"');
    expect(html).not.toContain('aria-label="Remove Empty Room"');
    expect(html).not.toContain('aria-label="Clear Empty Room"');
  });

  it("still renders an existing mesh row when the mesh catalogue is unavailable", () => {
    const input = meshWorksheet(false);
    const html = clean(renderToStaticMarkup(
      <PricingCalculatorForm data={data} profileId={PROFILE} estimate={estimate({ values: input })} />,
    ));

    expect(html).toContain('id="width-mesh"');
    expect(html).toContain('id="mesh-category-mesh"');
  });

  it("renders Standard, Groupbuy, Bundle and Discounted rows in order with the package note", () => {
    const packageData: QuickQuoteData = {
      ...data,
      packages: [{
        id: "11111111-1111-4111-8111-111111111111",
        name: "Three-room package",
        propertyTierId: "tier",
        propertyTierLabel: "3 rooms",
        roomSetCount: 3,
        packageType: "double",
        baseTier: "essential",
        priceSgd: "1800.00",
        tier2UpgradeSgd: "300.00",
        roomTier2UpgradeSgd: "100.00",
        roomTier2DowngradeSgd: "100.00",
        isActive: true,
      }],
    };
    const input = worksheet();
    input.packageId = packageData.packages[0].id;
    input.rooms = [0, 1, 2].map((index) => ({
      ...input.rooms[0],
      id: `room-${index}`,
      label: `Room ${index + 1}`,
      windows: input.rooms[0].windows.map((window) => ({ ...window, id: `window-${index}` })),
    }));
    const result = quickQuote(input, packageData);
    expect(result.complete).toBe(true);
    expect(result.quote.bundleSgdCents).toBe(result.quote.discountedSaleSgdCents);
    const html = clean(renderToStaticMarkup(
      <QuoteSummary result={result} values={input} data={packageData} override={null} onOverride={vi.fn()} onDiscount={vi.fn()} id="summary-test" />,
    ));

    const comparison = /Price comparison<\/h3><table[\s\S]*?<\/table>/.exec(html)?.[0] ?? "";
    const labels = [...comparison.matchAll(/<th[^>]*scope="row"[^>]*>([^<]+)<\/th>/g)].map((match) => match[1]);
    expect(labels).toEqual(["Standard", "Groupbuy", "Bundle", "Discounted"]);
    expect(html).toContain("Package pricing already includes its groupbuy offer; no additional groupbuy or bundle discount applies.");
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
