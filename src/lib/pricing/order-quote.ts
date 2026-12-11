import "server-only";

import { db } from "@/lib/db/kysely";
import {
  loadAddonCatalogue,
  loadWindowCalcAddons,
} from "@/lib/db/window-addons";
import type { AddonRule, CalcAddon } from "@/lib/orders/window-addons";
import {
  computeQuote,
  type CalcAssumptions,
  type CalcWindow,
  type QuoteResult,
} from "./calculator";
import {
  computeMeshQuote,
  minimumKey,
  type MeshCalcAssumptions,
  type MeshPanel,
  type MeshPriceBook,
} from "./mesh-calculator";
import { meshCategoryMinimumSgdCents } from "./order-minimums";
import type { MeshDraw } from "@/lib/validation/mesh";
import { meshOverLimitActionOf, type MeshDrawRulesByCategory } from "@/lib/orders/mesh-draw-rules";

import { quoteStaleness } from "./quote-staleness";
import { computeStaleFlags } from "./stale-flags";
import { CURTAIN_RATE_KEYS, readPackageContext, type CurtainRates } from "./curtain-package-rules";

export type OrderQuote = QuoteResult & {
  minMarginBps: number; // for the "below floor?" warning
  discountBps: number; // applied order-level promotion
  promoLabel: string | null; // tier name (null = custom % or none)
  // Staleness of the locked quote vs the current calculation. `baselineCalcCents`
  // is the calc value captured when the quote was locked (null = none captured).
  isStale: boolean;
  baselineCalcCents: number | null;
};

export type CalcConfig = {
  curtainRates: CurtainRates;
  assumptions: CalcAssumptions;
  /**
   * Every add-on row, unfiltered. The form's resolver decides what to show —
   * filtering here would be filtering the resolver cannot undo, and would drop
   * archived-but-selected add-ons on the next save.
   */
  addonCatalogue: AddonRule[];
  minMarginBps: number; // Standard channel floor
  minMarginCarousellBps: number; // Carousell channel floor
};

function assumptionsRowToCalc(r: {
  fx_sgd_to_rmb: number;
  gst_bps: number;
  other_cost_bps: number;
  groupbuy_discount_bps: number;
  bundle_discount_bps: number;
  style_multiplier: number;
  handyman_single_sgd_cents: number;
  handyman_double_sgd_cents: number;
  handyman_blinds_sgd_cents: number;
  handyman_mesh_sgd_cents: number;
  sea_freight_rmb_cents_per_m3: number;
  air_freight_rate_bps: number;
  air_freight_floor_rmb_cents: number;
  air_freight_cap_rmb_cents: number;
  mesh_air_freight_cap_rmb_cents: number;
  track_cost_rmb_cents_per_m: number;
}): MeshCalcAssumptions {
  return {
    fxSgdToRmb: r.fx_sgd_to_rmb,
    gstBps: r.gst_bps,
    otherCostBps: r.other_cost_bps,
    groupbuyDiscountBps: r.groupbuy_discount_bps,
    bundleDiscountBps: r.bundle_discount_bps,
    styleMultiplier: r.style_multiplier,
    handymanSingleSgdCents: r.handyman_single_sgd_cents,
    handymanDoubleSgdCents: r.handyman_double_sgd_cents,
    handymanBlindsSgdCents: r.handyman_blinds_sgd_cents,
    handymanMeshSgdCents: r.handyman_mesh_sgd_cents,
    seaFreightRmbCentsPerM3: r.sea_freight_rmb_cents_per_m3,
    airFreightRateBps: r.air_freight_rate_bps,
    airFreightFloorRmbCents: r.air_freight_floor_rmb_cents,
    airFreightCapRmbCents: r.air_freight_cap_rmb_cents,
    meshAirFreightCapRmbCents: r.mesh_air_freight_cap_rmb_cents,
    trackCostRmbCentsPerM: r.track_cost_rmb_cents_per_m,
  };
}

