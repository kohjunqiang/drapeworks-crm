import "server-only";

import type { Kysely, Transaction } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import type { MeshInstallationFlags } from "@/lib/orders/mesh-panel-values";
import {
  meshOverLimitActionOf,
  type MeshDrawRulesByCategory,
} from "@/lib/orders/mesh-draw-rules";
import type {
  MeshSystemBand,
  MeshSystemSpec,
} from "@/lib/orders/mesh-system";

type Executor = Kysely<DB> | Transaction<DB>;

// The form needs only capabilities, including those for archived selections
// on an existing order. No catalogue costs or vendor details cross this boundary.
export async function loadMeshInstallationFlags(
  selectedIds: string[] = [],
): Promise<Record<string, MeshInstallationFlags>> {
  const rows = await db
    .selectFrom("mesh_categories")
    .select([
      "id", "drill_holes", "allows_support_frame", "allows_track_choice",
      "allows_door_choice", "allows_invert", "po_requires_blind_choice",
    ])
    .where((eb) => selectedIds.length
      ? eb.or([eb("is_active", "=", true), eb("id", "in", selectedIds)])
      : eb("is_active", "=", true))
    .execute();
  return Object.fromEntries(rows.map(({ id, ...flags }) => [id, flags]));
}

export type MeshCategoryRow = {
  id: string;
  name: string;
  description: string | null;
  vendor_id: string | null;
  vendor_name: string | null;
  // Cents per m². Null = not configured; a null sale means the category is
  // unpriced, a null cost means its margin is unreliable.
  cost_rmb_cents_per_sqm: number | null;
  sale_sgd_cents_per_sqm: number | null;
  double_draw_dynamic_enabled: boolean;
  double_draw_min_surcharge_bps: number;
  double_draw_margin_step_bps: number;
  single_draw_max_cm: number | null;
  double_draw_max_cm: number | null;
  over_limit_action: string;
  allows_sliding_door: boolean;
  allows_l_shape: boolean;
  po_product_label: string | null;
  po_model_code: string | null;
  po_mesh_type_cn: string | null;
  po_blinds_cn: string | null;
  po_track_cn: string | null;
  po_door_cn: string | null;
  drill_holes: boolean;
  allows_support_frame: boolean;
  allows_track_choice: boolean;
  allows_door_choice: boolean;
  allows_invert: boolean;
  po_requires_blind_choice: boolean;
  position: number;
  is_active: boolean;
};

export type MeshColourRow = {
  id: string;
  name: string;
  surcharge_rmb_cents: number | null;
  surcharge_sgd_cents: number | null;
  position: number;
  is_active: boolean;
};

export type MeshSystemRow = {
  id: string;
  name: string;
  roller_mm: number;
  handle_mm: number;
  side_track_mm: number;
  track_height_mm: number;
  track_depth_mm: number;
  inset_deduction_mm: number;
  double_cost_rmb_cents: number | null;
  position: number;
  is_active: boolean;
};

export async function loadMeshSystems(): Promise<MeshSystemRow[]> {
  return db
    .selectFrom("mesh_systems")
    .select([
      "id",
      "name",
      "roller_mm",
      "handle_mm",
      "side_track_mm",
      "track_height_mm",
      "track_depth_mm",
      "inset_deduction_mm",
      "double_cost_rmb_cents",
      "position",
      "is_active",
    ])
    .orderBy("position")
    .orderBy("name")
    .execute();
}

// The active specs in the shape the track calculation wants. Active only: an
// archived system must not keep sizing new tracks.
export async function loadActiveMeshSystemSpecs(): Promise<MeshSystemSpec[]> {
  const rows = await db
    .selectFrom("mesh_systems")
    .select([
      "name",
      "roller_mm",
      "handle_mm",
      "side_track_mm",
      "track_height_mm",
      "inset_deduction_mm",
    ])
    .where("is_active", "=", true)
    .execute();

  return rows.map((r) => ({
    name: r.name,
    rollerMm: r.roller_mm,
    handleMm: r.handle_mm,
    sideTrackMm: r.side_track_mm,
    trackHeightMm: r.track_height_mm,
    insetDeductionMm: r.inset_deduction_mm,
  }));
}

export type MeshSystemBandRow = {
  id: string;
  max_width_cm: number;
  single_system: string | null;
  double_system: string | null;
  position: number;
  is_active: boolean;
};

// Ordered by width, the same ordering resolution uses, so what an admin sees
// matches what gets built.
export async function loadMeshSystemBands(): Promise<MeshSystemBandRow[]> {
  return db
    .selectFrom("mesh_system_bands")
    .select([
      "id",
      "max_width_cm",
      "single_system",
      "double_system",
      "position",
      "is_active",
    ])
    .orderBy("max_width_cm")
    .execute();
}

// The active matrix in the shape the resolver wants: plain serialisable
// objects, so the same value crosses to the consultation form as a prop and is
// used directly by the server actions. Active only — an archived band must not
// keep deciding what gets built.
export async function loadActiveMeshSystemBands(
  executor: Executor = db,
): Promise<MeshSystemBand[]> {
  const rows = await executor
    .selectFrom("mesh_system_bands")
    .select(["max_width_cm", "single_system", "double_system"])
    .where("is_active", "=", true)
    .execute();

  return rows.map((r) => ({
    maxWidthCm: r.max_width_cm,
    singleSystem: r.single_system,
    doubleSystem: r.double_system,
  }));
}

