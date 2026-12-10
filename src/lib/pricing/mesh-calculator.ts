// Mesh pricing — the product-specific front end for window mesh panels.
//
// Where curtains price by width × a per-metre rate, mesh prices BY AREA. The
// customer is charged on the measured area, rounded UP to 0.1 m² per panel,
// × the category's per-m² rate. A double draw on a category enabled for it adds
// a per-window dynamic surcharge: at least the category's configured minimum,
// and more when the doubled supplier minimum means the double needs it to earn
// the configured margin step over the same window as a single. The colour's
// flat surcharge is added afterwards and is never included in that base. The
// vendor cost is a separate calculation: the same rounding over the area the
// vendor bills us (floored at the per-leaf minimum), plus colour and
// double-draw hardware costs. Everything downstream — freight, other cost,
// GST, RMB→SGD, install, the order discount, margin, groupbuy — is shared
// with curtains via finaliseQuote.
//
// Money is integer cents throughout (RMB cost cents, SGD sale cents), and rates
// are integer cents per m² (S$80.00/m² = 8000). Area is integer cm². Each side
// rounds money to the cent once per panel, so the printed lines sum to the total.
//
// See docs/specs/phase-11-mesh-product-line.md §6.

import type { MeshDrawRulesByCategory } from "@/lib/orders/mesh-draw-rules";
import {
  isDoubleDraw,
  resolveMeshSystem,
  type MeshSystemBand,
} from "@/lib/orders/mesh-system";
import type { MeshDraw } from "@/lib/validation/mesh";

import {
  finaliseQuote,
  groupIntoRooms,
  type BreakdownIdentity,
  type CalcAssumptions,
  type FreightMode,
  type QuoteResult,
  type QuoteTotals,
} from "./calculator";

// Mesh adds one assumption to the shared set. It's kept as an intersection
// rather than folded into CalcAssumptions so the curtain calculator has no
// knowledge of mesh install costs.
export type MeshCalcAssumptions = CalcAssumptions & {
  handymanMeshSgdCents: number;
};

// `BreakdownIdentity` adds the room it sits in and the category name to show
// beside it — presentation only, carried so the cost breakdown can list panels
// room by room. The price book is keyed by id and holds no names.
export type MeshPanel = BreakdownIdentity & {
  noInstallation?: boolean;
  categoryId: string | null;
  colourId: string | null;
  widthCm: number | null;
  heightCm: number | null;
  /**
   * Needed by pricing, not just by the factory sheet: a double draw carries a
   * roller and handle on each leaf, and that extra hardware is charged as a
   * per-panel surcharge on the system it resolves to.
   */
  draw: MeshDraw | null;
  /**
   * Manufacturing dimensions, when a set has been confirmed (Phase 13B). Cost
   * only — the sale side always uses widthCm/heightCm, which is the area the
   * customer was quoted on. The track system is NOT re-resolved from these:
   * the band picks hardware for the opening, not for the fabric being cut.
   */
  costWidthCm?: number | null;
  costHeightCm?: number | null;
};

export type MeshRate = {
  costRmbCentsPerSqm: number | null; // null = cost not configured (margin unreliable)
  saleSgdCentsPerSqm: number | null; // null = not yet priced
  /** Minimum for an order containing this category. */
  minimumOrderSgdCents?: number;
};

export type MeshColourSurcharge = {
  costRmbCents: number | null;
  saleSgdCents: number | null;
};

/** The cost-side assumptions needed to compare single- and double-draw margins. */
export type MeshCostBasis = {
  fxSgdToRmb: number;
  gstBps: number;
  otherCostBps: number;
  handymanMeshSgdCents: number;
};

