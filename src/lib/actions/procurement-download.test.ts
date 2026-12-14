import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  createSignedUrl: vi.fn(),
}));
const state = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>[]>,
  queries: [] as { table: string; columns: unknown[][]; filters: unknown[][]; ordering: unknown[][]; joins: unknown[][] }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: vi.fn(),
}));
// Same chainable selectFrom scaffold as src/lib/po/load.test.ts.
vi.mock("@/lib/db/kysely", () => ({ db: {
  selectFrom(table: string) {
    const query = { table, columns: [] as unknown[][], filters: [] as unknown[][], ordering: [] as unknown[][], joins: [] as unknown[][] };
    state.queries.push(query);
    const chain = {
      innerJoin: (...args: unknown[]) => { query.joins.push(args); return chain; },
      leftJoin: (...args: unknown[]) => { query.joins.push(args); return chain; },
      select: (...args: unknown[]) => { query.columns.push(args); return chain; },
      selectAll: () => chain,
      where: (...args: unknown[]) => { query.filters.push(args); return chain; },
      orderBy: (...args: unknown[]) => { query.ordering.push(args); return chain; },
      execute: async () => state.rows[table] ?? [],
      executeTakeFirst: async () => state.rows[table]?.[0],
    };
    return chain;
  },
} }));
vi.mock("@/lib/supabase/admin", () => ({
  adminClient: () => ({
    storage: { from: () => ({ createSignedUrl: mocks.createSignedUrl }) },
  }),
}));
// getPoDownloadUrl never touches these, but the module imports them — and
// render.ts reads font files at load — so they are stubbed rather than pulled in.
vi.mock("@/lib/po/load", () => ({ loadPoInput: vi.fn() }));
vi.mock("@/lib/po/build", () => ({ buildPos: vi.fn() }));
vi.mock("@/lib/po/render", () => ({ renderPo: vi.fn() }));

import { getPoDownloadUrl } from "./procurement";

const poId = "11111111-1111-4111-8111-111111111111";
const orderId = "22222222-2222-4222-8222-222222222222";

const poRow = (over: Record<string, unknown> = {}) => ({
  storage_path: `pos/${orderId}/${poId}.pdf`,
  po_number: "100151",
  category: "day",
  order_id: orderId,
  vendor_name: "Rising",
  customer_name: "Kenny",
  stage: "order",
  ...over,
});

const windowFlags = (over: Record<string, unknown> = {}) => ({
  day_curtain_type_id: null,
  night_curtain_type_id: null,
  blind_type_id: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.queries = [];
  mocks.requireRole.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "ops" } });
  mocks.createSignedUrl.mockResolvedValue({
    data: { signedUrl: "https://signed.test/url" },
    error: null,
  });
  state.rows = {
    manufacture_pos: [poRow()],
    windows: [
      windowFlags({ day_curtain_type_id: "ct-day" }),
      windowFlags({ night_curtain_type_id: "ct-night" }),
      windowFlags({ blind_type_id: "ct-blind" }),
    ],
  };
});

describe("getPoDownloadUrl file name", () => {
  it("appends the whole order's DNB suffix to the download name", async () => {
    const result = await getPoDownloadUrl(poId, "download");

    expect(result.fileName).toBe("PO-100151-Kenny-Day-Rising-DNB.pdf");
    expect(mocks.createSignedUrl).toHaveBeenCalledWith(
      `pos/${orderId}/${poId}.pdf`,
      300,
      { download: "PO-100151-Kenny-Day-Rising-DNB.pdf" },
    );
  });

  it("returns the same name inline and leaves the disposition alone", async () => {
    const result = await getPoDownloadUrl(poId, "inline");

    expect(result.fileName).toBe("PO-100151-Kenny-Day-Rising-DNB.pdf");
    expect(result.url).toBe("https://signed.test/url");
    expect(mocks.createSignedUrl).toHaveBeenCalledWith(
      `pos/${orderId}/${poId}.pdf`,
      300,
      {},
    );
  });

  it("gives every category/vendor PO of the order the same suffix", async () => {
    const first = await getPoDownloadUrl(poId, "download");

    state.rows.manufacture_pos = [
      poRow({ category: "blind", vendor_name: "Blind Co" }),
    ];
    const second = await getPoDownloadUrl(poId, "download");

    expect(first.fileName).toBe("PO-100151-Kenny-Day-Rising-DNB.pdf");
    // A blind-only document still names the whole order's contents.
    expect(second.fileName).toBe("PO-100151-Kenny-Blinds-Blind-Co-DNB.pdf");
  });

  it("omits the suffix when no window carries a covering", async () => {
    state.rows.windows = [windowFlags(), windowFlags()];

    const result = await getPoDownloadUrl(poId, "download");

    expect(result.fileName).toBe("PO-100151-Kenny-Day-Rising.pdf");
  });

  it("scopes the flags query to the PO's order, not to the PO's own subset", async () => {
    await getPoDownloadUrl(poId, "download");

    const flagsQuery = state.queries.find((q) => q.table === "windows");
    expect(flagsQuery).toBeDefined();
    expect(flagsQuery!.joins).toEqual([
      ["rooms", "rooms.id", "windows.room_id"],
    ]);
    expect(flagsQuery!.filters).toEqual([
      ["rooms.order_id", "=", orderId],
    ]);
    // Only the order id — no vendor or category filter narrows the flags.
    expect(flagsQuery!.filters).toHaveLength(1);
  });
});

describe("getPoDownloadUrl failure paths", () => {
  it("still refuses a document that does not exist", async () => {
    state.rows.manufacture_pos = [];

    await expect(getPoDownloadUrl(poId, "download")).rejects.toThrow(
      "That purchase order no longer exists.",
    );
    expect(mocks.createSignedUrl).not.toHaveBeenCalled();
  });

  it("still enforces the ops/admin role before anything runs", async () => {
    mocks.requireRole.mockRejectedValue(new Error("not found"));

    await expect(getPoDownloadUrl(poId, "download")).rejects.toThrow(
      "not found",
    );
    expect(mocks.requireRole).toHaveBeenCalledWith(["ops", "admin"]);
    expect(mocks.createSignedUrl).not.toHaveBeenCalled();
  });
});

// Phase 18 §C: ops never reach a quote's purchase orders.
describe("getPoDownloadUrl ops visibility", () => {
  it.each(["quote", "declined"])("refuses ops a PO on a %s job without signing a URL", async (stage) => {
    state.rows.manufacture_pos = [poRow({ stage })];
    await expect(getPoDownloadUrl(poId, "download")).rejects.toThrow("That purchase order no longer exists.");
    expect(mocks.createSignedUrl).not.toHaveBeenCalled();
  });

  it("lets an admin download a PO whatever the stage", async () => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    state.rows.manufacture_pos = [poRow({ stage: "quote" })];
    await expect(getPoDownloadUrl(poId, "download")).resolves.toBeDefined();
  });
});
