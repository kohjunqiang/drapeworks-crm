import { describe, expect, it } from "vitest";
import { calculatorDefaults, newCalculatorWindow, type CalculatorValues, type CalculatorWindow } from "@/lib/validation/pricing-calculator";
import { computeQuote, type CalcAssumptions } from "./calculator";
import { computeMeshQuote, type MeshPriceBook } from "./mesh-calculator";
import { CURTAIN_RATE_KEYS, type CurtainRates } from "./curtain-package-rules";
import { changeCovering, finalQuoteMetrics, newWorksheet, quickQuote, type QuickQuoteData } from "./quick-quote";
import { createQuickQuoteDraftStore } from "./quick-quote-draft";

const assumptions: CalcAssumptions = {
  fxSgdToRmb: 53000, gstBps: 900, otherCostBps: 1000, groupbuyDiscountBps: 1500, bundleDiscountBps: 2000, styleMultiplier: 20000,
  handymanSingleSgdCents: 6000, handymanDoubleSgdCents: 10000, handymanBlindsSgdCents: 8000,
  seaFreightRmbCentsPerM3: 40000, airFreightRateBps: 6000, airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 140000, meshAirFreightCapRmbCents: 400000, trackCostRmbCentsPerM: 2500,
};
const meshRule = (
  name: string,
  dynamicEnabled: boolean,
  singleDrawMaxCm: number | null,
  doubleDrawMaxCm: number | null,
  overLimitAction: "block" | "warn",
  allowsSlidingDoor: boolean,
  allowsLShape: boolean,
): MeshPriceBook["rules"][string] => ({
  name,
  doubleDrawDynamicEnabled: dynamicEnabled,
  doubleDrawMinSurchargeBps: 1000,
  doubleDrawMarginStepBps: 100,
  singleDrawMaxCm,
  doubleDrawMaxCm,
  overLimitAction,
  allowsSlidingDoor,
  allowsLShape,
});

const data: QuickQuoteData = {
  options: [{ id: "day", name: "Essential", category: "Day", productLine: "curtain", costRmbCents: 2500, saleSgdCents: 6000 },
    { id: "blind", name: "Roller", category: null, productLine: "blind", costRmbCents: 5000, saleSgdCents: 15000 }],
  config: { assumptions, curtainRates: Object.fromEntries(CURTAIN_RATE_KEYS.map((key) => [key, 5000])) as CurtainRates,
    minMarginBps: 3500, minMarginCarousellBps: 3000, addonCatalogue: [] },
  packages: [{ id: "11111111-1111-4111-8111-111111111111", name: "Single-room day package", propertyTierId: "tier", propertyTierLabel: "1 room", roomSetCount: 1,
    packageType: "single", baseTier: "essential", priceSgd: "800.00", tier2UpgradeSgd: "100.00", roomTier2UpgradeSgd: "100.00", roomTier2DowngradeSgd: "100.00", isActive: true }],
  combos: [], mesh: {
    assumptions: { ...assumptions, handymanMeshSgdCents: 6000 }, minMarginBps: 3500, minMarginCarousellBps: 3000,
    categories: [{ id: "air", name: "AirGuard", selectable: true }, { id: "max", name: "MaxGuard", selectable: true }, { id: "home", name: "HomeGuard", selectable: true }],
    colours: [{ id: "black", name: "Black", selectable: true }],
    book: {
      rules: {
        air: meshRule("AirGuard", false, 150, 300, "block", false, false),
        max: meshRule("MaxGuard", true, 300, 600, "warn", true, true),
        home: meshRule("HomeGuard", true, 300, 600, "block", true, true),
      },
      rates: { air: { costRmbCentsPerSqm: 17800, saleSgdCentsPerSqm: 20000, minimumOrderSgdCents: 55000 }, max: { costRmbCentsPerSqm: 37800, saleSgdCentsPerSqm: 30000, minimumOrderSgdCents: 65000 }, home: { costRmbCentsPerSqm: 23800, saleSgdCentsPerSqm: 24000, minimumOrderSgdCents: 60000 } },
      colours: { black: { costRmbCents: null, saleSgdCents: null } },
      costBasis: { fxSgdToRmb: 53000, gstBps: 900, otherCostBps: 1000, handymanMeshSgdCents: 6000 },
      bands: [{ maxWidthCm: 380, singleSystem: "55", doubleSystem: "55" }, { maxWidthCm: 760, singleSystem: null, doubleSystem: "80" }],
      doubleSurcharges: { "55": { costRmbCents: 1000 } }, minimumAreas: { "air:55": 10000, "max:55": 20000, "home:55": 10000 } },
  },
};
const meshWindow = (patch: Partial<CalculatorWindow> = {}): CalculatorWindow => ({ ...newCalculatorWindow("mesh", "mesh"), active: true, width: "100", height: "150", meshCategoryId: "air", meshColourId: "black", meshDraw: "Single Left", ...patch });
const curtainWindow = (): CalculatorWindow => ({ ...newCalculatorWindow("curtain", "day"), width: "300", dayId: "day", active: true });
const input = (...windows: CalculatorWindow[]): CalculatorValues => ({ ...calculatorDefaults, rooms: [{ id: "living", label: "Living Room", windows }] });