// Plain records rather than Maps so the whole book crosses the server→client
// boundary as props, the same way CalcConfig does.
export type MeshPriceBook = {
  rates: Record<string, MeshRate>; // key: categoryId
  colours: Record<string, MeshColourSurcharge>;
  /**
   * Per-category draw rules, keyed by category id. Pricing reads the dynamic
   * double-draw settings; the enforcement surfaces use the whole map. The
   * loader includes inactive categories so existing orders keep their exact
   * rules and prices.
   */
  rules: MeshDrawRulesByCategory;
  /**
   * Cost-side assumptions, carried with the book so panelQuote and every
   * surcharge badge can answer from the same inputs without a second prop.
   */
  costBasis: MeshCostBasis;
  /**
   * The track-system matrix, carried here only because a double draw's
   * hardware cost and vendor minimum are keyed on the system a panel resolves
   * to. Pricing does not otherwise care which system gets built.
   */
  bands: MeshSystemBand[];
  /**
   * Per-panel double-draw hardware COST, keyed by lower-cased system name.
   * There is deliberately no sale half: the customer pays the dynamic
   * double-draw surcharge instead of the retired flat double-draw surcharge.
   */
  doubleSurcharges: Record<string, { costRmbCents: number | null }>;
  /**
   * Vendor minimum billable area PER LEAF in cm², keyed
   * `${categoryId}:${lower-cased system name}`. Absent = no minimum. Cost only:
   * the customer area is always the measured area.
   */
  minimumAreas: Record<string, number>;
};

/** Key for the minimum-area grid. */
export const minimumKey = (categoryId: string, system: string): string =>
  `${categoryId}:${system.trim().toLowerCase()}`;

/** 0.1 m² in cm². Mesh area is always billed up to the next tenth. */
const BILLABLE_AREA_STEP_CM2 = 1_000;

// ── the two predicates ───────────────────────────────────────────────────
//
// These are NOT the same and must not be collapsed into one. A measured panel
// whose category has no rate is warned but still installed — the handyman fits
// it whether or not an admin has priced that category. Defining install as "not
// warned" would make install cost silently change when someone edits a rate.

/** Governs INSTALL. Deliberately keyed off measurement alone. */
export function isMeasured(p: MeshPanel): boolean {
  return (
    !!p.categoryId &&
    p.widthCm != null &&
    p.widthCm > 0 &&
    p.heightCm != null &&
    p.heightCm > 0
  );
}

/** Governs WARNINGS. Requires a non-null sale rate — a category can be unpriced. */
export function isPriced(p: MeshPanel, book: MeshPriceBook): boolean {
  return rateFor(p, book)?.saleSgdCentsPerSqm != null;
}

export function panelAreaCm2(p: MeshPanel): number | null {
  if (p.widthCm == null || p.heightCm == null) return null;
  if (p.widthCm <= 0 || p.heightCm <= 0) return null;
  return p.widthCm * p.heightCm;
}

export function rateFor(p: MeshPanel, book: MeshPriceBook): MeshRate | null {
  if (!isMeasured(p)) return null;
  return book.rates[p.categoryId as string] ?? null;
}

export type MeshSaleArea = {
  /** What was measured. */
  actualCm2: number;
  /** What the customer is charged on: measured area rounded UP to 0.1 m². */
  billedCm2: number;
};

/**
 * The CUSTOMER area: measured width × height, rounded up to 0.1 m², with no
 * vendor minimum applied. Displays use the same helper as pricing so neither
 * re-implements the rounding inline.
 */
export function panelSaleArea(p: MeshPanel): MeshSaleArea | null {
  const actualCm2 = panelAreaCm2(p);
  if (actualCm2 == null) return null;
  return {
    actualCm2,
    billedCm2:
      Math.ceil(actualCm2 / BILLABLE_AREA_STEP_CM2) * BILLABLE_AREA_STEP_CM2,
  };
}

/**
 * The customer area charge before colour and before any double-draw surcharge.
 * Kept as one expression so panelQuote and the Surcharge badge cannot round or
 * scale the same money differently.
 */
function meshAreaSaleSgdCents(
  p: MeshPanel,
  book: MeshPriceBook,
): number | null {
  const rate = rateFor(p, book);
  const sale = panelSaleArea(p);
  if (!rate || sale == null) return null;
  const saleRate = rate.saleSgdCentsPerSqm ?? 0;
  // cm² × cents/m² needs the 10,000 cm²/m² denominator. `sale.billedCm2` is
  // already rounded, so this is the one money rounding on the sale side.
  return Math.round((sale.billedCm2 * saleRate) / 10_000);
}

const BIGINT_ZERO = BigInt(0);
const BIGINT_ONE = BigInt(1);
const BIGINT_TEN_THOUSAND = BigInt(10_000);

/** Exact integer ceiling division for positive operands. */
function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - BIGINT_ONE) / denominator;
}

