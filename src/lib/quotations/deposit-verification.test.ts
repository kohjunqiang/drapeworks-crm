import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listZohoCustomerPayments: vi.fn(),
  getZohoCustomerPayment: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/zoho/books", () => ({
  listZohoCustomerPayments: mocks.listZohoCustomerPayments,
  getZohoCustomerPayment: mocks.getZohoCustomerPayment,
}));

import { findDepositPayment, verifyExistingDepositPayment } from "./deposit-verification";

const input = {
  customerId: "customer-1",
  invoiceId: "invoice-1",
  invoiceNumber: "INV-1",
  amountCents: 10000,
  referenceNumber: "CRM-DW-2026-0001-DEPOSIT",
  accountId: "account-1",
};

function payment(overrides: Record<string, unknown>) {
  return {
    payment_id: "pay-deposit",
    payment_number: "PAY-1",
    customer_id: "customer-1",
    reference_number: input.referenceNumber,
    amount: 100,
    payment_mode: "PayNow",
    account_id: "account-1",
    invoices: [{ invoice_id: "invoice-1", amount_applied: 100 }],
    ...overrides,
  };
}

const deposit = payment({});
const balance = payment({
  payment_id: "pay-balance",
  payment_number: "PAY-2",
  reference_number: "CRM-DW-2026-0001-BAL-1",
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listZohoCustomerPayments.mockResolvedValue([
    { payment_id: balance.payment_id },
    { payment_id: deposit.payment_id },
  ]);
  mocks.getZohoCustomerPayment.mockImplementation(async (id: string) => {
    if (id === balance.payment_id) return balance;
    if (id === deposit.payment_id) return deposit;
    throw new Error(`unexpected payment ${id}`);
  });
});

describe("findDepositPayment known payments", () => {
  it("ignores a known balance payment allocated to the same invoice and still finds the deposit", async () => {
    await expect(findDepositPayment({
      ...input,
      known: { ids: [balance.payment_id], references: [] },
    })).resolves.toEqual({ payment_id: deposit.payment_id, payment_number: deposit.payment_number });
  });

  it("ignores a payment carrying a known balance reference", async () => {
    const unknownIdBalance = { ...balance, payment_id: "pay-not-in-order-payments" };
    mocks.listZohoCustomerPayments.mockResolvedValue([
      { payment_id: unknownIdBalance.payment_id },
      { payment_id: deposit.payment_id },
    ]);
    mocks.getZohoCustomerPayment.mockImplementation(async (id: string) => {
      if (id === unknownIdBalance.payment_id) return unknownIdBalance;
      if (id === deposit.payment_id) return deposit;
      throw new Error(`unexpected payment ${id}`);
    });

    await expect(findDepositPayment({
      ...input,
      known: { ids: [], references: [balance.reference_number] },
    })).resolves.toEqual({ payment_id: deposit.payment_id, payment_number: deposit.payment_number });
  });

  it("still rejects the same two payments when neither is known", async () => {
    await expect(findDepositPayment(input)).rejects.toThrow("Multiple Zoho payments are applied to this invoice");
  });

  it("verifyExistingDepositPayment uses the known filter before comparing the stored deposit", async () => {
    await expect(verifyExistingDepositPayment({
      ...input,
      storedPaymentId: deposit.payment_id,
      known: { ids: [], references: [balance.reference_number] },
    })).resolves.toEqual({ payment_id: deposit.payment_id, payment_number: deposit.payment_number });
  });

});
