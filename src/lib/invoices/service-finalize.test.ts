import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: {} }));

const mocks = vi.hoisted(() => ({
  sqlRows: vi.fn(),
}));

vi.mock("kysely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("kysely")>();
  return {
    ...actual,
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      execute: async () => ({ rows: mocks.sqlRows(strings.join("?"), values) ?? [] }),
    }),
  };
});

import { finalizeVerifiedDeposit } from "./service";

const commercial = {
  lines: [{
    itemId: null,
    name: "Curtain",
    description: "",
    quantity: "1",
    rateCents: 100000,
    discountCents: 0,
    discountInput: "0%",
    totalCents: 100000,
    taxId: null,
    taxPercent: "0",
  }],
  totalCents: 100000,
  taxCents: 0,
  shippingCents: 0,
  adjustmentCents: 0,
  documentDiscountCents: 0,
  taxes: [],
};

function context() {
  return {
    order: {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      display_id: "DW-2026-0001",
      price_quoted_cents: 100000,
      deposit_cents: 50000,
    },
    organizationId: "org-1",
    customerId: "zoho-customer-1",
    crm: commercial,
    session: { user: { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } },
  } as unknown as Parameters<typeof finalizeVerifiedDeposit>[0];
}

function insertDepositRows(rows: Array<{ id: string }>) {
  mocks.sqlRows.mockImplementation((text: string) => {
    if (text.includes("select order_id from public.order_invoice_ledger")) return [];
    if (text.startsWith("insert into public.order_invoice_ledger")) return [];
    if (text.startsWith("update public.order_invoice_ledger")) return [];
    if (text.includes("kind='deposit' and zoho_payment_id")) return [];
    if (text.includes("source='crm_recorded'")) return [];
    if (text.startsWith("select id from public.order_payments where reference=")) return [];
    if (text.startsWith("insert into public.order_payments")) return rows;
    if (text.startsWith("select public.confirm_order_invoice_deposit")) return [];
    if (text.startsWith("insert into public.order_invoice_audit")) return [];
    throw new Error(`Unexpected SQL: ${text}`);
  });
}

async function finalize() {
  await finalizeVerifiedDeposit(
    context(),
    {} as Parameters<typeof finalizeVerifiedDeposit>[1],
    { invoice_id: "invoice-1", invoice_number: "INV-1" },
    "zoho-payment-1",
    "PAY-1",
    "deposit_verified",
  );
}

describe("finalizeVerifiedDeposit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("logs a warning when the dual-write deposit insert is suppressed by a conflict", async () => {
    insertDepositRows([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await finalize();

    expect(warn).toHaveBeenCalledWith("finalizeVerifiedDeposit inserted no deposit row for order aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa and Zoho payment zoho-payment-1");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("does not warn when the dual-write deposit row is inserted", async () => {
    insertDepositRows([{ id: "payment-row-1" }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await finalize();

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