/** RMB cents → landed SGD cents, using finaliseQuote's exact rounding sequence. */
function landedCostSgdCents(rmbCents: number, basis: MeshCostBasis): number {
  const other = Math.round((rmbCents * basis.otherCostBps) / 10_000);
  const gst = Math.round((rmbCents * basis.gstBps) / 10_000);
  return Math.round(((rmbCents + other + gst) * 10_000) / basis.fxSgdToRmb);
}

/**
 * The single-draw system used as the margin reference. Category width limits
 * deliberately do not apply here. When the opening is wider than every band
 * that has a single system, the reference is that widest single-capable band —
 * today System 80 — because the question is what the same opening would cost
 * as the strongest single the supplier lists, not whether we would sell it.
 */
function singleReferenceSystem(
  widthCm: number,
  book: MeshPriceBook,
): string | null {
  const resolved = resolveMeshSystem(
    { widthCm, draw: "Single Left" },
    book.bands,
  );
  if (resolved.status === "resolved") return resolved.system;

  const widestSingle = book.bands
    .filter((band) => band.singleSystem != null)
    .reduce<MeshSystemBand | null>(
      (widest, band) =>
        widest == null || band.maxWidthCm > widest.maxWidthCm ? band : widest,
      null,
    );
  return widestSingle && widthCm > widestSingle.maxWidthCm
    ? widestSingle.singleSystem
    : null;
}

/** Landed per-window costs behind the margin-protection half of the surcharge. */
function doubleDrawMarginCosts(
  p: MeshPanel,
  book: MeshPriceBook,
): { singleSgdCents: number; doubleSgdCents: number } | null {
  const rate = rateFor(p, book);
  const costRate = rate?.costRmbCentsPerSqm;
  const widthCm = p.widthCm;
  const measuredCm2 = panelAreaCm2(p);
  if (!p.categoryId || costRate == null || widthCm == null || measuredCm2 == null) {
    return null;
  }

  const doubleSystem = resolveMeshSystem(
    { widthCm, draw: p.draw ?? undefined },
    book.bands,
  );
  // Vendor-decides is deliberately not resolved: without a confirmed system
  // there is no trustworthy doubled minimum or hardware cost to protect.
  if (doubleSystem.status !== "resolved") return null;

  const singleSystem = singleReferenceSystem(widthCm, book);
  const singleMinimumCm2 = singleSystem
    ? book.minimumAreas[minimumKey(p.categoryId, singleSystem)] ?? 0
    : 0;
  const doubleMinimumPerLeafCm2 =
    book.minimumAreas[minimumKey(p.categoryId, doubleSystem.system)] ?? 0;
  const doubleHardwareRmbCents =
    book.doubleSurcharges[doubleSystem.system.trim().toLowerCase()]
      ?.costRmbCents ?? 0;
  const install = book.costBasis.handymanMeshSgdCents;

  const singleMaterialRmbCents = scaleByArea(
    Math.max(measuredCm2, singleMinimumCm2),
    costRate,
  );
  const doubleMaterialRmbCents = scaleByArea(
    Math.max(measuredCm2, 2 * doubleMinimumPerLeafCm2),
    costRate,
  );

  return {
    singleSgdCents: landedCostSgdCents(singleMaterialRmbCents, book.costBasis) + install,
    doubleSgdCents:
      landedCostSgdCents(
        doubleMaterialRmbCents + doubleHardwareRmbCents,
        book.costBasis,
      ) + install,
  };
}

export type MeshDoubleDrawSurchargeResult = {
  surchargeCents: number;
  /** surchargeCents / base area sale × 10,000. Fractional bps are intentional. */
  effectiveBps: number;
};

const NO_SURCHARGE: MeshDoubleDrawSurchargeResult = {
  surchargeCents: 0,
  effectiveBps: 0,
};

/**
 * The dynamic per-window double-draw surcharge, before colour, order discount
 * and minimum-order logic. This is the ONLY helper UI may use for the badge:
 * no presentation layer recomputes base × percentage. Margin protection uses
 * exact BigInt arithmetic because cost × 10,000 × base exceeds 2^53 on real
 * windows.
 */