// Assumptions + add-on prices for the consultation form's live quote. Plain
// serialisable objects so they cross the server→client boundary as props.
export async function loadCalcConfig(): Promise<CalcConfig | null> {
  const [assumptionsRow, addonCatalogue, rates] = await Promise.all([
    db
      .selectFrom("pricing_assumptions")
      .selectAll()
      .where("singleton", "=", true)
      .executeTakeFirst(),
    loadAddonCatalogue(),
    loadCurtainRates(),
  ]);
  if (!assumptionsRow) return null;

  return {
    curtainRates: rates,
    assumptions: assumptionsRowToCalc(assumptionsRow),
    // The rail is not in here: it is one cost-per-metre on the assumptions row,
    // not an add-on with a sale price and a basis. See CalcAssumptions.
    addonCatalogue,
    minMarginBps: assumptionsRow.min_margin_bps,
    minMarginCarousellBps: assumptionsRow.min_margin_carousell_bps,
  };
}

export async function loadCurtainRates(): Promise<CurtainRates> {
  const row = await db.selectFrom("curtain_pricing_adjustments").selectAll().where("singleton", "=", true).executeTakeFirst();
  return Object.fromEntries(CURTAIN_RATE_KEYS.map((key) => [key, row?.[`${key}_cents`] ?? null])) as CurtainRates;
}

// ── mesh ─────────────────────────────────────────────────────────────────

/** A catalogue row offered to the form. */
export type MeshCatalogueOption = {
  id: string;
  name: string;
  /**
   * False when the row is archived and is only present because an existing
   * order references it. The form shows it as the current selection but keeps
   * it out of the choosable options, so editing an old order neither blanks
   * the select nor lets someone newly pick a retired colour.
   */
  selectable: boolean;
};

export type MeshCalcConfig = {
  assumptions: MeshCalcAssumptions;
  book: MeshPriceBook;
  categories: MeshCatalogueOption[];
  colours: MeshCatalogueOption[];
  minMarginBps: number;
  minMarginCarousellBps: number;
};

/** Ids an existing order already references, kept resolvable even if archived. */
export type MeshInUseIds = {
  categoryIds?: string[];
  colourIds?: string[];
};

const uniq = (xs: string[]): string[] => [...new Set(xs)];

