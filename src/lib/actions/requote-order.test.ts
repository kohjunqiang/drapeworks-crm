import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  computeOrderQuote: vi.fn(),
  transaction: vi.fn(),
  selectFrom: vi.fn(),
  assertOrderAmountWritesOpen: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/pricing/order-quote", () => ({
  computeOrderQuote: mocks.computeOrderQuote,
  loadCurtainRates: vi.fn(),
}));
vi.mock("@/lib/payments/amount-write-guard", () => ({
  assertOrderAmountWritesOpen: mocks.assertOrderAmountWritesOpen,
}));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    selectFrom: mocks.selectFrom,
    transaction: mocks.transaction,
  },
}));

import { requoteOrder } from "./orders";

const ORDER_ID = "a31fd642-0fe2-4066-9762-880b0e023471";

type Row = Record<string, unknown>;

type Chain = {
  select: () => Chain;
  where: () => Chain;
  forUpdate: () => Chain;
  set: (values: Row) => Chain;
  execute: () => Promise<unknown[]>;
  executeTakeFirst: () => Promise<Row | undefined>;
};

function builder(result: Row | undefined, writes: Row[]): Chain {
  const chain: Chain = {
    select: () => chain,
    where: () => chain,
    forUpdate: () => chain,
    set: (values: Row) => {
      writes.push(values);
      return chain;
    },
    execute: async () => [],
    executeTakeFirst: async () => result,
  };
  return chain;
}

describe("requoteOrder payment amount guard", () => {
  const order = {
    id: ORDER_ID,
    consultant_id: "admin-1",
    current_status: "quotation_sent",
    declined_at: null,
  };
  let writes: Row[];

  beforeEach(() => {
    vi.clearAllMocks();
    writes = [];
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "admin" } });
    mocks.computeOrderQuote.mockResolvedValue({ discountedSaleSgdCents: 101_000, pricingIssues: [] });
    mocks.selectFrom.mockImplementation(() => builder(order, writes));
    const trx = {
      selectFrom: () => builder(order, writes),
      updateTable: () => builder({}, writes),
    };
    mocks.transaction.mockReturnValue({ execute: async (callback: (tx: typeof trx) => unknown) => callback(trx) });
  });

  it("checks the projected price under the order lock before rewriting the quote", async () => {
    await requoteOrder(ORDER_ID);

    expect(mocks.assertOrderAmountWritesOpen).toHaveBeenCalledWith(expect.anything(), ORDER_ID, {
      priceQuotedCents: 101_000,
    });
    expect(writes).toContainEqual({
      price_quoted_cents: 101_000,
      price_calc_at_quote_cents: 101_000,
    });
  });

  it("does not rewrite the quote when the guard refuses", async () => {
    mocks.assertOrderAmountWritesOpen.mockRejectedValueOnce(new Error("payment in flight"));

    await expect(requoteOrder(ORDER_ID)).rejects.toThrow("payment in flight");
    expect(writes).toEqual([]);
  });
});
