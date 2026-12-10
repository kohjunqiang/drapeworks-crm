import type { ActiveCombo } from "@/lib/db/combos";
import type { CurtainPackageRow } from "@/lib/db/product-pricing-settings";
import { resolveWindowAddons, toCalcAddons } from "@/lib/orders/window-addons";
import { newCalculatorWindow, pricingCalculatorSchema, calculatorDefaults, type CalculatorRoom, type CalculatorValues, type CalculatorWindow } from "@/lib/validation/pricing-calculator";
import { applyCurtainPackageResult, curtainQuoteTotals, finaliseQuote, computeQuote, marginBps, installFor, windowQuote, type CalcWindow } from "./calculator";
import { makePackageContext } from "./curtain-package-rules";
import type { CalcConfig, MeshCalcConfig, MeshCatalogueOption } from "./order-quote";

import { computeMeshQuote, isMeasured, meshDoubleDrawSurcharge, meshInstallUnits, meshQuoteTotals, panelQuote, type MeshPanel } from "./mesh-calculator";
import { checkMeshPanelRules } from "@/lib/orders/mesh-draw-rules";
import { meshVendorDecidesMessage, resolveMeshSystem } from "@/lib/orders/mesh-system";
import { CURTAINS_AND_BLINDS_ORDER_MINIMUM_SGD_CENTS } from "./order-minimums";

export type QuickQuoteOption = {
  id: string; name: string; category: "Day" | "Night" | null; productLine: "curtain" | "blind";
  costRmbCents: number | null; saleSgdCents: number;
};
export type QuickQuoteData = { options: QuickQuoteOption[]; config: CalcConfig; packages: CurtainPackageRow[]; combos: ActiveCombo[]; mesh?: MeshCalcConfig | null };
export type QuoteIssue = {
  roomId?: string; windowId?: string; message: string;
  severity: "pending" | "error" | "warning";
  kind: "empty_rooms" | "missing_covering" | "missing_width" | "missing_height" | "unbuildable_mesh" | "mesh_draw_rule" | "missing_selection" | "invalid_measurement" | "missing_cost" | "unavailable_selection" | "invalid_discount" | "invalid_installation" | "package_pricing";
};

/** Only clear Essential labels in the required curtain category are defaults.
 * Multiple eligible series remain unselected rather than choosing arbitrarily. */
export function essentialOptionId(options: readonly QuickQuoteOption[], category: "Day" | "Night"): string {
  const matches = options.filter((option) => {
    const name = /^essential(?:\s*\((day|night)\))?$/i.exec(option.name.trim());
    return option.productLine === "curtain" && option.category === category && name !== null &&
      (!name[1] || name[1].toLowerCase() === category.toLowerCase()) &&
      Number.isFinite(option.saleSgdCents) && option.saleSgdCents >= 0;
  });
  return matches.length === 1 ? matches[0].id : "";
}
const usesDay = (covering: CalculatorWindow["covering"]) => covering === "day" || covering === "both";
const usesNight = (covering: CalculatorWindow["covering"]) => covering === "night" || covering === "both";

/** Used by both Add room and Add another covering. Dimensions stay blank. */
export function newQuickQuoteWindow(id: string, options: readonly QuickQuoteOption[], covering: CalculatorWindow["covering"] = "both", colours: readonly MeshCatalogueOption[] = []): CalculatorWindow {
  const window = newCalculatorWindow(id, covering);
  return { ...window, ...(covering === "mesh" ? meshDefaults(colours) : {}),
    dayId: usesDay(covering) ? essentialOptionId(options, "Day") : "",
    nightId: usesNight(covering) ? essentialOptionId(options, "Night") : "" };
}