// The per-m² rates + colour surcharges — everything the mesh calculator needs
// and nothing it doesn't. Shared by the single-order quote and the batched
// staleness sweep.
//
// Neither query filters on is_active: an archived category or colour must keep
// resolving to the rate an existing order was quoted at (§9).
export async function loadMeshPriceBook(): Promise<MeshPriceBook> {
  const [categoryRows, colourRows, bandRows, systemRows, minimumRows, costBasisRow] =
    await Promise.all([
    db
      .selectFrom("mesh_categories")
      .select([
        "id",
        "name",
        "cost_rmb_cents_per_sqm",
        "sale_sgd_cents_per_sqm",
        "double_draw_dynamic_enabled",
        "double_draw_min_surcharge_bps",
        "double_draw_margin_step_bps",
        "single_draw_max_cm",
        "double_draw_max_cm",
        "over_limit_action",
        "allows_sliding_door",
        "allows_l_shape",
      ])
      .execute(),
    db
      .selectFrom("mesh_colours")
      .select(["id", "surcharge_rmb_cents", "surcharge_sgd_cents"])
      .execute(),
    // Active only for both: an archived band or system must stop deciding what
    // a NEW panel resolves to. Unlike categories and colours these are not
    // referenced by id from the panel row, so there is nothing to keep alive.
    db
      .selectFrom("mesh_system_bands")
      .select(["max_width_cm", "single_system", "double_system"])
      .where("is_active", "=", true)
      .execute(),
    db
      .selectFrom("mesh_systems")
      .select(["name", "double_cost_rmb_cents"])
      .where("is_active", "=", true)
      .execute(),
    // Joined to resolve the system name the grid is keyed on. Not filtered on
    // is_active: a minimum must keep applying to an order already quoted under
    // a since-archived system.
    db
      .selectFrom("mesh_minimum_areas")
      .innerJoin("mesh_systems", "mesh_systems.id", "mesh_minimum_areas.system_id")
      .select([
        "mesh_minimum_areas.category_id as category_id",
        "mesh_systems.name as system_name",
        "mesh_minimum_areas.min_area_cm2_per_leaf as min_area_cm2_per_leaf",
      ])
      .execute(),
    db
      .selectFrom("pricing_assumptions")
      .select([
        "fx_sgd_to_rmb",
        "gst_bps",
        "other_cost_bps",
        "handyman_mesh_sgd_cents",
      ])
      .where("singleton", "=", true)
      .executeTakeFirst(),
  ]);

  if (!costBasisRow) throw new Error("pricing_assumptions singleton row missing");

  const rates: MeshPriceBook["rates"] = {};
  const rules: MeshDrawRulesByCategory = {};
  for (const r of categoryRows) {
    rates[r.id] = {
      costRmbCentsPerSqm: r.cost_rmb_cents_per_sqm,
      saleSgdCentsPerSqm: r.sale_sgd_cents_per_sqm,
      minimumOrderSgdCents: meshCategoryMinimumSgdCents(r.name),
    };
    rules[r.id] = {
      name: r.name,
      doubleDrawDynamicEnabled: r.double_draw_dynamic_enabled,
      doubleDrawMinSurchargeBps: r.double_draw_min_surcharge_bps,
      doubleDrawMarginStepBps: r.double_draw_margin_step_bps,
      singleDrawMaxCm: r.single_draw_max_cm,
      doubleDrawMaxCm: r.double_draw_max_cm,
      overLimitAction: meshOverLimitActionOf(r.over_limit_action),
      allowsSlidingDoor: r.allows_sliding_door,
      allowsLShape: r.allows_l_shape,
    };
  }

  const colours: MeshPriceBook["colours"] = {};
  for (const r of colourRows) {
    colours[r.id] = {
      costRmbCents: r.surcharge_rmb_cents,
      saleSgdCents: r.surcharge_sgd_cents,
    };
  }

  const doubleSurcharges: MeshPriceBook["doubleSurcharges"] = {};
  for (const r of systemRows) {
    doubleSurcharges[r.name.trim().toLowerCase()] = {
      costRmbCents: r.double_cost_rmb_cents,
    };
  }

  const minimumAreas: MeshPriceBook["minimumAreas"] = {};
  for (const r of minimumRows) {
    minimumAreas[minimumKey(r.category_id, r.system_name)] =
      r.min_area_cm2_per_leaf;
  }

  return {
    rates,
    colours,
    rules,
    costBasis: {
      fxSgdToRmb: costBasisRow.fx_sgd_to_rmb,
      gstBps: costBasisRow.gst_bps,
      otherCostBps: costBasisRow.other_cost_bps,
      handymanMeshSgdCents: costBasisRow.handyman_mesh_sgd_cents,
    },
    minimumAreas,
    bands: bandRows.map((b) => ({
      maxWidthCm: b.max_width_cm,
      singleSystem: b.single_system,
      doubleSystem: b.double_system,
    })),
    doubleSurcharges,
  };
}

// The mesh parallel to loadCalcConfig: plain serialisable objects so the whole
// price book crosses the server→client boundary as props for the live quote.
//
// `inUse` widens the active catalogue with rows an order already references.
// Without it, editing an order that uses an archived colour would render a
// blank select and silently drop the value on save (§9 requires archived rows
// stay resolvable). /orders/new passes nothing and gets active rows only.
export async function loadMeshCalcConfig(
  inUse: MeshInUseIds = {},
): Promise<MeshCalcConfig | null> {
  const inUseCategories = uniq(inUse.categoryIds ?? []);
  const inUseColours = uniq(inUse.colourIds ?? []);

  const [assumptionsRow, categoryRows, colourRows, book] =
    await Promise.all([
      db
        .selectFrom("pricing_assumptions")
        .selectAll()
        .where("singleton", "=", true)
        .executeTakeFirst(),
      db
        .selectFrom("mesh_categories")
        .select(["id", "name", "is_active"])
        .where((eb) =>
          eb.or([
            eb("is_active", "=", true),
            ...(inUseCategories.length
              ? [eb("id", "in", inUseCategories)]
              : []),
          ]),
        )
        .orderBy("position")
        .orderBy("name")
        .execute(),
      db
        .selectFrom("mesh_colours")
        .select(["id", "name", "is_active"])
        .where((eb) =>
          eb.or([
            eb("is_active", "=", true),
            ...(inUseColours.length ? [eb("id", "in", inUseColours)] : []),
          ]),
        )
        .orderBy("position")
        .orderBy("name")
        .execute(),
      loadMeshPriceBook(),
    ]);

  if (!assumptionsRow) return null;

  const toOption = (r: {
    id: string;
    name: string;
    is_active: boolean;
  }): MeshCatalogueOption => ({
    id: r.id,
    name: r.name,
    selectable: r.is_active,
  });

  return {
    assumptions: assumptionsRowToCalc(assumptionsRow),
    // The book carries every category's rate, archived or not, so an order
    // quoted under a since-retired category keeps resolving to its price.
    book,
    categories: categoryRows.map(toOption),
    colours: colourRows.map(toOption),
    minMarginBps: assumptionsRow.min_margin_bps,
    minMarginCarousellBps: assumptionsRow.min_margin_carousell_bps,
  };
}