describe("mesh and mixed worksheet quotes", () => {
  it("matches the existing mesh engine exactly, including area, cost, freight, minimum and promotion", () => {
    const values = input(meshWindow({ width: "113.25", height: "157.5" })); values.discount = "7.25"; values.extraInstallation = "18.30";
    const result = quickQuote(values, data);
    expect(result.complete).toBe(true);
    expect(result.quote).toEqual(computeMeshQuote(result.panels, data.mesh!.book, data.mesh!.assumptions, "air", 1830, 725));
    expect(result.items[0].subtotalCents).toBe(36000); // 1.7836875 rounds up to 1.8 m²
    expect(result.quote.minimumOrderSgdCents).toBe(55000);
  });
  it("does not apply the curtain minimum to pure mesh categories without a minimum", () => {
    const config = structuredClone(data); config.mesh!.book.rates.air.minimumOrderSgdCents = 0;
    expect(quickQuote(input(meshWindow()), config).quote.saleSgdCents).toBe(30000);
  });
  it("charges a double on measured customer area and still installs one panel", () => {
    const result = quickQuote(input(meshWindow({ height: "100", meshDraw: "Double" })), data);
    expect(result.items[0].subtotalCents).toBe(20000); // measured 1.0 m²; vendor floor and hardware are cost-side only
    expect(result.meshInstallCount).toBe(1); expect(result.quote.automaticInstallSgdCents).toBe(6000);
    const two = quickQuote(input(meshWindow(), meshWindow({ id: "second" })), data);
    expect(two.meshInstallCount).toBe(2); expect(two.quote.automaticInstallSgdCents).toBe(12000);
  });

  it("A14: prices HomeGuard 300×100 double at its dynamic surcharge without a hardware warning", () => {
    const result = quickQuote(input(meshWindow({ width: "300", height: "100", meshCategoryId: "home", meshDraw: "Double" })), data);
    expect(result.items[0].subtotalCents).toBe(80000);
    expect(result.items[0].meshSurchargeBps).toBeCloseTo((8000 / 72000) * 10000, 6);
    expect(result.items[0].meshSurchargeCents).toBe(8000);
    expect(result.issues.some((issue) => issue.message === "Double-draw hardware has no cost configured.")).toBe(false);
    expect(result.complete).toBe(true);
  });
  it("no installation removes only the panel handyman charge", () => {
    const before = quickQuote(input(meshWindow()), data); const after = quickQuote(input(meshWindow({ noInstallation: true })), data);
    expect(after.quote.netCostSgdCents).toBe(before.quote.netCostSgdCents - 6000);
    expect(after.quote.cogsRmbCents).toBe(before.quote.cogsRmbCents);
    expect(after.quote.saleSgdCents).toBe(before.quote.saleSgdCents);
    expect(after.meshInstallCount).toBe(0);
  });
  it("combines raw costs and applies freight, rounding, extra installation and highest minimum only once", () => {
    const values = input(curtainWindow(), meshWindow()); values.extraInstallation = "12.34"; values.discount = "10";
    const result = quickQuote(values, data);
    // Curtain: 3m * multiplier2 * RMB25 + track3m * RMB25. Mesh1.5m² * RMB178.
    const cogs = 15000 + 7500 + 26700;
    const gross = cogs + 50000 + Math.round(cogs * .1) + Math.round(cogs * .09);
    expect(result.complete).toBe(true);
    expect(result.quote.cogsRmbCents).toBe(cogs);
    expect(result.quote.freightRmbCents).toBe(50000);
    expect(result.quote.grossCostSgdCents).toBe(Math.round(gross * 10000 / 53000));
    expect(result.quote.automaticInstallSgdCents).toBe(12000);
    expect(result.quote.transportExtrasSgdCents).toBe(1234);
    expect(result.quote.minimumOrderSgdCents).toBe(55000);
    expect(result.quote.saleSgdCents).toBe(55000); expect(result.quote.discountedSaleSgdCents).toBe(55000);
  });
  it("computes Bundle on a mixed curtain and mesh total after the manual discount", () => {
    const values = input(curtainWindow(), meshWindow({ width: "200", meshCategoryId: "home" }));
    values.discount = "10";
    const result = quickQuote(values, data);
    expect(result.complete).toBe(true);
    expect(result.quote.saleSgdCents).toBe(90000);
    expect(result.quote.discountedSaleSgdCents).toBe(81000);
    expect(result.quote.groupbuySgdCents).toBe(68850);
    expect(result.quote.bundleSgdCents).toBe(64800);
  });
  it("retains curtain engine results without mesh, and blind height changes area pricing", () => {
    const result = quickQuote(input(curtainWindow()), data);
    expect(result.quote).toEqual(computeQuote(result.windows, assumptions));
    const blind = { ...newCalculatorWindow("blind", "blind"), width: "200", height: "100", blindId: "blind" };
    expect(quickQuote(input({ ...blind, height: "300" }), data).items[0].subtotalCents).toBe(quickQuote(input(blind), data).items[0].subtotalCents! * 3);
    expect(quickQuote(input({ ...blind, height: "" }), data).complete).toBe(false);
    expect(quickQuote(input({ ...blind, height: "bad" }), data).complete).toBe(false);
  });
  it("prices mesh beside a curtain package without adding package rooms or another groupbuy discount", () => {
    const values = input(curtainWindow()); values.packageId = "11111111-1111-4111-8111-111111111111"; values.singleLayer = "day";
    const before = quickQuote(values, data);
    values.rooms.push({ id: "study", label: "Study", windows: [meshWindow()] });
    const result = quickQuote(values, data);
    expect(before.complete).toBe(true); expect(result.complete).toBe(true);
    expect(result.quote.saleSgdCents).toBe(before.quote.saleSgdCents + 30000);
    expect(result.quote.groupbuySgdCents).toBe(result.quote.discountedSaleSgdCents);
    expect(result.quote.bundleSgdCents).toBe(result.quote.discountedSaleSgdCents);
    expect(result.quote.packageLines).toEqual(before.quote.packageLines);
  });
  it.each(["width", "height", "meshCategoryId", "meshColourId", "meshDraw"] as const)("keeps missing %s neutral, withholds totals, and retains a manual override", (key) => {
    const result = quickQuote(input(meshWindow({ [key]: "" })), data);
    expect(result.complete).toBe(false); expect(result.issues.some((issue) => issue.severity === "pending")).toBe(true);
    expect(finalQuoteMetrics(result.quote.discountedSaleSgdCents, result.quote.netCostSgdCents, "987", result.complete)).toMatchObject({ cents: 98700, margin: null });
    const restored = quickQuote(input(meshWindow()), data);
    expect(finalQuoteMetrics(restored.quote.discountedSaleSgdCents, restored.quote.netCostSgdCents, "987", restored.complete).margin).not.toBeNull();
  });
  it.each([{ width: "0" }, { height: "-1" }, { width: "10.001" }, { meshCategoryId: "stale" }, { meshColourId: "stale" }, { width: "500", meshDraw: "Single Left" as const }, { width: "761", meshDraw: "Double" as const }])("blocks invalid/unavailable/unbuildable mesh %j", (patch) => {
    const result = quickQuote(input(meshWindow(patch)), data);
    expect(result.complete).toBe(false); expect(result.issues.some((issue) => issue.severity === "error")).toBe(true);
    expect(result.items[0].subtotalCents).toBeNull();
  });
  it("detects missing category and charged colour costs without rejecting free standard colours or double hardware", () => {
    expect(quickQuote(input(meshWindow()), data).complete).toBe(true);
    const category = structuredClone(data); category.mesh!.book.rates.air.costRmbCentsPerSqm = null;
    const colour = structuredClone(data); colour.mesh!.book.colours.black.saleSgdCents = 500;
    for (const config of [category, colour]) {
      const result = quickQuote(input(meshWindow({ meshDraw: "Double" })), config);
      expect(result.issues.some((issue) => issue.kind === "missing_cost")).toBe(true);
      expect(result.complete).toBe(false);
    }
    const hardware = structuredClone(data); hardware.mesh!.book.doubleSurcharges["55"].costRmbCents = null;
    const result = quickQuote(input(meshWindow({ meshDraw: "Double" })), hardware);
    expect(result.issues.some((issue) => issue.kind === "missing_cost")).toBe(false);
  });
  it("turns an AirGuard sliding-door row into a blocking mesh draw-rule error", () => {
    const result = quickQuote(input(meshWindow({ meshSlidingDoor: true })), data);
    expect(result.complete).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "mesh_draw_rule",
        severity: "error",
        message: expect.stringContaining("AirGuard can't be used for a sliding door."),
      }),
    ]));
    expect(result.items[0].subtotalCents).toBeNull();
  });

  it("keeps a MaxGuard 650 cm double as warnings only, so its total still shows", () => {
    const result = quickQuote(input(meshWindow({
      meshCategoryId: "max",
      width: "650",
      meshDraw: "Double",
    })), data);
    expect(result.complete).toBe(true);
    expect(result.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(result.issues.filter((issue) => issue.kind === "mesh_draw_rule" && issue.severity === "warning").length).toBeGreaterThanOrEqual(2);
    expect(result.issues.some((issue) => issue.message.includes("priced at the normal rate"))).toBe(true);
    expect(result.items[0].subtotalCents).not.toBeNull();
    expect(result.quote.saleSgdCents).toBeGreaterThan(0);
  });

  it("turns a MaxGuard panel beyond the track-system bands into a vendor warning, not an unbuildable error", () => {
    const result = quickQuote(input(meshWindow({
      meshCategoryId: "max",
      width: "800",
      meshDraw: "Double",
    })), data);
    expect(result.complete).toBe(true);
    expect(result.issues.some((issue) => issue.kind === "unbuildable_mesh")).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "mesh_draw_rule",
        severity: "warning",
        message: expect.stringContaining("Track system to be decided by vendor"),
      }),
    ]));
  });

  it("keeps AirGuard and HomeGuard beyond the track-system bands blocked", () => {
    for (const meshCategoryId of ["air", "home"]) {
      const result = quickQuote(input(meshWindow({
        meshCategoryId,
        width: "800",
        meshDraw: "Double",
      })), data);
      expect(result.complete).toBe(false);
      expect(result.issues.some((issue) => issue.kind === "unbuildable_mesh" && issue.severity === "error")).toBe(true);
    }
  });

  it("ignores untouched preset rows around mesh and clears incompatible selections when type changes", () => {
    const values = newWorksheet(data.options); values.rooms[0].windows = [meshWindow()];
    expect(quickQuote(values, data)).toMatchObject({ roomCount: 1, coveringCount: 1, complete: true });
    expect(changeCovering(meshWindow(), "blind")).toMatchObject({ meshCategoryId: "", meshColourId: "", meshDraw: "", addonIds: [], comboId: "" });
  });
  it("does not let hidden sliding-door or L-shape flags reappear when a row leaves mesh and returns", () => {
    const mesh = meshWindow({ meshSlidingDoor: true, meshLShape: true });
    const blind = changeCovering(mesh, "blind", data.options, data.mesh!.colours);
    expect(blind).toMatchObject({ meshSlidingDoor: false, meshLShape: false });
    expect(changeCovering(blind, "mesh", data.options, data.mesh!.colours)).toMatchObject({ meshSlidingDoor: false, meshLShape: false });
  });
  it("normalizes legacy tab drafts without losing values or activity, and round-trips mesh drafts", () => {
    const store = createQuickQuoteDraftStore(); const values = input(curtainWindow());
    const legacy = values.rooms[0].windows[0] as Partial<CalculatorWindow>;
    delete legacy.meshCategoryId; delete legacy.meshColourId; delete legacy.meshDraw;
    delete legacy.meshSlidingDoor; delete legacy.meshLShape;
    store.write("a", { values, override: "987" });
    const restored = store.read("a")!;
    expect(restored.values.rooms[0].windows[0]).toMatchObject({ width: "300", dayId: "day", active: true, meshCategoryId: "", meshColourId: "", meshDraw: "", meshSlidingDoor: false, meshLShape: false });
    expect(restored.override).toBe("987");
    store.write("a", { values: input(meshWindow()), override: "" });
    expect(store.read("a")).toEqual({ values: input(meshWindow()), override: "" });
  });
});