export const PRESET_ROOMS = ["Living Room", "Master Bedroom", "Bedroom 1", "Bedroom 2", "Bedroom 3", "Master Toilet", "Common Toilet", "Kitchen", "Study Room", "Balcony", "Service Yard"];
export function newWorksheet(options: readonly QuickQuoteOption[]): CalculatorValues {
  return { ...calculatorDefaults, rooms: PRESET_ROOMS.map((label, index) => ({
    id: `preset-${index}`, label, preset: true,
    windows: [{ ...newQuickQuoteWindow(`preset-${index}-window`, options, label.includes("Toilet") ? "blind" : "both"), active: false }],
  })) };
}
export function editWorksheetWindow(window: CalculatorWindow, patch: Partial<CalculatorWindow>): CalculatorWindow {
  return { ...window, ...patch, active: true };
}
export function clearWorksheetRoom(room: CalculatorRoom, options: readonly QuickQuoteOption[]): CalculatorRoom {
  return { ...room, windows: [{ ...newQuickQuoteWindow(`${room.id}-window`, options, (room.preset ? ["preset-5", "preset-6"].includes(room.id) : room.label.includes("Toilet")) ? "blind" : "both"), active: false }] };
}
// Missing flags are legacy drafts: their existing coverings remain included.
export function activeCalculatorRooms(values: CalculatorValues): CalculatorRoom[] {
  return values.rooms.map((room) => ({ ...room, windows: room.windows.filter((window) => window.active !== false) }))
    .filter((room) => room.windows.length > 0 || (!room.preset && room.windows.length === 0));
}