type MeshPanelRow = {
  category_id: string | null;
  colour_id: string | null;
  width_cm: number | null;
  height_cm: number | null;
  draw: MeshDraw | null;
  // Presentation only, for the cost breakdown's room -> panel tree.
  // Present only once the order's manufacturing set has been confirmed. Cost
  // side only — see MeshPanel.costWidthCm.
  mfg_width_cm: number | null;
  mfg_height_cm: number | null;
  room_label: string | null;
  room_position: number | null;
  category_name: string | null;
};

const rowToMeshPanel = (p: MeshPanelRow): MeshPanel => ({
  categoryId: p.category_id,
  colourId: p.colour_id,
  widthCm: p.width_cm,
  heightCm: p.height_cm,
  costWidthCm: p.mfg_width_cm,
  costHeightCm: p.mfg_height_cm,
  // Carried into pricing because a double draw attracts a system surcharge.
  draw: p.draw,
  roomIndex: p.room_position ?? undefined,
  roomLabel: p.room_label,
  itemDetail: p.category_name,
});

// The window row shape (window measurement + its resolved day/night/blind
// series prices + combo price) that both the single-order quote and the
// batched staleness sweep select and map into a `CalcWindow`.
type WindowPriceRow = {
  blind_type_id: string | null;
  /** Needed to look this window's add-ons up. */
  id: string;
  // Room identity, for the cost breakdown's room -> window tree. Position (not
  // the label) groups, so two rooms both called "Bedroom" stay two rooms.
  room_label: string | null;
  room_position: number | null;
  /** Editable per-window label; the breakdown falls back to "Window N". */
  label: string | null;
  track_only: boolean;
  track_kind: string | null;
  width_cm: number | null;
  height_cm: number | null;
  /**
   * The width the vendor is actually cutting, present only once the order's
   * manufacturing set has been confirmed. Cost side only — see
   * CalcWindow.costWidthCm.
   */
  mfg_width_cm: number | null;
  mfg_height_cm: number | null;
  day_track_required: boolean;
  night_track_required: boolean;
  no_installation: boolean;
  day_cost: number | null;
  day_sale: number | null;
  day_series: string | null;
  night_cost: number | null;
  night_sale: number | null;
  night_series: string | null;
  blind_cost: number | null;
  blind_sale: number | null;
  blind_series: string | null;
  combo_price: number | null;
};

/**
 * A window row → calculator input.
 *
 * Takes its add-ons as an ARGUMENT rather than reading them itself: this mapper
 * feeds both the order quote and the batched staleness sweep, and a call site
 * that hasn't loaded them should be a type error, not an order silently flagged
 * stale because its add-ons went missing from one of the two paths.
 */