it("installation room lines sum exactly across curtains, blinds, mesh, double panels and exclusions", () => {
  const values = input(curtainWindow(), meshWindow({ meshDraw: "Double" }), { ...newCalculatorWindow("blind", "blind"), width: "200", height: "180", blindId: "blind", noInstallation: true });
  values.rooms.push({ id: "second", label: "Same name", windows: [meshWindow({ id: "mesh-2" })] });
  const result = quickQuote(values, data);
  expect(result.complete).toBe(true);
  expect(result.installationRooms.reduce((sum, room) => sum + room.totalCents, 0)).toBe(result.quote.automaticInstallSgdCents);
  expect(result.installationRooms[0].lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "mesh", quantity: 1, rateCents: 6000, totalCents: 6000 }),
    expect.objectContaining({ id: "blind", quantity: 0, rateCents: 8000, totalCents: 0, excluded: true }),
  ]));
});

it("prices mesh height above 10 metres while retaining system width restrictions", () => {
  const result = quickQuote(input(meshWindow({ height: "1000.01" })), data);
  expect(result.complete).toBe(true);
  expect(result.panels[0].heightCm).toBe(1000.01);
  expect(result.quote).toEqual(computeMeshQuote(result.panels, data.mesh!.book, data.mesh!.assumptions, "air"));
  expect(Number.isFinite(result.quote.saleSgdCents)).toBe(true);
  expect(quickQuote(input(meshWindow({ width: "1001", height: "1000.01" })), data).complete).toBe(false);
});