/** Exact decimal parsing: reject partial junk, exponents and fractions of a cent. */
export function decimalCents(raw: string): number | null {
  if (!/^\d+(?:\.\d{0,2})?$/.test(raw.trim())) return null;
  const [whole, fraction = ""] = raw.trim().split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents <= 2147483647 ? cents : null;
}
export function measurement(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
export function meshMeasurement(raw: string): number | null {
  const hundredths = decimalCents(raw);
  return hundredths !== null && hundredths > 0 ? hundredths / 100 : null;
}
export function meshDefaults(colours: readonly MeshCatalogueOption[]) {
  const selectable = colours.filter((colour) => colour.selectable);
  return { meshColourId: (selectable.find((colour) => colour.name.trim().toLowerCase() === "black") ?? selectable[0])?.id ?? "", meshDraw: "Single Left" as const };
}
export function changeCovering(window: CalculatorWindow, covering: CalculatorWindow["covering"], options: readonly QuickQuoteOption[] = [], colours: readonly MeshCatalogueOption[] = []): CalculatorWindow {
  return { ...window, covering, addonIds: [], comboId: "",
    dayId: usesDay(covering) ? window.dayId || (!usesDay(window.covering) ? essentialOptionId(options, "Day") : "") : "",
    nightId: usesNight(covering) ? window.nightId || (!usesNight(window.covering) ? essentialOptionId(options, "Night") : "") : "",
    blindId: covering === "blind" ? window.blindId : "",
    meshCategoryId: covering === "mesh" ? window.meshCategoryId ?? "" : "",
    meshColourId: covering === "mesh" ? (window.covering === "mesh" ? window.meshColourId ?? "" : meshDefaults(colours).meshColourId) : "",
    meshDraw: covering === "mesh" ? (window.covering === "mesh" ? window.meshDraw ?? "" : "Single Left") : "",
    meshSlidingDoor: covering === "mesh" && window.covering === "mesh" ? window.meshSlidingDoor === true : false,
    meshLShape: covering === "mesh" && window.covering === "mesh" ? window.meshLShape === true : false };
}
export function finalQuoteMetrics(calculatedCents: number, netCostCents: number, override: string | null, complete: boolean) {
  const cents = override === null ? calculatedCents : decimalCents(override);
  const valid = cents !== null && cents > 0;
  return { cents, valid, profitCents: complete && valid ? cents - netCostCents : null,
    margin: complete && valid ? marginBps(netCostCents, cents) : null };
}

export function quickQuote(values: CalculatorValues, data: QuickQuoteData) {
  const issues: QuoteIssue[] = [];
  const shape = pricingCalculatorSchema.safeParse(values);
  if (!shape.success) throw new Error("Invalid calculator input shape");
  values = shape.data;
  const discountBps = decimalCents(values.discount);
  const extraCents = decimalCents(values.extraInstallation);
  if (discountBps === null || discountBps > 10000) issues.push({ severity: "error", kind: "invalid_discount", message: "Discount must be between 0 and 100%, with at most two decimal places." });
  if (extraCents === null) issues.push({ severity: "error", kind: "invalid_installation", message: "Additional installation must be a valid non-negative SGD amount." });
  const activeRooms = activeCalculatorRooms(values);
  if (!activeRooms.length) issues.push({ severity: "pending", kind: "empty_rooms", message: "Add a room to start your quote." });
  const panels: MeshPanel[] = [];
  const meshInputs: CalculatorWindow[] = [];
  const curtainInputs: CalculatorWindow[] = [];
  const windows: CalcWindow[] = activeRooms.flatMap((room, roomIndex) => {
    if (!room.windows.length) issues.push({ severity: "pending", kind: "missing_covering", roomId: room.id, message: `${room.label}: Add a covering to calculate.` });
    return room.windows.map<CalcWindow | null>((window, index) => {
      const originalIndex = values.rooms.find((original) => original.id === room.id)?.windows.findIndex((original) => original.id === window.id) ?? index;
      const at = `${room.label || `Room ${roomIndex + 1}`} · Window ${originalIndex + 1}`;
      const issue = (kind: QuoteIssue["kind"], message: string, severity: QuoteIssue["severity"] = "error") => issues.push({ severity, kind, roomId: room.id, windowId: window.id, message: `${at}: ${message}` });
      const isMesh = window.covering === "mesh";
      const measure = isMesh ? meshMeasurement : measurement;
      const widthCm = measure(window.width);
      const heightCm = measure(window.height);
      if (window.width.trim() === "") issue("missing_width", "Enter width to calculate.", "pending");
      else if (widthCm === null) issue("invalid_measurement", isMesh ? "Enter a width above 0 cm, with up to two decimals." : "Enter a width in positive whole centimetres.");
      if (window.covering === "blind" && window.height.trim() === "") issue("missing_height", "Enter height to calculate the blind area.", "pending");
      // Curtain height is optional; blinds and mesh require both dimensions.
      if (window.height.trim() !== "" && heightCm === null) issue("invalid_measurement", isMesh ? "Enter a height above 0 cm, with up to two decimals." : "Height must be in positive whole centimetres.");
      if (isMesh) {
        if (window.height.trim() === "") issue("missing_height", "Enter height to calculate mesh.", "pending");
        const mesh = data.mesh;
        const category = mesh?.categories.find((category) => category.id === window.meshCategoryId && category.selectable);
        const rate = category ? mesh?.book.rates[category.id] : undefined;
        if (!window.meshCategoryId) issue("missing_selection", "Select a mesh category to calculate.", "pending");
        else if (!category || rate?.saleSgdCentsPerSqm == null) issue("unavailable_selection", "Selected mesh category is unavailable or unpriced.");
        else if (rate.costRmbCentsPerSqm == null) issue("missing_cost", `${category.name} has no cost configured; margin is unavailable.`);
        const colour = mesh?.colours.find((colour) => colour.id === window.meshColourId && colour.selectable);
        if (!window.meshColourId) issue("missing_selection", "Select a mesh colour to calculate.", "pending");
        else if (!colour || !mesh?.book.colours[colour.id]) issue("unavailable_selection", "Selected mesh colour is unavailable.");
        else {
          const surcharge = mesh.book.colours[colour.id];
          // Both nulls mean the catalogue's standard, zero-surcharge colour.
          if (surcharge.costRmbCents == null && (surcharge.saleSgdCents ?? 0) > 0) issue("missing_cost", `${colour.name} has no surcharge cost configured.`);
        }
        if (!window.meshDraw) issue("missing_selection", "Select a mesh draw to calculate.", "pending");
        const categoryRules = window.meshCategoryId ? mesh?.book.rules[window.meshCategoryId] : undefined;
        for (const ruleIssue of checkMeshPanelRules({
          categoryId: window.meshCategoryId || null,
          widthCm,
          draw: window.meshDraw || null,
          openingType: window.meshSlidingDoor ? "sliding_door" : "window",
          isLShape: window.meshLShape,
          exempt: false,
        }, mesh?.book.rules ?? {})) {
          issue("mesh_draw_rule", ruleIssue.message, ruleIssue.level === "block" ? "error" : "warning");
        }
        const system = resolveMeshSystem(
          { widthCm, draw: window.meshDraw || undefined },
          mesh?.book.bands ?? [],
          categoryRules?.overLimitAction ?? "block",
        );
        if (system.status === "not-possible") issue("unbuildable_mesh", "This width and draw cannot be built. Change the width or draw.");
        else if (system.status === "vendor-decides") {
          issue("mesh_draw_rule", meshVendorDecidesMessage(categoryRules?.name ?? "This category", system), "warning");
        }
        if (!mesh) issue("unavailable_selection", "Mesh pricing is unavailable.");
        panels.push({ roomIndex, roomLabel: room.label, itemLabel: `Panel ${originalIndex + 1}`, itemDetail: category?.name,
          categoryId: window.meshCategoryId || null, colourId: window.meshColourId || null, widthCm, heightCm,
          draw: window.meshDraw || null, noInstallation: window.noInstallation });
        meshInputs.push(window);
        return null;
      }
      curtainInputs.push(window);
      const price = (id: string, kind: "day" | "night" | "blind") => {
        if (!id) { issue("missing_selection", `Select ${kind === "blind" ? "blind type" : `${kind} fabric`} to calculate.`, "pending"); return null; }
        const option = data.options.find((p) => p.id === id && (kind === "blind" ? p.productLine === "blind" : p.productLine === "curtain" && p.category === (kind === "day" ? "Day" : "Night")));
        if (!option) { issue("unavailable_selection", `Selected ${kind === "blind" ? "blind" : `${kind} fabric`} is unavailable; select a priced ${kind === "blind" ? "blind" : `${kind} fabric`}.`); return null; }
        if (option.costRmbCents === null) issue("missing_cost", `${option.name} has no cost configured; margin is unavailable.`);
        return { costRmbCents: option.costRmbCents, saleSgdCents: option.saleSgdCents, label: option.name };
      };
      const covering = window.covering === "blind" ? "blind" : "curtain";
      const resolved = resolveWindowAddons(covering, widthCm, window.addonIds, [], data.config.addonCatalogue);
      for (const addon of resolved.filter((a) => a.selected)) if (addon.costRmbCents === null) issue("missing_cost", `${addon.label} has no cost configured; margin is unavailable.`);
      const combo = data.combos.find((c) => c.id === window.comboId);
      if (window.comboId && !combo && covering === "curtain") issue("unavailable_selection", "Selected combo is unavailable.");
      const common = { roomIndex, roomLabel: room.label, widthCm, noInstallation: window.noInstallation, covering,
        addons: toCalcAddons(resolved) } as const;
      return covering === "blind"
        ? { ...common, heightCm, blindPrice: price(window.blindId, "blind") }
        : { ...common, dayPrice: window.covering !== "night" ? price(window.dayId, "day") : null,
          nightPrice: window.covering !== "day" ? price(window.nightId, "night") : null,
          dayTrackRequired: window.dayTrack, nightTrackRequired: window.nightTrack, comboPriceSgdCents: combo?.priceSgdCents ?? null };
    }).filter((window): window is CalcWindow => window !== null);
  });
  const selectedPackage = data.packages.find((p) => p.id === values.packageId);
  let packageContext = null;
  if (values.packageId) {
    if (!selectedPackage) issues.push({ severity: "error", kind: "unavailable_selection", message: "Selected curtain package is unavailable. Choose another pricing basis." });
    else {
      try { packageContext = makePackageContext(selectedPackage, values.packageTier, values.singleLayer, data.config.curtainRates); }
      catch { issues.push({ severity: "error", kind: "package_pricing", message: "Package pricing is incomplete. Review its pricing settings." }); }
    }
  }
  let quote = computeQuote(windows, data.config.assumptions, values.freight, extraCents ?? 0,
    discountBps !== null && discountBps <= 10000 ? discountBps : 0, packageContext);
  if (panels.length && data.mesh) {
    const discount = discountBps !== null && discountBps <= 10000 ? discountBps : 0;
    if (!windows.length && !packageContext) {
      quote = computeMeshQuote(panels, data.mesh.book, { ...data.mesh.assumptions, ...data.config.assumptions }, values.freight, extraCents ?? 0, discount);
    } else {
      const curtain = curtainQuoteTotals(windows, data.config.assumptions, packageContext);
      const mesh = meshQuoteTotals(panels, data.mesh.book, data.mesh.assumptions);
      const curtainRooms = new Map([...new Set(windows.map((window) => window.roomIndex))].map((roomIndex, index) => [roomIndex, curtain.totals.cogsRooms[index]]));
      const meshRooms = new Map([...new Set(panels.map((panel) => panel.roomIndex))].map((roomIndex, index) => [roomIndex, mesh.totals.cogsRooms[index]]));
      const cogsRooms = activeRooms.flatMap((room, roomIndex) => {
        const legs = [curtainRooms.get(roomIndex), meshRooms.get(roomIndex)].filter((leg) => leg !== undefined);
        return legs.length ? [{ label: room.label, rmbCents: legs.reduce((sum, leg) => sum + leg.rmbCents, 0), items: legs.flatMap((leg) => leg.items) }] : [];
      });
      const totals = {
        cogsRmbCents: curtain.totals.cogsRmbCents + mesh.totals.cogsRmbCents,
        cogsRooms,
        cogsExtras: curtain.totals.cogsExtras,
        freightBaseRmbCents: curtain.totals.freightBaseRmbCents + mesh.totals.freightBaseRmbCents,
        meshFreightBaseRmbCents: mesh.totals.meshFreightBaseRmbCents ?? 0,
        saleSgdCents: curtain.totals.saleSgdCents + mesh.totals.saleSgdCents,
        installSgdCents: curtain.totals.installSgdCents + mesh.totals.installSgdCents,
      };
      quote = applyCurtainPackageResult(finaliseQuote(totals, data.config.assumptions, values.freight, extraCents ?? 0, discount,
        Math.max(windows.length ? CURTAINS_AND_BLINDS_ORDER_MINIMUM_SGD_CENTS : 0, mesh.minimumOrderSgdCents)), curtain.packageQuote);
    }
  }
  // Package diagnostics depend on complete room inputs. Do not turn a blank
  // width/selection into a second, red engine warning while entry is pending.
  if (!issues.some((issue) => issue.severity === "pending")) {
    for (const message of quote.pricingIssues ?? []) issues.push({ severity: "error", kind: "package_pricing", message });
  }
  const activeInputs = curtainInputs;
  const suppressesSubtotal = (windowId: string) =>
    issues.some(
      (issue) => issue.windowId === windowId && issue.severity !== "warning",
    );
  const items = windows.map((window, index) => ({
    windowId: activeInputs[index].id,
    includedInPackage: packageContext !== null && window.covering === "curtain",
    meshSurchargeBps: 0,
    meshSurchargeCents: 0,
    subtotalCents: suppressesSubtotal(activeInputs[index].id) ? null : windowQuote(window, data.config.assumptions).saleSgdCents,
  }));
  items.push(...panels.map((panel, index) => {
    const surcharge = data.mesh
      ? meshDoubleDrawSurcharge(panel, data.mesh.book)
      : { surchargeCents: 0, effectiveBps: 0 };
    return { windowId: meshInputs[index].id, includedInPackage: false,
      meshSurchargeBps: surcharge.effectiveBps,
      meshSurchargeCents: surcharge.surchargeCents,
      subtotalCents: !data.mesh || suppressesSubtotal(meshInputs[index].id) ? null : panelQuote(panel, data.mesh.book).saleSgdCents };
  }));
  const installationRooms = activeRooms.map((room) => {
    const lines = room.windows.map((input, index) => {
      const originalIndex = values.rooms.find((original) => original.id === room.id)?.windows.findIndex((window) => window.id === input.id) ?? index;
      const curtainIndex = curtainInputs.findIndex((window) => window.id === input.id);
      const meshIndex = meshInputs.findIndex((window) => window.id === input.id);
      const offering = curtainIndex >= 0 ? windowQuote(windows[curtainIndex], data.config.assumptions).offering : "none";
      const rateCents = meshIndex >= 0 ? data.mesh?.assumptions.handymanMeshSgdCents ?? 0 : installFor(offering, data.config.assumptions);
      const measured = meshIndex >= 0 ? isMeasured(panels[meshIndex]) : offering !== "none";
      const quantity = measured && !input.noInstallation ? 1 : 0;
      return { id: input.id, label: `Covering ${originalIndex + 1} · ${input.covering === "mesh" ? "Mesh panel" : input.covering === "blind" ? "Blind" : offering === "double" ? "Day & night curtains" : "Curtain"}`,
        quantity, rateCents, totalCents: quantity * rateCents, excluded: input.noInstallation };
    });
    return { id: room.id, label: room.label, lines, totalCents: lines.reduce((sum, line) => sum + line.totalCents, 0) };
  });
  return { installationRooms, meshInstallCount: meshInstallUnits(panels), panels, quote, issues, complete: !issues.some((issue) => issue.severity !== "warning"), windows, packageContext, items,
    roomCount: activeRooms.length, coveringCount: windows.length + panels.length };
}