function rowToCalcWindow(
  w: WindowPriceRow,
  addonsByWindow: Map<string, CalcAddon[]>,
): CalcWindow {
  // Presentation only — never priced on. `position` is 0-based, matching the
  // roomIndex the live quote passes, so both surfaces number rooms alike.
  const where = {
    roomIndex: w.room_position ?? undefined,
    roomLabel: w.room_label,
    itemLabel: w.label,
  };
  const addons = addonsByWindow.get(w.id) ?? [];

  // A rail over an uncovered opening: installation-only sale, the track cost
  // stays COGS. The explicit kind, not any fabric presence, counts the runs.
  if (w.track_only) {
    return {
      ...where,
      trackOnly: true,
      trackKind: w.track_kind === "double" ? "double" : "single",
      widthCm: w.width_cm,
      costWidthCm: w.mfg_width_cm,
      addons,
    };
  }

  // A blind occupies the window instead of curtains: no day/night leg and no
  // combo. It DOES carry add-ons — that is new in Phase 14.
  if (w.blind_type_id != null) {
    return {
      ...where,
      covering: "blind",
      heightCm: w.height_cm,
      costHeightCm: w.mfg_height_cm,
      widthCm: w.width_cm,
      costWidthCm: w.mfg_width_cm,
      noInstallation: w.no_installation,
      blindPrice: {
        costRmbCents: w.blind_cost,
        saleSgdCents: w.blind_sale,
        label: w.blind_series,
      },
      addons,
      comboPriceSgdCents: null,
    };
  }

  const dayPrice =
    w.day_series != null
      ? {
          costRmbCents: w.day_cost,
          saleSgdCents: w.day_sale,
          label: w.day_series,
        }
      : null;
  const nightPrice =
    w.night_series != null
      ? {
          costRmbCents: w.night_cost,
          saleSgdCents: w.night_sale,
          label: w.night_series,
        }
      : null;
  return {
    ...where,
    widthCm: w.width_cm,
    costWidthCm: w.mfg_width_cm,
    dayPrice,
    nightPrice,
    dayTrackRequired: w.day_track_required,
    nightTrackRequired: w.night_track_required,
    noInstallation: w.no_installation,
    addons,
    comboPriceSgdCents: w.combo_price,
  };
}

