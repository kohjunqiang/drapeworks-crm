import { z } from "zod";

// Admin-managed mesh catalogue: categories (which carry the per-m² rates) and
// colours. Everything here is created through /admin/product/mesh — there is
// deliberately no seed script, so the app has exactly one answer to "where do
// mesh categories come from".

// Money as typed on the form: blank, or a decimal with up to 2 places. Blank
// means "not configured", which is a real state — a category can exist before
// anyone prices it. Mirrors the add-on price field on pricing settings.
const priceField = z
  .union([
    z.literal(""),
    z
      .string()
      .regex(/^\d+(\.\d{1,2})?$/, "Enter a valid amount (e.g. 27 or 50.00)"),
  ])
  .optional();

export const meshCategorySchema = z.object({
  isNew: z.boolean(),
  id: z.string().uuid().optional(),
  // Stored verbatim as typed — no prefix stripping, no typo correction.
  name: z.string().trim().min(1, "Required").max(120),
  description: z.string().trim().max(500).optional(),
  // No .transform() here: a transform makes the schema's input and output
  // types differ, which React Hook Form's zodResolver can't reconcile. The
  // action normalises "" to null instead.
  vendor_id: z.string().uuid().or(z.literal("")).optional(),
  // Per-square-metre rates. A panel's price is its rounded billable area in m²
  // × these, so the
  // category is where mesh pricing lives — there is no separate price grid.
  // Blank sale = not yet priced; blank cost = margin unreliable.
  cost_rmb_per_sqm: priceField,
  sale_sgd_per_sqm: priceField,
});

export const meshColourSchema = z.object({
  isNew: z.boolean(),
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1, "Required").max(120),
  // Flat per-panel surcharge, not scaled by area. Blank = no surcharge.
  surcharge_rmb: priceField,
  surcharge_sgd: priceField,
});

// Draw-rule widths are typed in metres (the way consultants quote them) and
// stored in centimetres. Blank means the category has no limit on that axis.
const maxWidthMetresField = z
  .union([
    z.literal(""),
    z
      .string()
      .regex(/^\d+(\.\d{1,2})?$/, "Enter metres with up to 2 decimals")
      .refine((v) => Number(v) > 0, "Must be greater than 0"),
  ])
  .optional();

// Dynamic-surcharge percentages and margin points are entered in display units
// and stored in basis points. Two decimal places are exact at that scale
// (0.01 = 1 bp).
const percentagePointsField = (maximum: number, label: string) =>
  z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, `Enter a valid ${label} with up to 2 decimals`)
    .refine((v) => Number(v) <= maximum, `Must be between 0 and ${maximum}`);

export const meshCategoryDrawRulesSchema = z
  .object({
    id: z.string().uuid(),
    double_draw_dynamic_enabled: z.boolean(),
    double_draw_min_surcharge_pct: percentagePointsField(1000, "percentage"),
    double_draw_margin_step_pts: percentagePointsField(10, "margin step"),
    single_draw_max_m: maxWidthMetresField,
    double_draw_max_m: maxWidthMetresField,
    over_limit_action: z.enum(["block", "warn"]),
    allows_sliding_door: z.boolean(),
    allows_l_shape: z.boolean(),
  })
  .refine(
    (v) =>
      !v.single_draw_max_m ||
      !v.double_draw_max_m ||
      Number(v.double_draw_max_m) >= Number(v.single_draw_max_m),
    {
      message: "Double-draw max must be at least the single-draw max.",
      path: ["double_draw_max_m"],
    },
  );

/** Metres as typed → integer centimetres. Blank → null (no limit). */
export function metresToCm(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  return Math.round(Number(v) * 100);
}

/** Integer centimetres → metres for the edit form. */
export function cmToMetres(v: number | null): string {
  if (v == null) return "";
  return String(Number((v / 100).toFixed(2)));
}

/** Percent or margin-point input → exact integer basis points. "10.01" → 1001. */
export function percentagePointsToBps(v: string): number {
  const [whole, fraction = ""] = v.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/** Integer basis points → percent/margin-point input. 1001 → "10.01". */
export function bpsToPercentagePoints(v: number): string {
  return String(Number((v / 100).toFixed(2)));
}

// One row of the track-system matrix: a width band and the system each draw
// type needs at that width. A blank system means "not possible" — a real
// answer, not a missing one, which is why it is allowed through.
export const meshSystemBandSchema = z.object({
  isNew: z.boolean(),
  id: z.string().uuid().optional(),
  max_width_cm: z
    .string()
    .regex(/^\d+$/, "Enter a whole number of centimetres")
    .refine((v) => Number(v) > 0, "Must be greater than 0"),
  single_system: z.string().trim().max(120).optional(),
  double_system: z.string().trim().max(120).optional(),
});

// Physical dimensions of a track system, typed in cm with one decimal place
// and stored as integer millimetres — the supplier quotes 6.5, 4.3, 1.5.
const mmField = z
  .string()
  .regex(/^\d+(\.\d)?$/, "Enter a length in cm (e.g. 6.5)")
  .refine((v) => Number(v) > 0, "Must be greater than 0");

export const meshSystemSchema = z.object({
  isNew: z.boolean(),
  id: z.string().uuid().optional(),
  // Matched to the matrix by name, so it is stored verbatim as typed.
  name: z.string().trim().min(1, "Required").max(120),
  roller_cm: mmField,
  handle_cm: mmField,
  side_track_cm: mmField,
  track_height_cm: mmField,
  track_depth_cm: mmField,
  // Clearance taken off the track when the opening is inset horizontally.
  inset_deduction_cm: mmField,
  // Flat per-panel vendor charge for a double draw — one extra roller-and-handle
  // set, not scaled by area. Blank = no vendor charge. The customer-side dynamic
  // surcharge lives in the category draw rules instead.
  double_cost_rmb: priceField,
});

/** cm as typed → integer mm. "6.5" → 65. */
export function cmToMm(v: string): number {
  return Math.round(Number(v) * 10);
}

/** Integer mm → cm for display. 65 → "6.5". */
export function mmToCm(v: number): string {
  return String(v / 10);
}

// One cell of the minimum-area grid. Typed in m² as the supplier's table
// quotes it ("2", "2.5"), stored as integer cm² so the comparison against a
// panel's measured area never touches a float. Blank = no minimum.
export const meshMinimumCellSchema = z.object({
  category_id: z.string().uuid(),
  system_id: z.string().uuid(),
  min_sqm_per_leaf: z
    .union([
      z.literal(""),
      z.string().regex(/^\d+(\.\d{1,2})?$/, "Enter an area in m² (e.g. 2.5)"),
    ])
    .optional(),
});

/** m² as typed → integer cm². "2.5" → 25000. Blank → null. */
export function sqmToCm2(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  return Math.round(Number(v) * 10_000);
}

/** Integer cm² → m² for display. 25000 → "2.5". */
export function cm2ToSqm(v: number | null): string {
  if (v == null) return "";
  return String(v / 10_000);
}

export type MeshMinimumCellInput = z.infer<typeof meshMinimumCellSchema>;

export type MeshCategoryInput = z.infer<typeof meshCategorySchema>;
export type MeshCategoryDrawRulesInput = z.infer<typeof meshCategoryDrawRulesSchema>;
export type MeshSystemInput = z.infer<typeof meshSystemSchema>;
export type MeshColourInput = z.infer<typeof meshColourSchema>;
export type MeshSystemBandInput = z.infer<typeof meshSystemBandSchema>;
