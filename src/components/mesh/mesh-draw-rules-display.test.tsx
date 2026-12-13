import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FormProvider, useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";

import { MeshRoomSummaryCard, type MeshPanelSummary } from "@/components/orders/mesh-room-summary-card";
import { MeshPanelFields } from "@/components/orders/mesh-form/mesh-panel-fields";
import { QuoteCard } from "@/components/orders/quote-card";
import { RoomCard } from "@/components/pricing-calculator/room-card";
import type { MeshCategoryDrawRules } from "@/lib/orders/mesh-draw-rules";
import { computeMeshQuote, minimumKey, type MeshCalcAssumptions, type MeshPriceBook } from "@/lib/pricing/mesh-calculator";
import type { OrderQuote } from "@/lib/pricing/order-quote";
import { quickQuote, type QuickQuoteData, type QuoteIssue } from "@/lib/pricing/quick-quote";
import type { CurtainRates } from "@/lib/pricing/curtain-package-rules";
import type { MeshOrderEditInput } from "@/lib/validation/mesh";
import { calculatorDefaults, newCalculatorWindow, type CalculatorRoom } from "@/lib/validation/pricing-calculator";

vi.mock("@/lib/actions/orders", () => ({
  acknowledgeQuoteDrift: vi.fn(),
  requoteOrder: vi.fn(),
}));

const HOME = "cat-home";
const AIR = "cat-air";
const WHITE = "col-white";

const rule = (
  name: string,
  dynamicEnabled: boolean,
  overLimitAction: MeshCategoryDrawRules["overLimitAction"] = "block",
): MeshCategoryDrawRules => ({
  name,
  doubleDrawDynamicEnabled: dynamicEnabled,
  doubleDrawMinSurchargeBps: 1000,
  doubleDrawMarginStepBps: 100,
  singleDrawMaxCm: 300,
  doubleDrawMaxCm: 600,
  overLimitAction,
  allowsSlidingDoor: true,
  allowsLShape: true,
});

const BOOK: MeshPriceBook = {
  rules: {
    [HOME]: rule("HomeGuard", true),
    [AIR]: { ...rule("AirGuard", false), singleDrawMaxCm: 150, doubleDrawMaxCm: 300, allowsSlidingDoor: false, allowsLShape: false },
  },
  rates: {
    [HOME]: { costRmbCentsPerSqm: 23800, saleSgdCentsPerSqm: 24000, minimumOrderSgdCents: 60000 },
    [AIR]: { costRmbCentsPerSqm: 17800, saleSgdCentsPerSqm: 20000, minimumOrderSgdCents: 55000 },
  },
  colours: {
    [WHITE]: { costRmbCents: 0, saleSgdCents: 0 },
  },
  costBasis: {
    fxSgdToRmb: 53000,
    gstBps: 900,
    otherCostBps: 1000,
    handymanMeshSgdCents: 6000,
  },
  bands: [
    { maxWidthCm: 380, singleSystem: "System 80", doubleSystem: "System 68" },
    { maxWidthCm: 760, singleSystem: null, doubleSystem: "System 80" },
  ],
  doubleSurcharges: {
    "system 68": { costRmbCents: 4000 },
    "system 80": { costRmbCents: 5000 },
  },
  minimumAreas: {
    [minimumKey(HOME, "System 68")]: 10000,
  },
};

const ASSUMPTIONS: MeshCalcAssumptions = {
  fxSgdToRmb: 53000,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
  bundleDiscountBps: 2000,
  styleMultiplier: 20000,
  handymanSingleSgdCents: 6000,
  handymanDoubleSgdCents: 10000,
  handymanBlindsSgdCents: 8000,
  handymanMeshSgdCents: 6000,
  seaFreightRmbCentsPerM3: 40000,
  airFreightRateBps: 6000,
  airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 140000,
  meshAirFreightCapRmbCents: 400000,
  trackCostRmbCentsPerM: 2500,
};