// Resolve an order's windows → calculator inputs (each window's day/night
// series price + add-on toggles), pull the assumptions + add-on prices, and
// run the engine. Returns null if there are no priced windows to quote.
export async function computeOrderQuote(
  orderId: string,
): Promise<OrderQuote | null> {
  const [order, windows, assumptionsRow, windowAddons] = await Promise.all([
    db
      .selectFrom("orders")
      .select([
        "product_line",
        "freight_mode",
        "channel",
        "extra_install_sgd_cents",
        "discount_bps",
        "promo_label",
        "price_calc_at_quote_cents",
        "curtain_package_sale_sgd_cents",
        "curtain_package_rules",
      ])
      .where("id", "=", orderId)
      .executeTakeFirst(),
    db
      .selectFrom("windows")
      .innerJoin("rooms", "rooms.id", "windows.room_id")
      .leftJoin("curtain_types as dct", "dct.id", "windows.day_curtain_type_id")
      .leftJoin("curtain_series as dcs", "dcs.id", "dct.series_id")
      .leftJoin(
        "curtain_types as nct",
        "nct.id",
        "windows.night_curtain_type_id",
      )
      .leftJoin("curtain_series as ncs", "ncs.id", "nct.series_id")
      .leftJoin("curtain_types as bct", "bct.id", "windows.blind_type_id")
      .leftJoin("curtain_series as bcs", "bcs.id", "bct.series_id")
      .leftJoin("pricing_combos as pc", "pc.id", "windows.combo_id")
      // At most one row per window (unique index), so this cannot fan out. Null
      // until the order's manufacturing set is confirmed, which is exactly when
      // COGS should still be costed off the measured width.
      .leftJoin("manufacture_measurements as mm", "mm.window_id", "windows.id")
      .select([
        "windows.id as id",
        "windows.label as label",
        "windows.track_only",
        "windows.track_kind",
        "windows.day_track_required",
        "windows.night_track_required",
        "windows.no_installation",
        "windows.blind_type_id as blind_type_id",
        "rooms.label as room_label",
        "rooms.position as room_position",
        "windows.width_cm as width_cm",
        "windows.height_cm as height_cm",
        "mm.mfg_width_cm as mfg_width_cm",
        "mm.mfg_height_cm as mfg_height_cm",
        "dcs.cost_rmb_cents as day_cost",
        "dcs.sale_sgd_cents as day_sale",
        "dcs.name as day_series",
        "ncs.cost_rmb_cents as night_cost",
        "ncs.sale_sgd_cents as night_sale",
        "ncs.name as night_series",
        "bcs.cost_rmb_cents as blind_cost",
        "bcs.sale_sgd_cents as blind_sale",
        "bcs.name as blind_series",
        "pc.price_sgd_cents as combo_price",
      ])
      .where("rooms.order_id", "=", orderId)
      // The breakdown lists rooms and windows in capture order.
      .orderBy("rooms.position", "asc")
      .orderBy("windows.position", "asc")
      .execute(),
    db
      .selectFrom("pricing_assumptions")
      .selectAll()
      .where("singleton", "=", true)
      .executeTakeFirst(),
    loadWindowCalcAddons([orderId]),
  ]);

  if (!assumptionsRow) return null;

  const a = assumptionsRowToCalc(assumptionsRow);

  // Mesh orders have no `windows` rows at all — quoting them through the
  // curtain engine would return a $0 quote. Route on the discriminator.
  const result =
    order?.product_line === "mesh"
      ? computeMeshQuote(
          (
            await db
              .selectFrom("mesh_panels")
              .innerJoin("rooms", "rooms.id", "mesh_panels.room_id")
              .leftJoin(
                "mesh_categories",
                "mesh_categories.id",
                "mesh_panels.category_id",
              )
              .leftJoin(
                "manufacture_measurements as mm",
                "mm.mesh_panel_id",
                "mesh_panels.id",
              )
              .select([
                "mesh_panels.category_id as category_id",
                "mesh_panels.colour_id as colour_id",
                "mesh_panels.width_cm as width_cm",
                "mesh_panels.height_cm as height_cm",
                "mm.mfg_width_cm as mfg_width_cm",
                "mm.mfg_height_cm as mfg_height_cm",
                "mesh_panels.draw as draw",
                "rooms.label as room_label",
                "rooms.position as room_position",
                "mesh_categories.name as category_name",
              ])
              .where("rooms.order_id", "=", orderId)
              // The breakdown lists rooms and panels in capture order.
              .orderBy("rooms.position", "asc")
              .orderBy("mesh_panels.position", "asc")
              .execute()
          ).map(rowToMeshPanel),
          await loadMeshPriceBook(),
          a,
          order.freight_mode,
          order.extra_install_sgd_cents,
          order.discount_bps,
        )
      : computeQuote(
          windows.map((w) => rowToCalcWindow(w, windowAddons)) satisfies CalcWindow[],
          a,
          order?.freight_mode ?? "air",
          order?.extra_install_sgd_cents ?? 0,
          order?.discount_bps ?? 0,
          readPackageContext(order?.curtain_package_rules) ?? order?.curtain_package_sale_sgd_cents ?? null,
        );
  // Nothing priced yet → not worth showing a $0 quote.
  if (result.saleSgdCents === 0 && result.cogsRmbCents === 0 && !result.pricingIssues?.length) return null;

  // Carousell orders use the lower margin floor.
  const minMarginBps =
    order?.channel === "carousell"
      ? assumptionsRow.min_margin_carousell_bps
      : assumptionsRow.min_margin_bps;

  const stale = quoteStaleness(
    order?.price_calc_at_quote_cents ?? null,
    result.discountedSaleSgdCents,
  );

  return {
    ...result,
    minMarginBps,
    discountBps: order?.discount_bps ?? 0,
    promoLabel: order?.promo_label ?? null,
    isStale: stale.isStale,
    baselineCalcCents: stale.baselineCents,
  };
}

