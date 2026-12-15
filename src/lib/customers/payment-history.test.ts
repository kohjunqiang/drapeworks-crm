import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { LoadedOrderMoney, OrderPaymentRow } from "@/lib/payments/money";
import { customerJobPaymentSummary, eligiblePaymentHistoryOrderIds } from "./payment-history";

function payment(overrides: Partial<OrderPaymentRow>): OrderPaymentRow {
  return {
    id: "payment-internal-id",
    order_id: "order-1",
    kind: "balance",
    amount_cents: 100000,
    received_on: "2026-12-15",
    source: "crm_recorded",
    state: "linked",
    claim_token: "claim-token-secret",
    reference: "CRM-DW-BAL-1",
    submission_key: "submission-key-secret",
    zoho_payment_id: "zoho-internal-id",
    zoho_payment_number: null,
    note: null,
    recorded_by: "recording-actor-id",
    created_at: new Date("2026-12-15T00:00:00Z"),
    updated_at: new Date("2026-12-15T00:00:00Z"),
    voided_at: null,
    voided_by: null,
    void_reason: null,
    ...overrides,
  } as OrderPaymentRow;
}

function money(payments: OrderPaymentRow[], overrides: Partial<LoadedOrderMoney> = {}): LoadedOrderMoney {
  return {
    orderId: "order-1",
    quotedCents: 240000,
    invoicedCents: 240000,
    invoiceNumber: "INV-1",
    zohoInvoiceReady: true,
    basisCents: 240000,
    paidCents: 100000,
    outstandingCents: 140000,
    invoiceMismatch: false,
    inFlight: false,
    invoicePresent: true,
    invoiceUnresolved: false,
    payments,
    ...overrides,
  };
}

describe("eligiblePaymentHistoryOrderIds", () => {
  it("keeps only submitted non-legacy Orders", () => {
    expect(eligiblePaymentHistoryOrderIds([
      { id: "draft-order", stage: "order", is_draft: true },
      { id: "sent-quote", stage: "quote", is_draft: false },
      { id: "declined-quote", stage: "declined", is_draft: false },
      { id: "legacy-order", stage: "order", is_draft: false },
      { id: "eligible-order", stage: "order", is_draft: false },
      { id: "eligible-order", stage: "order", is_draft: false },
    ], new Set(["legacy-order"]))).toEqual(["eligible-order"]);
  });
});

describe("customerJobPaymentSummary", () => {
  it("keeps display payment fields while dropping ids, tokens, submission keys and actor fields", () => {
    const summary = customerJobPaymentSummary(money([
      payment({ source: "zoho", zoho_payment_number: "PAY-22" }),
      payment({ state: "uncertain", claim_token: "uncertain-claim-secret" }),
    ]));

    expect(summary).toMatchObject({ paidCents: 100000, outstandingCents: 140000 });
    expect(Object.keys(summary).sort()).toEqual(["outstandingCents", "paidCents", "payments"]);
    expect(summary.payments).toHaveLength(2);
    expect(summary.payments[0]).toEqual({
      kind: "balance",
      amountCents: 100000,
      receivedOn: "2026-12-15",
      sourceLabel: "Zoho payment PAY-22",
      stateLabel: null,
      stateClassName: null,
      inFlight: false,
      voided: false,
      voidReason: null,
    });
    expect(summary.payments[1]).toMatchObject({
      sourceLabel: "Not confirmed with Zoho yet",
      stateLabel: "Unconfirmed",
      inFlight: true,
    });

    const serialised = JSON.stringify(summary);
    for (const internal of [
      "payment-internal-id",
      "claim-token-secret",
      "uncertain-claim-secret",
      "submission-key-secret",
      "zoho-internal-id",
      "recording-actor-id",
      "CRM-DW-BAL-1",
    ]) {
      expect(serialised).not.toContain(internal);
    }
  });

  it("labels a CRM receipt as pending when the invoice operation is unfinished with no invoice id", () => {
    const summary = customerJobPaymentSummary(money(
      [payment({})],
      { invoiceNumber: null, invoicePresent: false, invoiceUnresolved: true, zohoInvoiceReady: false },
    ));

    expect(summary.payments[0].sourceLabel).toBe("Recorded in CRM — Zoho invoice pending");
  });

  it("keeps the genuinely absent and resolved-present receipt labels distinct", () => {
    const absent = customerJobPaymentSummary(money(
      [payment({})],
      { invoiceNumber: null, invoicePresent: false, invoiceUnresolved: false, zohoInvoiceReady: false },
    ));
    const present = customerJobPaymentSummary(money([payment({})]));

    expect(absent.payments[0].sourceLabel).toBe("Recorded in CRM — no Zoho invoice");
    expect(present.payments[0].sourceLabel).toBe("Recorded in CRM");
  });

  it("omits released ledger rows and keeps voided rows in their display state", () => {
    const summary = customerJobPaymentSummary(money([
      payment({ state: "released" }),
      payment({
        voided_at: new Date("2026-12-16T00:00:00Z"),
        voided_by: "voiding-actor-id",
        void_reason: "Keyed twice",
      }),
    ]));

    expect(summary.payments).toHaveLength(1);
    expect(summary.payments[0]).toMatchObject({
      voided: true,
      stateLabel: "Voided",
      voidReason: "Keyed twice",
    });
    expect(JSON.stringify(summary)).not.toContain("voiding-actor-id");
  });
});