export function meshDoubleDrawSurcharge(
  p: MeshPanel,
  book: MeshPriceBook,
): MeshDoubleDrawSurchargeResult {
  if (!isDoubleDraw(p.draw ?? undefined) || !p.categoryId) return NO_SURCHARGE;
  const rules = book.rules[p.categoryId];
  if (!rules?.doubleDrawDynamicEnabled) return NO_SURCHARGE;

  const rate = rateFor(p, book);
  const base = meshAreaSaleSgdCents(p, book);
  if (rate?.saleSgdCentsPerSqm == null || base == null || base <= 0) {
    return NO_SURCHARGE;
  }
  if (!Number.isSafeInteger(base)) return NO_SURCHARGE;

  const costs = doubleDrawMarginCosts(p, book);
  const protectionCosts =
    costs &&
    Number.isSafeInteger(costs.singleSgdCents) &&
    Number.isSafeInteger(costs.doubleSgdCents)
      ? costs
      : null;

  const minimum = Number(
    ceilDivBigInt(
      BigInt(base) * BigInt(rules.doubleDrawMinSurchargeBps),
      BIGINT_TEN_THOUSAND,
    ),
  );

  let protection = 0;
  if (protectionCosts) {
    const denominator =
      BigInt(protectionCosts.singleSgdCents) * BIGINT_TEN_THOUSAND -
      BigInt(rules.doubleDrawMarginStepBps) * BigInt(base);
    if (denominator > BIGINT_ZERO) {
      const requiredPrice = ceilDivBigInt(
        BigInt(protectionCosts.doubleSgdCents) * BIGINT_TEN_THOUSAND * BigInt(base),
        denominator,
      );
      protection = Number(requiredPrice - BigInt(base));
    }
  }

  const surchargeCents =
    Math.ceil(Math.max(minimum, protection, 0) / 1_000) * 1_000;
  return {
    surchargeCents,
    effectiveBps: (surchargeCents / base) * 10_000,
  };
}

/**
 * Area × rate, with billable area rounded UP to 0.1 m² per panel and money
 * rounded to the nearest cent once.
 *
 * Rounding per panel rather than on the order total is deliberate: each panel is
 * a line item the customer can see, so the printed lines must sum to the printed
 * total.
 *
 * Takes the area it is given. Applying the vendor minimum is
 * `panelBillableArea`'s job, so this stays a pure conversion.
 */
export function scaleByArea(areaCm2: number, ratePerSqm: number): number {
  if (areaCm2 <= 0 || ratePerSqm <= 0) return 0;
  const roundedAreaCm2 =
    Math.ceil(areaCm2 / BILLABLE_AREA_STEP_CM2) * BILLABLE_AREA_STEP_CM2;
  return Math.round((roundedAreaCm2 * ratePerSqm) / 10_000);
}

/** Panels that attract an installation charge. */
export function meshInstallUnits(panels: MeshPanel[]): number {
  return panels.filter((panel) => isMeasured(panel) && !panel.noInstallation).length;
}

type Money = { costRmbCents: number; saleSgdCents: number };

const ZERO: Money = { costRmbCents: 0, saleSgdCents: 0 };

/**
 * The double-draw hardware COST for this panel, or zero.
 *
 * Charged per panel, not per m²: it is one extra roller-and-handle set whatever
 * the panel's size. Keyed on the system the panel resolves to, since heavier
 * systems carry costlier hardware. A single draw, an unresolvable system, or a
 * system with no cost configured all contribute nothing.
 *
 * This is cost-only by design. The retired sale half of the surcharge must never
 * reach pricing again: the customer pays the dynamic double-draw surcharge instead.
 */
export function doubleDrawSurcharge(
  p: MeshPanel,
  book: MeshPriceBook,
): number {
  if (!isDoubleDraw(p.draw ?? undefined)) return 0;

  const resolved = resolveMeshSystem(
    { widthCm: p.widthCm, draw: p.draw ?? undefined },
    book.bands,
  );
  if (resolved.status !== "resolved") return 0;

  return book.doubleSurcharges[resolved.system.trim().toLowerCase()]
    ?.costRmbCents ?? 0;
}

export type MeshBillableArea = {
  /** What was measured. */
  actualCm2: number;
  /** The vendor floor for this panel — 0 when none is configured. */
  minimumCm2: number;
  /** What the VENDOR cost is calculated on. Never the customer sale area. */
  billableCm2: number;
};

/**
 * The VENDOR floor for a panel: the larger of what was measured and the minimum
 * for its category and system. Despite the historical name, this is cost-side
 * only — the customer is charged on `panelSaleArea`, with no minimum.
 *
 * The floor is stored per leaf, so a double draw takes it twice — a double is
 * two leaves and each carries its own minimum. A panel whose system does not
 * resolve, or whose (category, system) cell is empty, has no floor and bills the
 * vendor at what was measured.
 */