// Batched staleness check for the orders list: for a set of orders, recompute
// each order's live sale in a single sweep and compare it to its captured
// baseline. Returns a map orderId → isStale (absent/false = not stale). Avoids
// an N+1 of per-order computeOrderQuote calls on the list page.
export async function orderStaleFlags(
  orderIds: string[],
): Promise<Map<string, boolean>> {
  const flags = new Map<string, boolean>();
  if (orderIds.length === 0) return flags;

  const [orders, windows, meshPanels, meshBook, assumptionsRow, windowAddons] =
    await Promise.all([
      db
        .selectFrom("orders")
        .select([
          "id",
          "product_line",
          "freight_mode",
          "extra_install_sgd_cents",
          "discount_bps",
          "price_calc_at_quote_cents",
          "curtain_package_sale_sgd_cents",
          "curtain_package_rules",
        ])
        .where("id", "in", orderIds)
        .execute(),
      db
        .selectFrom("windows")
        .innerJoin("rooms", "rooms.id", "windows.room_id")
        .leftJoin(
          "curtain_types as dct",
          "dct.id",
          "windows.day_curtain_type_id",
        )
        .leftJoin("curtain_series as dcs", "dcs.id", "dct.series_id")
        .leftJoin(
          "curtain_types as nct",
          "nct.id",
          "windows.night_curtain_type_id",
        )
        .leftJoin("curtain_series as ncs", "ncs.id", "nct.series_id")
        .leftJoin("curtain_types as bct", "bct.id", "windows.blind_type_id")
        .leftJoin("curtain_series as bcs", "bcs.id", "bct.series_id")
        .leftJoin("pricing_combos as pc", "pc.id", "windows.combo_id")
        // Joined for the same reason as above. It cannot change a stale flag —
        // staleness compares sale prices and the manufacturing width is a cost
        // input — but the sweep quotes through the same mapper, so it selects
        // the same columns.
        .leftJoin("manufacture_measurements as mm", "mm.window_id", "windows.id")
        .select([
          "rooms.order_id as order_id",
          "windows.id as id",
          "windows.day_track_required",
          "windows.night_track_required",
          "windows.no_installation",
          "windows.label as label",
          "windows.track_only as track_only",
          "windows.track_kind as track_kind",
          "windows.blind_type_id as blind_type_id",
          "rooms.label as room_label",
          "rooms.position as room_position",
          "windows.width_cm as width_cm",
          "windows.height_cm as height_cm",
          "mm.mfg_width_cm as mfg_width_cm",
          "mm.mfg_height_cm as mfg_height_cm",
          "dcs.cost_rmb_cents as day_cost",
          "dcs.sale_sgd_cents as day_sale",
        "dcs.name as day_series",
          "ncs.cost_rmb_cents as night_cost",
          "ncs.sale_sgd_cents as night_sale",
        "ncs.name as night_series",
          "bcs.cost_rmb_cents as blind_cost",
          "bcs.sale_sgd_cents as blind_sale",
        "bcs.name as blind_series",
          "pc.price_sgd_cents as combo_price",
        ])
        .where("rooms.order_id", "in", orderIds)
        .execute(),
      // Mesh panels for the same sweep. A mesh order has zero `windows` rows, so
      // without this it would quote at $0 against a non-null baseline and show a
      // re-quote banner that no action could ever clear.
      db
        .selectFrom("mesh_panels")
        .innerJoin("rooms", "rooms.id", "mesh_panels.room_id")
        .leftJoin(
          "mesh_categories",
          "mesh_categories.id",
          "mesh_panels.category_id",
        )
        .leftJoin(
          "manufacture_measurements as mm",
          "mm.mesh_panel_id",
          "mesh_panels.id",
        )
        .select([
          "rooms.order_id as order_id",
          "mesh_panels.category_id as category_id",
          "mesh_panels.colour_id as colour_id",
          "mesh_panels.width_cm as width_cm",
          "mesh_panels.height_cm as height_cm",
          "mm.mfg_width_cm as mfg_width_cm",
          "mm.mfg_height_cm as mfg_height_cm",
          "mesh_panels.draw as draw",
          "rooms.label as room_label",
          "rooms.position as room_position",
          "mesh_categories.name as category_name",
        ])
        .where("rooms.order_id", "in", orderIds)
        .execute(),
      loadMeshPriceBook(),
      db
        .selectFrom("pricing_assumptions")
        .selectAll()
        .where("singleton", "=", true)
        .executeTakeFirst(),
      loadWindowCalcAddons(orderIds),
    ]);

  if (!assumptionsRow) return flags;

  const a = assumptionsRowToCalc(assumptionsRow);

  const windowsByOrder = new Map<string, CalcWindow[]>();
  for (const w of windows) {
    const list = windowsByOrder.get(w.order_id) ?? [];
    list.push(rowToCalcWindow(w, windowAddons));
    windowsByOrder.set(w.order_id, list);
  }

  const panelsByOrder = new Map<string, MeshPanel[]>();
  for (const p of meshPanels) {
    const list = panelsByOrder.get(p.order_id) ?? [];
    list.push(rowToMeshPanel(p));
    panelsByOrder.set(p.order_id, list);
  }

  // The routing decision itself lives in a pure module so it can be tested
  // without a database — see stale-flags.test.ts.
  return computeStaleFlags({
    orders,
    windowsByOrder,
    panelsByOrder,
    meshBook,
    assumptions: a,
  });
}
