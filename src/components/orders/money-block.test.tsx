import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("@/lib/actions/order-payments", () => ({
  recordBalancePayment: vi.fn(),
  recheckPayment: vi.fn(),
  listUnknownZohoPayments: vi.fn(),
  adoptZohoPayment: vi.fn(),
  voidPayment: vi.fn(),
  recordSettlement: vi.fn(),
  restoreVoidedPayment: vi.fn(),
}));

import type { LoadedOrderMoney, OrderPaymentRow } from "@/lib/payments/money";
import { MoneyBlock } from "./money-block";

function money(overrides: Partial<LoadedOrderMoney> = {}): LoadedOrderMoney {
  return {
    orderId: "order-1",
    quotedCents: 236500,
    invoicedCents: 236500,
    invoiceNumber: "INV-2365",
    zohoInvoiceReady: true,
    basisCents: 236500,
    paidCents: 100000,
    outstandingCents: 136500,
    invoiceMismatch: false,
    inFlight: false,
    invoicePresent: true,
    invoiceUnresolved: false,
    payments: [],
    ...overrides,
  };
}

function payment(overrides: Partial<OrderPaymentRow>): OrderPaymentRow {
  return {
    id: crypto.randomUUID(),
    order_id: "order-1",
    kind: "balance",
    amount_cents: 100000,
    received_on: "2026-12-15",
    source: "crm_recorded",
    state: "linked",
    claim_token: null,
    reference: null,
    submission_key: null,
    zoho_payment_id: null,
    zoho_payment_number: null,
    note: null,
    recorded_by: "user-1",
    created_at: new Date("2026-12-15T00:00:00Z"),
    updated_at: new Date("2026-12-15T00:00:00Z"),
    voided_at: null,
    voided_by: null,
    void_reason: null,
    ...overrides,
  } as OrderPaymentRow;
}