/**
 * Every category's draw rules, including inactive categories. Rule enforcement
 * is part of an order's price/build truth, so archiving a category must not
 * make the rules disappear from orders that already use it.
 */
export async function loadMeshDrawRules(
  executor: Executor = db,
): Promise<MeshDrawRulesByCategory> {
  const rows = await executor
    .selectFrom("mesh_categories")
    .select([
      "id",
      "name",
      "double_draw_dynamic_enabled",
      "double_draw_min_surcharge_bps",
      "double_draw_margin_step_bps",
      "single_draw_max_cm",
      "double_draw_max_cm",
      "over_limit_action",
      "allows_sliding_door",
      "allows_l_shape",
    ])
    .execute();

  return Object.fromEntries(
    rows.map((row) => [
      row.id,
      {
        name: row.name,
        doubleDrawDynamicEnabled: row.double_draw_dynamic_enabled,
        doubleDrawMinSurchargeBps: row.double_draw_min_surcharge_bps,
        doubleDrawMarginStepBps: row.double_draw_margin_step_bps,
        singleDrawMaxCm: row.single_draw_max_cm,
        doubleDrawMaxCm: row.double_draw_max_cm,
        overLimitAction: meshOverLimitActionOf(row.over_limit_action),
        allowsSlidingDoor: row.allows_sliding_door,
        allowsLShape: row.allows_l_shape,
      },
    ]),
  );
}

export type MeshMinimumRow = {
  category_id: string;
  system_id: string;
  min_area_cm2_per_leaf: number;
};

export async function loadMeshMinimumAreas(): Promise<MeshMinimumRow[]> {
  return db
    .selectFrom("mesh_minimum_areas")
    .select(["category_id", "system_id", "min_area_cm2_per_leaf"])
    .execute();
}

export async function loadMeshCategories(): Promise<MeshCategoryRow[]> {
  return db
    .selectFrom("mesh_categories")
    .leftJoin("vendors", "vendors.id", "mesh_categories.vendor_id")
    .select([
      "mesh_categories.id as id",
      "mesh_categories.name as name",
      "mesh_categories.description as description",
      "mesh_categories.vendor_id as vendor_id",
      "vendors.name as vendor_name",
      "mesh_categories.cost_rmb_cents_per_sqm as cost_rmb_cents_per_sqm",
      "mesh_categories.sale_sgd_cents_per_sqm as sale_sgd_cents_per_sqm",
      "mesh_categories.double_draw_dynamic_enabled as double_draw_dynamic_enabled",
      "mesh_categories.double_draw_min_surcharge_bps as double_draw_min_surcharge_bps",
      "mesh_categories.double_draw_margin_step_bps as double_draw_margin_step_bps",
      "mesh_categories.single_draw_max_cm as single_draw_max_cm",
      "mesh_categories.double_draw_max_cm as double_draw_max_cm",
      "mesh_categories.over_limit_action as over_limit_action",
      "mesh_categories.allows_sliding_door as allows_sliding_door",
      "mesh_categories.allows_l_shape as allows_l_shape",
      "mesh_categories.po_product_label as po_product_label",
      "mesh_categories.po_model_code as po_model_code",
      "mesh_categories.po_mesh_type_cn as po_mesh_type_cn",
      "mesh_categories.po_blinds_cn as po_blinds_cn",
      "mesh_categories.po_track_cn as po_track_cn",
      "mesh_categories.po_door_cn as po_door_cn",
      "mesh_categories.drill_holes as drill_holes",
      "mesh_categories.allows_support_frame as allows_support_frame",
      "mesh_categories.allows_track_choice as allows_track_choice",
      "mesh_categories.allows_door_choice as allows_door_choice",
      "mesh_categories.allows_invert as allows_invert",
      "mesh_categories.po_requires_blind_choice as po_requires_blind_choice",
      "mesh_categories.position as position",
      "mesh_categories.is_active as is_active",
    ])
    .orderBy("mesh_categories.position")
    .orderBy("mesh_categories.name")
    .execute();
}

export async function loadMeshColours(): Promise<MeshColourRow[]> {
  return db
    .selectFrom("mesh_colours")
    .select([
      "id",
      "name",
      "surcharge_rmb_cents",
      "surcharge_sgd_cents",
      "position",
      "is_active",
    ])
    .orderBy("position")
    .orderBy("name")
    .execute();
}

/**
 * Whether the consultation form may offer Mesh at all. Both halves matter:
 * without a priced category every quote is $0, and without an install cost
 * every quote overstates margin (the column defaults to 0). See spec §8.1 —
 * this is a setup gate meaning "an admin has configured mesh", not a business
 * rule that install always costs money.
 */
export async function meshIsSellable(): Promise<boolean> {
  const [priced, assumptions] = await Promise.all([
    db
      .selectFrom("mesh_categories")
      .select("id")
      .where("sale_sgd_cents_per_sqm", "is not", null)
      .where("is_active", "=", true)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("pricing_assumptions")
      .select("handyman_mesh_sgd_cents")
      .where("singleton", "=", true)
      .executeTakeFirst(),
  ]);

  return !!priced && (assumptions?.handyman_mesh_sgd_cents ?? 0) > 0;
}