const clean = (html: string) => html.replace(/<!-- -->/g, "");
const BADGE = "Surcharge +11.1% · S$80.00 included";

function MeshPanelHarness() {
  const methods = useForm<MeshOrderEditInput>({
    defaultValues: {
      rooms: [{
        type: "Living Room",
        label: "Living",
        position: 0,
        panels: [{
          position: 0,
          label: "Window 1 (smaller window)",
          category_id: HOME,
          colour_id: WHITE,
          width_cm: 300,
          height_cm: 100,
          has_window: true,
          has_inset_horizontal: false,
          has_inset_vertical: false,
          draw: "Double",
          split_left_cm: null,
          split_right_cm: null,
          opening_type: "window",
          is_l_shape: false,
          notes: "",
        }],
      }],
    },
  });
  return (
    <FormProvider {...methods}>
      <MeshPanelFields
        roomIndex={0}
        panelIndex={0}
        categories={[{ id: HOME, name: "HomeGuard", selectable: true }]}
        colours={[{ id: WHITE, name: "White", selectable: true }]}
        systemBands={BOOK.bands}
        systemSpecs={[]}
        priceBook={BOOK}
        panelRuleSnapshots={{}}
      />
    </FormProvider>
  );
}

function orderQuote(): OrderQuote {
  return {
    ...computeMeshQuote([], BOOK, ASSUMPTIONS),
    minMarginBps: 3500,
    discountBps: 0,
    promoLabel: null,
    isStale: false,
    baselineCalcCents: null,
  };
}

function calculatorFixture() {
  const window = {
    ...newCalculatorWindow("mesh", "mesh"),
    active: true,
    width: "300",
    height: "100",
    meshCategoryId: HOME,
    meshColourId: WHITE,
    meshDraw: "Double" as const,
  };
  const room: CalculatorRoom = { id: "living", label: "Living Room", windows: [window] };
  const data: QuickQuoteData = {
    options: [],
    config: {
      assumptions: ASSUMPTIONS,
      curtainRates: {} as CurtainRates,
      minMarginBps: 3500,
      minMarginCarousellBps: 3000,
      addonCatalogue: [],
    },
    packages: [],
    combos: [],
    mesh: {
      assumptions: ASSUMPTIONS,
      minMarginBps: 3500,
      minMarginCarousellBps: 3000,
      categories: [{ id: HOME, name: "HomeGuard", selectable: true }],
      colours: [{ id: WHITE, name: "White", selectable: true }],
      book: BOOK,
    },
  };
  const values = { ...calculatorDefaults, rooms: [room] };
  const result = quickQuote(values, data);
  return { room, data, result };
}