describe("MoneyBlock", () => {
  it("shows only the quote amount and deposit to collect for quote-stage jobs", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock money={money()} status="quotation_sent" stage="quote" depositCents={50000} isAdmin={false} />,
    );

    expect(html).toContain("Price &amp; payments");
    expect(html).toContain("Deposit to collect");
    expect(html).toContain("S$500");
    expect(html).not.toContain("Outstanding");
    expect(html).not.toContain("Record balance");
  });

  it("renders payment rows, in-flight wording and only the in-flight admin controls", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          inFlight: true,
          payments: [
            payment({ kind: "deposit", source: "zoho", zoho_payment_number: "PAY-10" }),
            payment({ state: "uncertain", reference: "CRM-DW-BAL-1" }),
          ],
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Zoho payment PAY-10");
    expect(html).toContain("Unconfirmed");
    expect(html).toContain("Not confirmed with Zoho yet");
    expect(html).toContain("not counted");
    expect(html).toContain("No second payment will be created.");
    expect(html).toContain("Blocks completion");
    expect(html).toContain("Check again");
    expect(html).toContain('aria-label="Void balance S$1,000"');
    expect(html).not.toContain("data-action-placeholder");
    expect(html).not.toContain("Record balance");
    expect(html).not.toContain("Check Zoho");
    expect(html).not.toContain("Record settlement");
  });

  it("shows the mismatch banner and hides balance and settlement actions", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({ invoicedCents: 240000, invoiceMismatch: true })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Zoho invoice S$2,400 differs from the order price S$2,365. Reconcile them before recording a balance.");
    expect(html).toContain("Check Zoho");
    expect(html).not.toContain("Record balance");
    expect(html).not.toContain("Record settlement");
  });

  it("shows an unresolved invoice and blocks CRM-only balance entry", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          invoicedCents: null,
          invoiceNumber: "INV-2365",
          invoicePresent: true,
          invoiceUnresolved: true,
          zohoInvoiceReady: false,
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Zoho invoice INV-2365 has an unfinished update");
    expect(html).toContain("will not treat it as absent");
    expect(html).not.toContain("Record balance");
    expect(html).not.toContain("Check Zoho");

    const withoutNumber = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          invoicedCents: null,
          invoiceNumber: null,
          invoicePresent: true,
          invoiceUnresolved: true,
          zohoInvoiceReady: false,
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );
    expect(withoutNumber).toContain("Invoice number unavailable");
    expect(withoutNumber).not.toContain("No Zoho invoice");
  });

  it("still offers CRM-only balance entry when the invoice is genuinely absent", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          invoicedCents: null,
          invoiceNumber: null,
          invoicePresent: false,
          invoiceUnresolved: false,
          zohoInvoiceReady: false,
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("No Zoho invoice");
    expect(html).toContain("Record balance");
    expect(html).not.toContain("unfinished update");
  });

  it("shows an unfinished invoice with no number or ID as pending, never absent, and suppresses settlement too", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          invoicedCents: null,
          invoiceNumber: null,
          invoicePresent: false,
          invoiceUnresolved: true,
          zohoInvoiceReady: false,
          payments: [payment({})],
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Zoho invoice pending");
    expect(html).not.toContain("No Zoho invoice");
    expect(html).toContain("A Zoho invoice operation is unfinished");
    expect(html).not.toContain("Record balance");
    expect(html).not.toContain("Record settlement");
    expect(html).toContain("Recorded in CRM — Zoho invoice pending");
    expect(html).not.toContain("Recorded in CRM — no Zoho invoice");
  });

  it("offers settlement for a reconciled invoice with an outstanding balance", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money()}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Record settlement");
  });

  it("keeps the no-invoice receipt label for a genuinely absent invoice", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          invoicedCents: null,
          invoiceNumber: null,
          invoicePresent: false,
          invoiceUnresolved: false,
          zohoInvoiceReady: false,
          payments: [payment({})],
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Recorded in CRM — no Zoho invoice");
    expect(html).not.toContain("Zoho invoice pending");
  });

  it("treats a linked invoice without an available number as present when offering balance entry", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          invoiceNumber: null,
          invoicePresent: true,
          invoiceUnresolved: false,
          zohoInvoiceReady: true,
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Invoice number unavailable");
    expect(html).toContain("Record balance");
    expect(html).not.toContain("No Zoho invoice");
  });

  it("offers Undo void only on voided rows that were linked when voided", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          payments: [
            payment({ voided_at: new Date("2026-12-15T01:00:00Z"), void_reason: "Keyed twice" }),
            payment({ state: "uncertain", voided_at: new Date("2026-12-15T01:00:00Z"), void_reason: "Stuck claim" }),
          ],
        })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(html).toContain("Undo void");
    expect((html.match(/>Undo void</g) ?? []).length).toBe(1);
    expect(html).toContain("Voided: Keyed twice");
  });

  it("hides Undo void when restoration cannot currently succeed", () => {
    const voidedAt = new Date("2026-12-15T01:00:00Z");
    const renderRows = (payments: OrderPaymentRow[]) => renderToStaticMarkup(
      <MoneyBlock
        money={money({ payments })}
        status="installation_completed"
        stage="order"
        depositCents={100000}
        isAdmin
      />,
    );

    expect(renderRows([
      payment({ amount_cents: 136501, voided_at: voidedAt, void_reason: "Keyed twice" }),
    ])).not.toContain("Undo void");

    expect(renderRows([
      payment({ amount_cents: 100000, voided_at: voidedAt, void_reason: "Keyed twice" }),
      payment({ state: "uncertain", reference: "CRM-DW-BAL-1" }),
    ])).not.toContain("Undo void");

    expect(renderRows([
      payment({ kind: "deposit", amount_cents: 100000, voided_at: voidedAt, void_reason: "Keyed twice" }),
      payment({ kind: "deposit", amount_cents: 100000 }),
    ])).not.toContain("Undo void");
  });

  it("hides admin controls from non-admins and marks a settled zero balance", () => {
    const html = renderToStaticMarkup(
      <MoneyBlock
        money={money({
          paidCents: 236500,
          outstandingCents: 0,
          payments: [payment({ source: "admin_settlement", note: "Goodwill", amount_cents: 136500 })],
        })}
        status="completed"
        stage="order"
        depositCents={100000}
        isAdmin={false}
      />,
    );

    expect(html).toContain("Settled by admin: Goodwill");
    expect(html).toContain("Settled");
    expect(html).not.toContain("Record balance");
    expect(html).not.toContain("Void");
  });
});
