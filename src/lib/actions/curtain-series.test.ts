import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ storedLine: "blind", written: {} as Record<string, unknown> }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: async () => ({ user: { id: "admin" } }) }));
vi.mock("@/lib/db/kysely", () => {
  const query = new Proxy({}, { get(_target, key) {
    if (key === "executeTakeFirst") return async () => ({ product_line: state.storedLine });
    if (key === "execute") return async () => [];
    if (key === "values" || key === "set") return (value: Record<string, unknown>) => { state.written = value; return query; };
    return () => query;
  } });
  return { db: new Proxy({}, { get: () => () => query }) };
});
import { upsertCurtainSeries } from "./curtain-series";
const input = { id: "11111111-1111-4111-8111-111111111111", name: "Roller", cost_rmb: "65", sale_sgd: "95", calc_method: "by_width" };
beforeEach(() => { state.storedLine = "blind"; state.written = {}; });
it("creates blind series as area pricing without changing the supplied rates", async () => {
  await upsertCurtainSeries({ ...input, isNew: true, product_line: "blind" });
  expect(state.written).toMatchObject({ product_line: "blind", calc_method: "by_sqm", cost_rmb_cents: 6500, sale_sgd_cents: 9500 });
});
it("uses the stored product line on update even if the payload claims curtain", async () => {
  await upsertCurtainSeries({ ...input, isNew: false, product_line: "curtain" });
  expect(state.written).toMatchObject({ calc_method: "by_sqm", cost_rmb_cents: 6500, sale_sgd_cents: 9500 });
  expect(state.written).not.toHaveProperty("product_line");
});
it("preserves curtain calculation metadata on update even if payload claims blind", async () => {
  state.storedLine = "curtain";
  await upsertCurtainSeries({ ...input, isNew: false, product_line: "blind" });
  expect(state.written.calc_method).toBe("by_width");
});