describe("mesh draw-rule display surfaces", () => {
  it("renders the shared surcharge badge with the exact amount on the consultation form", () => {
    const html = clean(renderToStaticMarkup(createElement(MeshPanelHarness)));
    expect(html).toContain(BADGE);
  });

  it("offers an optional window name as the panel's first field", () => {
    const html = clean(renderToStaticMarkup(createElement(MeshPanelHarness)));
    expect(html).toContain("Window name");
    expect(html).toContain('placeholder="e.g. Window 1 (smaller window)"');
    expect(html).toContain('name="rooms.0.panels.0.label"');
    expect(html.indexOf("Window name")).toBeLessThan(html.indexOf("Category"));
  });

  it("renders the same badge, warn notices and vendor-cost note on the quote card used by the order page", () => {
    const html = clean(renderToStaticMarkup(
      <QuoteCard
        quote={orderQuote()}
        meshAreas={[{
          label: "Balcony · Panel 1",
          dimensions: "300 × 100 cm",
          measuredSqm: 3,
          billableSqm: 3,
          surchargePct: 11.1,
          surchargeCents: 8000,
          notices: ["Beyond MaxGuard's priced range — priced at the normal rate, confirm with the vendor."],
          vendorCostNote: true,
        }]}
      />,
    ));
    expect(html).toContain(BADGE);
    expect(html).toContain("Beyond MaxGuard");
    expect(html).toContain("Vendor cost excludes track hardware until the vendor confirms the system.");
  });

  it("omits the badge for a zero-surcharge category and a single draw", () => {
    for (const meshArea of [
      { surchargePct: null, surchargeCents: 0 },
    ]) {
      const html = clean(renderToStaticMarkup(
        <QuoteCard
          quote={orderQuote()}
          meshAreas={[{
            label: "Balcony · Panel 1",
            dimensions: "300 × 100 cm",
            measuredSqm: 3,
            billableSqm: 3,
            ...meshArea,
            notices: [],
            vendorCostNote: false,
          }]}
        />,
      ));
      expect(html).not.toContain("Surcharge +");
    }
  });

  it("renders the same surcharge amount on a pricing-calculator mesh row", () => {
    const { room, data, result } = calculatorFixture();
    expect(result.items[0]).toMatchObject({
      subtotalCents: 80000,
      meshSurchargeCents: 8000,
    });
    expect(result.items[0].meshSurchargeBps).toBeCloseTo((8000 / 72000) * 10000, 6);
    const html = clean(renderToStaticMarkup(
      <RoomCard
        room={room}
        data={data}
        tab="mesh"
        issues={result.issues}
        items={result.items}
        onChange={() => undefined}
        onRemove={() => undefined}
      />,
    ));
    expect(html).toContain(BADGE);
  });

  it("orders calculator row feedback by severity: error, then warning, then pending", () => {
    const { room, data, result } = calculatorFixture();
    const windowId = room.windows[0].id;
    const issue = (severity: QuoteIssue["severity"], detail: string): QuoteIssue => ({
      severity,
      kind: severity === "warning" ? "mesh_draw_rule" : "missing_width",
      roomId: room.id,
      windowId,
      message: `Living Room · Window 1: ${detail}`,
    });
    const renderWith = (issues: QuoteIssue[]) => clean(renderToStaticMarkup(
      <RoomCard
        room={room}
        data={data}
        tab="mesh"
        issues={issues}
        items={result.items}
        onChange={() => undefined}
        onRemove={() => undefined}
      />,
    ));

    const warningFirst = renderWith([
      issue("pending", "pending detail"),
      issue("warning", "warning detail"),
    ]);
    expect(warningFirst).toContain("warning detail");
    expect(warningFirst).not.toContain("pending detail");

    const errorFirst = renderWith([
      issue("warning", "warning detail"),
      issue("error", "error detail"),
    ]);
    expect(errorFirst).toContain("error detail");
    expect(errorFirst).not.toContain("warning detail");
  });

  it("keeps installer-facing room summaries free of surcharge and internal rule notices while retaining vendor-decides", () => {
    const panel: MeshPanelSummary = {
      id: "panel-1",
      position: 0,
      category_name: "MaxGuard",
      colour_name: "White",
      width_cm: 800,
      height_cm: 100,
      has_window: true,
      has_inset_horizontal: false,
      has_inset_vertical: false,
      draw: "Double",
      system: null,
      system_vendor_decides: true,
      opening_type: "window",
      is_l_shape: false,
      rule_notices: ["Beyond MaxGuard's priced range — confirm with the vendor."],
      trackCm: null,
      dropCm: null,
      split_left_cm: null,
      split_right_cm: null,
      notes: null,
    };
    const html = clean(renderToStaticMarkup(
      <MeshRoomSummaryCard
        label="Balcony"
        type="Balcony"
        panels={[panel]}
        photos={[]}
        showRuleNotices={false}
      />,
    ));
    expect(html).toContain("Track system: decided by vendor");
    expect(html).not.toContain("Surcharge +");
    expect(html).not.toContain("Beyond MaxGuard");
  });
});