export function panelBillableArea(
  p: MeshPanel,
  book: MeshPriceBook,
): MeshBillableArea | null {
  const actualCm2 = panelAreaCm2(p);
  if (actualCm2 == null || !p.categoryId) return null;

  const resolved = resolveMeshSystem(
    { widthCm: p.widthCm, draw: p.draw ?? undefined },
    book.bands,
  );

  const perLeaf =
    resolved.status === "resolved"
      ? (book.minimumAreas[minimumKey(p.categoryId, resolved.system)] ?? 0)
      : 0;

  const minimumCm2 = perLeaf * (isDoubleDraw(p.draw ?? undefined) ? 2 : 1);

  return {
    actualCm2,
    minimumCm2,
    billableCm2: Math.max(actualCm2, minimumCm2),
  };
}

/**
 * One axis of what is actually being cut: the manufacturing figure when a set
 * has been confirmed, the measured figure otherwise.
 *
 * A missing or nonsensical manufacturing figure falls back to the measured one
 * rather than zeroing the area — a zero COGS reports a ~100% margin, which is a
 * far more dangerous wrong answer than a slightly generous one.
 */
const costDimensionCm = (
  cost: number | null | undefined,
  measured: number | null,
): number | null => (cost != null && cost > 0 ? cost : measured);

/** The area actually being cut. Falls back to the measured area, axis by axis. */
export function panelCostAreaCm2(p: MeshPanel): number | null {
  return panelAreaCm2({
    ...p,
    widthCm: costDimensionCm(p.costWidthCm, p.widthCm),
    heightCm: costDimensionCm(p.costHeightCm, p.heightCm),
  });
}

/**
 * The area the COST side is charged on.
 *
 * The vendor floor is resolved from the MEASURED width, because the band picks a
 * physical track system for the opening, a survey decision about the window
 * rather than a property of the fabric being cut (spec §11.2). The cost side
 * then clears that floor with what is actually being cut, so a panel above the
 * floor as measured and below it as made is still floored on cost. None of this
 * reaches the customer sale area.
 */
export function panelCostBillableArea(
  p: MeshPanel,
  book: MeshPriceBook,
): MeshBillableArea | null {
  const measured = panelBillableArea(p, book);
  if (measured == null) return null;

  const actualCm2 = panelCostAreaCm2(p);
  if (actualCm2 == null) return measured;

  return {
    actualCm2,
    minimumCm2: measured.minimumCm2,
    billableCm2: Math.max(actualCm2, measured.minimumCm2),
  };
}

// Sale and cost deliberately part ways here. The customer pays the measured
// area × the category rate, plus the dynamic double-draw surcharge when the
// category and draw call for it, plus the flat colour surcharge. The vendor
// still bills us on the floored cost area, plus flat colour and double-draw
// hardware costs. The customer surcharge never reaches cost, and neither flat
// surcharge is scaled by it.
export function panelQuote(p: MeshPanel, book: MeshPriceBook): Money {
  const rate = rateFor(p, book);
  if (!rate) return ZERO;

  const sale = panelSaleArea(p);
  const vendorMeasured = panelBillableArea(p, book);
  if (sale == null || vendorMeasured == null) return ZERO;

  // The fallback is the vendor's FLOORED measured area, never the customer area:
  // a missing cost measurement means "cut as measured", not "cut without the
  // supplier minimum".
  const costArea =
    panelCostBillableArea(p, book)?.billableCm2 ?? vendorMeasured.billableCm2;

  const colour = p.colourId ? book.colours[p.colourId] : undefined;
  const doubleCostRmbCents = doubleDrawSurcharge(p, book);
  const areaSaleSgdCents = meshAreaSaleSgdCents(p, book) ?? 0;
  const doubleDrawSaleSgdCents = meshDoubleDrawSurcharge(p, book).surchargeCents;

  return {
    costRmbCents:
      scaleByArea(costArea, rate.costRmbCentsPerSqm ?? 0) +
      (colour?.costRmbCents ?? 0) +
      doubleCostRmbCents,
    saleSgdCents:
      areaSaleSgdCents + doubleDrawSaleSgdCents + (colour?.saleSgdCents ?? 0),
  };
}

