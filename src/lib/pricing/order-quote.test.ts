import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ height: 180 as number | null, mfgHeight: 178, selections: [] as string[][] }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/window-addons", () => ({ loadWindowCalcAddons: async () => new Map(), loadAddonCatalogue: async () => [] }));
vi.mock("@/lib/db/kysely", () => ({ db: { selectFrom(table: string) {
  const order = { id: "order", product_line: "curtain", freight_mode: "air", extra_install_sgd_cents: 0, discount_bps: 0, price_calc_at_quote_cents: 57000 };
  const window = { id: "window", order_id: "order", room_label: "Study", room_position: 0, label: "Roller", track_only: false, track_kind: null,
    blind_type_id: "blind", width_cm: 200, height_cm: fixture.height, mfg_width_cm: 198, mfg_height_cm: fixture.mfgHeight,
    day_track_required: false, night_track_required: false, no_installation: false, blind_cost: 6500, blind_sale: 9500, blind_series: "Roller" };
  const assumptions = { fx_sgd_to_rmb: 53000, gst_bps: 900, other_cost_bps: 1000, groupbuy_discount_bps: 1500, bundle_discount_bps: 2000, style_multiplier: 20000,
    handyman_single_sgd_cents: 6000, handyman_double_sgd_cents: 10000, handyman_blinds_sgd_cents: 8000, handyman_mesh_sgd_cents: 6000,
    sea_freight_rmb_cents_per_m3: 40000, air_freight_rate_bps: 6000, air_freight_floor_rmb_cents: 50000, air_freight_cap_rmb_cents: 140000, mesh_air_freight_cap_rmb_cents: 400000, track_cost_rmb_cents_per_m: 2500,
    min_margin_bps: 3500, min_margin_carousell_bps: 3000 };
  let selected: string[] = [];
  const row = () => table === "orders" ? order : table === "pricing_assumptions" ? assumptions : table === "windows" ?
    Object.fromEntries(selected.map((column) => { const alias = column.split(" as ").at(-1)!.split(".").at(-1)!; return [alias, window[alias as keyof typeof window]]; })) : null;
  const query = new Proxy({}, { get(_target, key) {
    if (key === "execute") return async () => row() ? [row()] : [];
    if (key === "executeTakeFirst") return async () => row();
    if (key === "select") return (columns: string[]) => { selected = columns; if (table === "windows") fixture.selections.push(columns); return query; };
    return () => query;
  } });
  return query;
} } }));
import { computeOrderQuote, orderStaleFlags } from "./order-quote";

beforeEach(() => { fixture.height = 180; fixture.mfgHeight = 178; fixture.selections = []; });
describe("single and batched blind quote loaders", () => {
  it("selects and prices measured/made height in both caller paths without rewriting saved baselines", async () => {
    fixture.height = 300;
    const quote = await computeOrderQuote("order");
    expect(quote?.saleSgdCents).toBe(57000);
    expect(quote?.cogsRmbCents).toBe(Math.round(1.98 * 1.78 * 6500));
    expect(quote?.baselineCalcCents).toBe(57000); expect(quote?.isStale).toBe(false);
    expect((await orderStaleFlags(["order"])).get("order")).toBe(false);
    expect(fixture.selections).toHaveLength(2);
    for (const selection of fixture.selections) expect(selection).toEqual(expect.arrayContaining(["windows.height_cm as height_cm", "mm.mfg_height_cm as mfg_height_cm"]));
    fixture.mfgHeight = 100;
    const made = await computeOrderQuote("order");
    expect(made?.saleSgdCents).toBe(57000); expect(made?.cogsRmbCents).toBe(12870);
    expect((await orderStaleFlags(["order"])).get("order")).toBe(false);
  });
  it("withholds partial quotes and flags incomplete saved blinds in both paths", async () => {
    fixture.height = null;
    expect(await computeOrderQuote("order")).toMatchObject({ saleSgdCents: 0, discountedSaleSgdCents: 0, pricingIssues: [expect.stringContaining("Study")] });
    expect((await orderStaleFlags(["order"])).get("order")).toBe(true);
  });
});
