import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  compileQuery: vi.fn((node: unknown) => ({ query: node, sql: "", parameters: [] })),
  executeQuery: vi.fn(),
}));

vi.mock("server-only", () => ({}));

import type { DB } from "@/lib/db/schema";
import {
  assertOrderAmountWritesOpen,
  CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR,
  CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR,
  LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR,
  ORDER_PAYMENT_AMOUNT_WRITE_ERROR,
  orderAmountsChanged,
  orderAmountWriteRefusal,
  PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR,
  ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR,
} from "./amount-write-guard";

const current = { price_quoted_cents: 100_000, deposit_cents: 30_000 };

describe("orderAmountsChanged", () => {
  it("is false when the form rewrites the same commercial amounts", () => {
    expect(orderAmountsChanged(current, { priceQuotedCents: 100_000, depositCents: 30_000 })).toBe(false);
    expect(orderAmountsChanged(current, {})).toBe(false);
  });

  it.each([
    [{ priceQuotedCents: 100_001 }, true],
    [{ depositCents: 30_001 }, true],
    [{ priceQuotedCents: 100_000, depositCents: 30_000 }, false],
  ] as const)("detects the actual amount delta %#", (next, expected) => {
    expect(orderAmountsChanged(current, next)).toBe(expected);
  });
});

function fakeExecutor(blocker: string | null) {
  mocks.compileQuery.mockClear();
  mocks.executeQuery.mockReset().mockResolvedValue({ rows: [{ blocker }] });
  type Builder = {
    select: () => Builder;
    where: () => Builder;
    forUpdate: () => Builder;
    executeTakeFirst: () => Promise<typeof current>;
  };
  const builder: Builder = {
    select: () => builder,
    where: () => builder,
    forUpdate: () => builder,
    executeTakeFirst: async () => current,
  };
  const queryExecutor = {
    compileQuery: mocks.compileQuery,
    transformQuery: (node: unknown) => node,
    executeQuery: mocks.executeQuery,
  };
  const executor = {
    selectFrom: () => builder,
    getExecutor: () => queryExecutor,
  };
  return executor as unknown as import("kysely").Transaction<DB>;
}

describe("assertOrderAmountWritesOpen", () => {
  it("does not ask the database guard when only non-price fields are being saved", async () => {
    const executor = fakeExecutor("ledger_deposit");

    await expect(assertOrderAmountWritesOpen(executor, "order-1", {
      priceQuotedCents: current.price_quoted_cents,
      depositCents: current.deposit_cents,
    })).resolves.toBeUndefined();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it("refuses an actual amount change while the ledger deposit claim is in flight", async () => {
    const executor = fakeExecutor("ledger_deposit");

    await expect(assertOrderAmountWritesOpen(executor, "order-1", { priceQuotedCents: 101_000 }))
      .rejects.toThrow(LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR);
  });

  it("refuses an actual amount change while an order payment is in flight", async () => {
    const executor = fakeExecutor("order_payment");

    await expect(assertOrderAmountWritesOpen(executor, "order-1", { depositCents: 31_000 }))
      .rejects.toThrow(ORDER_PAYMENT_AMOUNT_WRITE_ERROR);
  });

  it("allows an actual amount change when no payment is in flight", async () => {
    const executor = fakeExecutor(null);

    await expect(assertOrderAmountWritesOpen(executor, "order-1", { priceQuotedCents: 101_000 }))
      .resolves.toBeUndefined();
  });

  it.each([
    ["price_below_paid", PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR],
    ["zoho_deposit", ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR],
    ["crm_deposit_zero", CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR],
    ["crm_deposit_mismatch", CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR],
  ] as const)("refuses an unsafe direct write with the actionable %s guidance", async (blocker, message) => {
    const executor = fakeExecutor(blocker);

    await expect(assertOrderAmountWritesOpen(executor, "order-1", { depositCents: 31_000 }))
      .rejects.toThrow(message);
  });

  it("passes the merged next amounts to the database guard so it can judge the edit", async () => {
    const executor = fakeExecutor(null);

    await assertOrderAmountWritesOpen(executor, "order-1", { priceQuotedCents: 90_000 });

    const serialised = JSON.stringify(mocks.compileQuery.mock.calls.map(([node]) => node));
    expect(serialised).toContain("order-1");
    expect(serialised).toContain("order_amount_write_blocker");
    // The unchanged deposit is merged from the locked row, not left undefined.
    expect(serialised).toContain("90000");
    expect(serialised).toContain("30000");
  });
});

describe("orderAmountWriteRefusal", () => {
  it("uses the invoice-workspace instruction only for a ledger deposit claim", () => {
    expect(orderAmountWriteRefusal("ledger_deposit")).toBe(LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR);
    expect(orderAmountWriteRefusal("order_payment")).toBe(ORDER_PAYMENT_AMOUNT_WRITE_ERROR);
  });

  it("maps each unsafe direct write to its own actionable refusal", () => {
    expect(orderAmountWriteRefusal("price_below_paid")).toBe(PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR);
    expect(orderAmountWriteRefusal("price_below_paid")).toContain("paid");
    expect(orderAmountWriteRefusal("zoho_deposit")).toBe(ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR);
    expect(orderAmountWriteRefusal("zoho_deposit")).toContain("Zoho Books");
    expect(orderAmountWriteRefusal("crm_deposit_zero")).toBe(CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR);
    expect(orderAmountWriteRefusal("crm_deposit_zero")).toContain("Void the deposit");
    expect(orderAmountWriteRefusal("crm_deposit_mismatch")).toBe(CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR);
    expect(orderAmountWriteRefusal("crm_deposit_mismatch")).toContain("Edit payment");
  });
});