/** Raw mesh totals, before freight, conversion, order minimum or discounts. */
export function meshQuoteTotals(panels: MeshPanel[], book: MeshPriceBook, a: MeshCalcAssumptions) {
  const minimumOrderSgdCents = panels.reduce((minimum, panel) => {
    if (!isMeasured(panel) || !panel.categoryId) return minimum;
    return Math.max(
      minimum,
      book.rates[panel.categoryId]?.minimumOrderSgdCents ?? 0,
    );
  }, 0);

  const totals = panels.reduce(
    (acc, p) => {
      const q = panelQuote(p, book);
      return {
        costRmbCents: acc.costRmbCents + q.costRmbCents,
        saleSgdCents: acc.saleSgdCents + q.saleSgdCents,
        breakdown: [
          ...acc.breakdown,
          { ...p, detail: p.itemDetail ?? null, rmbCents: q.costRmbCents },
        ],
      };
    },
    {
      costRmbCents: 0,
      saleSgdCents: 0,
      breakdown: [] as (MeshPanel & { detail: string | null; rmbCents: number })[],
    },
  );

  return { totals: {
      cogsRmbCents: totals.costRmbCents,
      cogsRooms: groupIntoRooms(totals.breakdown, "Panel"),
      // Mesh buys no rails: a panel's own system hardware is priced into it.
      cogsExtras: [],
      // Unlike curtains, mesh bills freight on the full panel COGS — there are
      // no add-ons or tracks to exclude.
      freightBaseRmbCents: totals.costRmbCents,
      meshFreightBaseRmbCents: totals.costRmbCents,
      saleSgdCents: totals.saleSgdCents,
      installSgdCents: meshInstallUnits(panels) * a.handymanMeshSgdCents,
    } satisfies QuoteTotals, minimumOrderSgdCents };
}

export function computeMeshQuote(
  panels: MeshPanel[], book: MeshPriceBook, a: MeshCalcAssumptions,
  freightMode: FreightMode = "sea", extraInstallSgdCents = 0, discountBps = 0,
): QuoteResult {
  const { totals, minimumOrderSgdCents } = meshQuoteTotals(panels, book, a);
  return finaliseQuote(totals, a, freightMode, extraInstallSgdCents, discountBps, minimumOrderSgdCents);
}

// ── warnings ─────────────────────────────────────────────────────────────
//
// Kept out of QuoteResult so pricing stays decoupled from presentation. The
// live quote and the order detail card call this separately.

export type MeshWarningReason = "no-category" | "no-dimensions" | "no-rate";

export type MeshQuoteWarnings = {
  /** Indices into the panels array — zero sale reaching the customer. */
  unpricedPanels: number[];
  /** Deduped set of reasons present, for the notice text. */
  reasons: MeshWarningReason[];
  /**
   * Indices where the sale rate is configured but the cost rate isn't. These
   * price the customer correctly but report a margin near 100%, which the
   * below-floor guard can't catch because it sits ABOVE the floor. Separate
   * advisory.
   */
  missingCostPanels: number[];
};

export function meshQuoteWarnings(
  panels: MeshPanel[],
  book: MeshPriceBook,
): MeshQuoteWarnings {
  const unpricedPanels: number[] = [];
  const missingCostPanels: number[] = [];
  const reasons = new Set<MeshWarningReason>();

  panels.forEach((p, i) => {
    // A completely untouched row isn't a warning — it's a blank the consultant
    // hasn't filled in yet. Only flag a row that's been started.
    const blank =
      !p.categoryId && p.widthCm == null && p.heightCm == null && !p.colourId;
    if (blank) return;

    if (!p.categoryId) {
      unpricedPanels.push(i);
      reasons.add("no-category");
      return;
    }
    if (panelAreaCm2(p) == null) {
      unpricedPanels.push(i);
      reasons.add("no-dimensions");
      return;
    }
    const rate = book.rates[p.categoryId];
    if (rate?.saleSgdCentsPerSqm == null) {
      unpricedPanels.push(i);
      reasons.add("no-rate");
      // Fall through: a category with neither rate set is both unpriced and
      // cost-less, but the unpriced notice is the actionable one.
      return;
    }
    if (rate.costRmbCentsPerSqm == null) {
      missingCostPanels.push(i);
    }
  });

  return { unpricedPanels, reasons: [...reasons], missingCostPanels };
}
