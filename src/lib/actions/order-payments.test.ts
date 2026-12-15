import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  loadIsLegacyOrder: vi.fn(),
  loadOrderMoney: vi.fn(),
  depositPaymentInFlight: vi.fn(),
  assertZohoConnectionWritable: vi.fn(),
  assertZohoCustomerPaymentsReady: vi.fn(),
  getZohoInvoice: vi.fn(),
  listZohoCustomerPayments: vi.fn(),
  listZohoInvoicePayments: vi.fn(),
  getZohoCustomerPayment: vi.fn(),
  createZohoCustomerPayment: vi.fn(),
  findZohoPaymentsByReference: vi.fn(),
  getZohoDepositPaymentConfig: vi.fn(),
  sqlRows: vi.fn(),
  sqlStatements: [] as { text: string; values: unknown[] }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/payments/legacy", () => ({ loadIsLegacyOrder: mocks.loadIsLegacyOrder }));
vi.mock("@/lib/payments/money", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payments/money")>()),
  loadOrderMoney: mocks.loadOrderMoney,
}));
vi.mock("@/lib/invoices/payment-guard", () => ({ depositPaymentInFlight: mocks.depositPaymentInFlight }));
vi.mock("@/lib/zoho/connection", () => ({ assertZohoConnectionWritable: mocks.assertZohoConnectionWritable }));
vi.mock("@/lib/zoho/books", async () => {
  const { UserFacingError } = await import("@/lib/user-facing-error");
  class ZohoRequestRejectedError extends UserFacingError {}
  class ZohoRequestUncertainError extends Error {}
  return {
    assertZohoCustomerPaymentsReady: mocks.assertZohoCustomerPaymentsReady,
    createZohoCustomerPayment: mocks.createZohoCustomerPayment,
    findZohoPaymentsByReference: mocks.findZohoPaymentsByReference,
    getZohoDepositPaymentConfig: mocks.getZohoDepositPaymentConfig,
    getZohoInvoice: mocks.getZohoInvoice,
    getZohoCustomerPayment: mocks.getZohoCustomerPayment,
    listZohoCustomerPayments: mocks.listZohoCustomerPayments,
    listZohoInvoicePayments: mocks.listZohoInvoicePayments,
    ZohoRequestRejectedError,
    ZohoRequestUncertainError,
  };
});
vi.mock("kysely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("kysely")>();
  return {
    ...actual,
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      execute: async () => {
        const text = strings.join("?");
        mocks.sqlStatements.push({ text, values });
        return { rows: mocks.sqlRows(text, values) ?? [] };
      },
    }),
  };
});

import { recheckPayment, recordBalancePayment } from "./order-payments";
import { ledgerInvoiceOperationUnresolved } from "@/lib/payments/balance";
import { ZohoRequestRejectedError } from "@/lib/zoho/books";

const orderId = "a31fd642-0fe2-4066-9762-880b0e023471";
const actorId = "b482b9d1-1f82-4f8f-a979-a9c1f9aa21a8";
const recheckPaymentId = "22222222-2222-4222-8222-222222222222";
const recheckClaimToken = "11111111-1111-4111-8111-111111111111";
const submissionKey = "33333333-3333-4333-8333-333333333333";

type FakePayment = {
  id: string;
  order_id: string;
  kind: string;
  amount_cents: number;
  received_on: string;
  source: string;
  state: string;
  claim_token: string | null;
  reference: string | null;
  zoho_payment_id: string | null;
  zoho_payment_number: string | null;
  note: string | null;
  submission_key: string | null;
  recorded_by: string;
  created_at: Date;
  updated_at: Date;
  voided_at: Date | null;
};

type FakeState = {
  order: {
    id: string;
    display_id: string;
    current_status: string;
    stage: string;
    deposit_cents: number;
    is_draft: boolean;
  } | null;
  ledger: {
    order_id: string;
    invoice_id: string | null;
    invoice_number: string | null;
    invoice_state: string;
    customer_id: string | null;
    legacy_unresolved: boolean;
    claim_token: string | null;
    claim_kind: string | null;
  } | null;
  money: {
    orderId: string;
    quotedCents: number;
    invoicedCents: number | null;
    invoiceNumber: string | null;
    zohoInvoiceReady: boolean;
    basisCents: number;
    paidCents: number;
    outstandingCents: number;
    invoiceMismatch: boolean;
    inFlight: boolean;
    invoicePresent: boolean;
    invoiceUnresolved: boolean;
    payments: Record<string, unknown>[];
  };
  payments: FakePayment[];
  events: { order_id: string; status: string; note: string; created_by: string }[];
  paymentSequence: number;
  throwOnNextPaymentInsert: unknown;
  throwOnLinkedUpdate: boolean;
  missNextClaimRevalidation: boolean;
};

let state: FakeState;
let currentRole = "admin";

function generatedPaymentId() {
  state.paymentSequence += 1;
  return `00000000-0000-4000-8000-${String(state.paymentSequence).padStart(12, "0")}`;
}

function paymentRow(overrides: Partial<FakePayment> = {}): FakePayment {
  return {
    id: generatedPaymentId(),
    order_id: orderId,
    kind: "balance",
    amount_cents: 150000,
    received_on: "2026-12-15",
    source: "zoho",
    state: "pending",
    claim_token: recheckClaimToken,
    reference: "CRM-DW-2026-0001-BAL-1",
    zoho_payment_id: null,
    zoho_payment_number: null,
    note: null,
    submission_key: null,
    recorded_by: actorId,
    created_at: new Date(Date.now() - 5 * 60 * 1000),
    updated_at: new Date(Date.now() - 5 * 60 * 1000),
    voided_at: null,
    ...overrides,
  };
}

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function insertPayment(text: string, values: unknown[]) {
  if (state.throwOnNextPaymentInsert) {
    const error = state.throwOnNextPaymentInsert;
    state.throwOnNextPaymentInsert = undefined;
    throw error;
  }
  const zohoClaim = normalize(text).includes("claim_token");
  const row = zohoClaim
    ? paymentRow({
        id: generatedPaymentId(),
        order_id: String(values[0]),
        amount_cents: Number(values[1]),
        received_on: String(values[2]),
        source: "zoho",
        state: "pending",
        claim_token: String(values[3]),
        reference: String(values[4]),
        note: values[5] == null ? null : String(values[5]),
        submission_key: values[7] == null ? null : String(values[7]),
        recorded_by: String(values[6]),
        created_at: new Date(),
      })
    : paymentRow({
        id: generatedPaymentId(),
        order_id: String(values[0]),
        amount_cents: Number(values[1]),
        received_on: String(values[2]),
        source: "crm_recorded",
        state: "linked",
        claim_token: null,
        reference: null,
        note: values[3] == null ? null : String(values[3]),
        submission_key: values[5] == null ? null : String(values[5]),
        recorded_by: String(values[4]),
        created_at: new Date(),
      });
  state.payments.push(row);
  return [{ id: row.id }];
}

function updatePayments(where: (payment: FakePayment) => boolean, set: Partial<FakePayment>) {
  const row = state.payments.find(where);
  if (!row) return [];
  Object.assign(row, set);
  return [{ id: row.id }];
}

function sqlRows(text: string, values: unknown[]) {
  const query = normalize(text);
  if (query.startsWith("select id, display_id, current_status, stage, deposit_cents, is_draft from public.orders")) {
    return state.order ? [state.order] : [];
  }
  if (query.startsWith("select order_id, invoice_id, invoice_number, invoice_state, customer_id, legacy_unresolved")) {
    return state.ledger ? [state.ledger] : [];
  }
  if (query.startsWith("select id, order_id, kind, amount_cents, received_on::text as received_on, source, state, reference, note, submission_key, voided_at from public.order_payments")) {
    const row = state.payments.find((payment) => payment.submission_key === values[0]);
    return row ? [row] : [];
  }
  if (query.startsWith("select count(*)::integer as count from public.order_payments")) {
    const count = state.payments.filter((payment) =>
      payment.order_id === values[0] && payment.reference?.includes("-BAL-"),
    ).length;
    return [{ count }];
  }
  if (query.startsWith("insert into public.order_payments")) {
    return insertPayment(text, values);
  }
  if (query.startsWith("insert into public.order_status_events")) {
    state.events.push({
      order_id: String(values[0]),
      status: String(values[1]),
      note: String(values[2]),
      created_by: String(values[3]),
    });
    return [];
  }
  if (query.startsWith("update public.order_payments set updated_at = now()")) {
    if (state.missNextClaimRevalidation) {
      state.missNextClaimRevalidation = false;
      return [];
    }
    return updatePayments(
      (payment) => payment.id === values[0]
        && payment.claim_token === values[1]
        && payment.submission_key === values[2]
        && payment.order_id === values[3]
        && payment.amount_cents === Number(values[4])
        && payment.received_on === values[5]
        && payment.note === (values[6] == null ? null : String(values[6]))
        && payment.state === "pending"
        && payment.voided_at === null,
      { updated_at: new Date() },
    );
  }
  if (query.startsWith("update public.order_payments set state = 'pending'")) {
    return updatePayments(
      (payment) => payment.id === values[1]
        && payment.submission_key === values[2]
        && payment.order_id === values[3]
        && payment.amount_cents === Number(values[4])
        && payment.received_on === values[5]
        && payment.note === (values[6] == null ? null : String(values[6]))
        && payment.state === "released"
        && payment.voided_at === null,
      { state: "pending", claim_token: String(values[0]), updated_at: new Date() },
    );
  }
  if (query.startsWith("update public.order_payments set state = 'released'")) {
    updatePayments(
      (payment) => payment.id === values[0] && payment.claim_token === values[1] && payment.state === "pending" && payment.voided_at === null,
      { state: "released", claim_token: null },
    );
    return [];
  }
  if (query.startsWith("update public.order_payments set state = 'uncertain'")) {
    updatePayments(
      (payment) => payment.id === values[0] && payment.claim_token === values[1] && payment.state === "pending" && payment.voided_at === null,
      { state: "uncertain" },
    );
    return [];
  }
  if (query.startsWith("update public.order_payments set state = 'linked'")) {
    if (state.throwOnLinkedUpdate) throw new Error("database update failed");
    return updatePayments(
      (payment) => payment.id === values[2]
        && payment.claim_token === values[3]
        && ["pending", "uncertain"].includes(payment.state)
        && payment.voided_at === null,
      {
        state: "linked",
        claim_token: null,
        zoho_payment_id: String(values[0]),
        zoho_payment_number: values[1] == null ? null : String(values[1]),
      },
    );
  }
  if (query.startsWith("select o.id as locked_order_id")) {
    const row = state.payments.find((payment) => payment.id === values[0]);
    return row && state.order ? [{ ...row, locked_order_id: state.order.id }] : [];
  }
  if (query.startsWith("select id, order_id, kind, amount_cents, state, claim_token, reference, received_on::text as received_on")) {
    const row = state.payments.find((payment) => payment.id === values[0]);
    return row ? [row] : [];
  }
  return [];
}

function resetState() {
  state = {
    order: {
      id: orderId,
      display_id: "DW-2026-0001",
      current_status: "installation_completed",
      stage: "order",
      deposit_cents: 100000,
      is_draft: false,
    },
    ledger: {
      order_id: orderId,
      invoice_id: "invoice-1",
      invoice_number: "INV-1",
      invoice_state: "linked",
      customer_id: "zoho-customer-1",
      legacy_unresolved: false,
      claim_token: null,
      claim_kind: null,
    },
    money: {
      orderId,
      quotedCents: 300000,
      invoicedCents: 300000,
      invoiceNumber: "INV-1",
      zohoInvoiceReady: true,
      basisCents: 300000,
      paidCents: 100000,
      outstandingCents: 200000,
      invoiceMismatch: false,
      inFlight: false,
      invoicePresent: true,
      invoiceUnresolved: false,
      payments: [{
        id: "deposit-row",
        order_id: orderId,
        kind: "deposit",
        state: "linked",
        voided_at: null,
        zoho_payment_id: "zoho-deposit-1",
        reference: "CRM-DW-2026-0001-DEPOSIT",
      }],
    },
    payments: [],
    events: [],
    paymentSequence: 0,
    throwOnNextPaymentInsert: undefined,
    throwOnLinkedUpdate: false,
    missNextClaimRevalidation: false,
  };
}

const input = {
  orderId,
  amountCents: 150000,
  receivedOn: "2026-12-15",
  note: "Bank transfer",
  submissionKey,
};

function zohoPayment(overrides: Record<string, unknown> = {}) {
  return {
    payment_id: "zoho-balance-1",
    payment_number: "PAY-101",
    customer_id: "zoho-customer-1",
    amount: 1500,
    reference_number: "CRM-DW-2026-0001-BAL-1",
    invoices: [{ invoice_id: "invoice-1", amount_applied: 1500 }],
    ...overrides,
  };
}

function setupZohoSuccess() {
  mocks.getZohoInvoice.mockResolvedValue({ invoice_id: "invoice-1", customer_id: "zoho-customer-1", balance: 2000 });
  mocks.listZohoCustomerPayments.mockResolvedValue([]);
  mocks.listZohoInvoicePayments.mockResolvedValue([]);
  mocks.createZohoCustomerPayment.mockResolvedValue(zohoPayment());
  mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment()]);
}

async function record() {
  return recordBalancePayment(input);
}

function reflectBalanceInMoney(row: FakePayment) {
  state.money.payments.push({ ...row });
  state.money.paidCents += row.amount_cents;
  state.money.outstandingCents -= row.amount_cents;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sqlStatements.length = 0;
  resetState();
  currentRole = "admin";

  const trx = { transaction: true };
  mocks.transaction.mockReturnValue({ execute: async (callback: (tx: typeof trx) => unknown) => callback(trx) });
  mocks.requireRole.mockImplementation(async (allowed: string[]) => {
    if (!allowed.includes(currentRole)) throw new Error("Not found");
    return { user: { id: actorId }, profile: { role: currentRole } };
  });
  mocks.loadIsLegacyOrder.mockResolvedValue(false);
  mocks.loadOrderMoney.mockImplementation(async () => state.money);
  mocks.depositPaymentInFlight.mockResolvedValue(false);
  mocks.assertZohoConnectionWritable.mockResolvedValue(undefined);
  mocks.assertZohoCustomerPaymentsReady.mockResolvedValue(undefined);
  mocks.getZohoDepositPaymentConfig.mockReturnValue({ accountId: "account-1", paymentMode: "PayNow" });
  setupZohoSuccess();
  mocks.sqlRows.mockImplementation(sqlRows);
});

describe("ledgerInvoiceOperationUnresolved", () => {
  const base: {
    invoice_id: string | null;
    invoice_state: string;
    legacy_unresolved: boolean;
    claim_token: string | null;
    claim_kind: string | null;
  } = {
    invoice_id: "invoice-1",
    invoice_state: "linked",
    legacy_unresolved: false,
    claim_token: null,
    claim_kind: null,
  };

  const cases: Array<[string, Partial<typeof base> | null, boolean]> = [
    ["a pending existing invoice", { invoice_state: "pending" }, true],
    ["an uncertain existing invoice", { invoice_state: "uncertain" }, true],
    ["a non-payment invoice claim", { claim_token: recheckClaimToken, claim_kind: "update" }, true],
    ["an invoice claim without a kind", { claim_token: recheckClaimToken, claim_kind: null }, true],
    ["a payment-only claim", { claim_token: recheckClaimToken, claim_kind: "payment" }, false],
    ["a linked invoice without a claim", {}, false],
    ["no ledger row", null, false],
  ];
  it.each(cases)("classifies %s", (_label, patch, expected) => {
    const ledger = patch === null ? null : { ...base, ...patch };
    expect(ledgerInvoiceOperationUnresolved(ledger)).toBe(expected);
  });

  it("classifies unfinished invoice creation when no invoice id exists", () => {
    expect(ledgerInvoiceOperationUnresolved({
      invoice_id: null,
      invoice_state: "pending",
      legacy_unresolved: false,
      claim_token: recheckClaimToken,
      claim_kind: "create",
    })).toBe(true);
    expect(ledgerInvoiceOperationUnresolved({
      invoice_id: null,
      invoice_state: "idle",
      legacy_unresolved: false,
      claim_token: null,
      claim_kind: null,
    })).toBe(false);
  });
});

describe("recordBalancePayment access and validation refusals", () => {
  it.each(["ops", "consultant"])("refuses a %s before touching the order", async (role) => {
    currentRole = role;
    await expect(record()).rejects.toThrow("Not found");
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expect(state.payments).toEqual([]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses legacy orders with the old-checkbox wording", async () => {
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "Payments for this order are handled the old way. Use the tick box at completion." });
    expect(state.payments).toEqual([]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it.each([
    ["quote stage", { stage: "quote", current_status: "deposit_received" }],
    ["before deposit", { stage: "order", current_status: "quotation_sent" }],
    ["draft", { stage: "order", current_status: "deposit_received", is_draft: true }],
  ])("refuses %s orders", async (_label, orderPatch) => {
    state.order = { ...state.order!, ...orderPatch };
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "This order is not ready for a balance payment." });
    expect(state.payments).toEqual([]);
  });

  it("refuses a positive-deposit order with no deposit row in any state", async () => {
    state.money.payments = [];
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "This order has no deposit on record. Undo the void or ask for help." });
    expect(state.payments).toEqual([]);
  });

  it("uses the mismatch wording with the invoice and order amounts", async () => {
    state.money.invoiceMismatch = true;
    state.money.invoicedCents = 310000;
    const result = await record();
    expect(result).toMatchObject({
      ok: false,
      error: "The Zoho invoice is S$3,100 but the order price is S$3,000. Make them match before recording a balance.",
    });
  });

  it("uses the overpay wording with the outstanding amount", async () => {
    const result = await recordBalancePayment({ ...input, amountCents: 200001 });
    expect(result).toMatchObject({
      ok: false,
      error: "That is more than the S$2,000 still owed. Record S$2,000 and handle the extra in Zoho Books.",
    });
  });

  it("refuses a received date after today in Singapore before touching the order", async () => {
    const result = await recordBalancePayment({ ...input, receivedOn: "2999-01-01" });
    expect(result).toMatchObject({ ok: false, error: "The date cannot be after today" });
    expect(state.payments).toEqual([]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("requires the client submission UUID before touching the order", async () => {
    const withoutKey = { ...input } as Partial<typeof input>;
    delete withoutKey.submissionKey;

    const result = await recordBalancePayment(withoutKey);

    expect(result.ok).toBe(false);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(state.payments).toEqual([]);
  });

  it("refuses while an order_payments row is in flight", async () => {
    state.money.payments.push({ kind: "balance", state: "pending", voided_at: null });
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses while the ledger deposit payment claim is in flight", async () => {
    mocks.depositPaymentInFlight.mockResolvedValue(true);
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("maps the one-in-flight unique violation to the refresh wording", async () => {
    state.throwOnNextPaymentInsert = Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "order_payments_one_in_flight",
    });
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
  });

  it("maps a submission-key unique violation to an explicit conflict without sending", async () => {
    state.throwOnNextPaymentInsert = Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "order_payments_submission_key_unique",
    });

    const result = await record();

    expect(result).toMatchObject({
      ok: false,
      submissionConflict: true,
      error: "This receipt was already submitted. Refresh before recording it again.",
    });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses a linked invoice that is not zoho_invoice_ready", async () => {
    state.money.zohoInvoiceReady = false;
    const result = await record();
    expect(result).toMatchObject({ ok: false, error: "An earlier Zoho invoice operation must be reconciled before recording a balance." });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  const unresolvedLedgerCases: Array<[string, Partial<NonNullable<FakeState["ledger"]>>]> = [
    ["an invoice update claim with the existing invoice id", {
      invoice_id: "invoice-1",
      invoice_number: "INV-1",
      invoice_state: "pending",
    }],
    ["an uncertain invoice update with the existing invoice id", {
      invoice_id: "invoice-1",
      invoice_number: "INV-1",
      invoice_state: "uncertain",
    }],
    ["an unfinished invoice creation without an invoice id", {
      invoice_id: null,
      invoice_number: null,
      invoice_state: "pending",
    }],
  ];
  it.each(unresolvedLedgerCases)("blocks the CRM-only fallback for %s", async (_label, ledgerPatch) => {
    state.ledger = { ...state.ledger!, ...ledgerPatch };

    const result = await record();

    expect(result).toMatchObject({
      ok: false,
      error: "An earlier Zoho invoice operation must be reconciled before recording a balance.",
    });
    expect(state.payments).toEqual([]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });
});

describe("recordBalancePayment Zoho branch", () => {
  it("creates, verifies and links a balance payment, writing the payment timeline note", async () => {
    const result = await record();

    expect(result).toMatchObject({
      ok: true,
      orderId,
      reference: "CRM-DW-2026-0001-BAL-1",
      source: "zoho",
    });
    expect(mocks.assertZohoConnectionWritable).toHaveBeenCalledTimes(1);
    expect(mocks.sqlStatements[0]?.text).toContain("from public.orders");
    expect(mocks.sqlStatements[0]?.text).toContain("for update");
    expect(mocks.assertZohoCustomerPaymentsReady).toHaveBeenCalledTimes(1);
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledWith(expect.objectContaining({
      customerId: "zoho-customer-1",
      invoiceId: "invoice-1",
      amountCents: 150000,
      date: "2026-12-15",
      referenceNumber: "CRM-DW-2026-0001-BAL-1",
      description: "Balance received for CRM-DW-2026-0001-BAL-1",
      accountId: "account-1",
      paymentMode: "PayNow",
    }));
    const row = state.payments[0];
    expect(row).toMatchObject({
      state: "linked",
      claim_token: null,
      zoho_payment_id: "zoho-balance-1",
      zoho_payment_number: "PAY-101",
      note: "Bank transfer",
    });
    expect(state.events).toEqual([expect.objectContaining({
      status: "installation_completed",
      note: "[PAYMENT] Balance S$1,500 recorded (CRM-DW-2026-0001-BAL-1)",
      created_by: actorId,
    })]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/orders/${orderId}`);
  });

  const replayAmountCases: Array<[string, number]> = [
    ["a partial receipt that still leaves a balance", 150000],
    ["a full receipt that leaves no balance", 200000],
  ];
  it.each(replayAmountCases)("replays %s after a lost browser response without a second Zoho write", async (_label, amountCents) => {
    const remote = zohoPayment({
      amount: amountCents / 100,
      invoices: [{ invoice_id: "invoice-1", amount_applied: amountCents / 100 }],
    });
    mocks.createZohoCustomerPayment.mockResolvedValue(remote);
    mocks.findZohoPaymentsByReference.mockResolvedValue([remote]);
    mocks.getZohoInvoice.mockResolvedValue({ invoice_id: "invoice-1", customer_id: "zoho-customer-1", balance: amountCents / 100 });

    const first = await recordBalancePayment({ ...input, amountCents });
    expect(first).toMatchObject({ ok: true, reference: "CRM-DW-2026-0001-BAL-1" });
    const row = state.payments[0];
    reflectBalanceInMoney(row);
    expect(state.money.outstandingCents).toBe(200000 - amountCents);

    const second = await recordBalancePayment({ ...input, amountCents });

    expect(second).toMatchObject({
      ok: true,
      paymentId: row.id,
      reference: row.reference,
      source: "zoho",
    });
    expect(state.payments).toHaveLength(1);
    expect(state.events).toHaveLength(1);
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledTimes(1);
  });

  const changedSubmissionCases: Array<[string, Partial<typeof input>]> = [
    ["amount", { amountCents: input.amountCents + 100 }],
    ["received date", { receivedOn: "2026-12-14" }],
    ["note", { note: "Changed note" }],
    ["order", { orderId: "55555555-5555-4555-8555-555555555555" }],
  ];
  it.each(changedSubmissionCases)("refuses the same submission key with a changed %s and never sends it", async (_label, patch) => {
    const first = await record();
    expect(first.ok).toBe(true);

    const retry = await recordBalancePayment({ ...input, ...patch });

    expect(retry).toMatchObject({
      ok: false,
      paymentId: state.payments[0].id,
      submissionConflict: true,
      error: "These details differ from the receipt already submitted. Refresh and review the existing payment before recording another one.",
    });
    expect(state.payments).toHaveLength(1);
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledTimes(1);
  });

  it("never resends a pending row for the same submission", async () => {
    state.payments.push(paymentRow({
      amount_cents: input.amountCents,
      received_on: input.receivedOn,
      note: input.note,
      submission_key: submissionKey,
      state: "pending",
    }));

    const retry = await record();

    expect(retry).toMatchObject({
      ok: false,
      state: "pending",
      error: "This receipt is already being recorded. Refresh — no second payment will be created.",
    });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
    expect(state.payments).toHaveLength(1);
  });

  it("never resends an uncertain row for the same submission", async () => {
    mocks.createZohoCustomerPayment.mockRejectedValueOnce(new Error("socket hang up"));
    const first = await record();
    expect(first).toMatchObject({ ok: false, state: "uncertain" });
    setupZohoSuccess();

    const retry = await record();

    expect(retry).toMatchObject({ ok: false, state: "uncertain" });
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledTimes(1);
    expect(state.payments).toHaveLength(1);
  });

  it("never resends a voided row for the same submission", async () => {
    const first = await record();
    expect(first.ok).toBe(true);
    state.payments[0].voided_at = new Date();

    const retry = await record();

    expect(retry).toMatchObject({
      ok: false,
      submissionConflict: true,
      error: "This receipt submission was voided. Start a new receipt only if recording it again is intentional.",
    });
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledTimes(1);
    expect(state.payments).toHaveLength(1);
  });

  it("reclaims a released pre-send row for the same submission instead of inserting another", async () => {
    mocks.getZohoInvoice.mockRejectedValueOnce(new Error("Zoho read failed"));
    const released = await record();
    expect(released).toMatchObject({ ok: false, state: "released" });
    const originalId = state.payments[0].id;
    const originalReference = state.payments[0].reference;

    const retry = await record();

    expect(retry).toMatchObject({ ok: true, paymentId: originalId, reference: originalReference });
    expect(state.payments).toHaveLength(1);
    expect(state.payments[0]).toMatchObject({
      id: originalId,
      reference: originalReference,
      state: "linked",
      submission_key: submissionKey,
    });
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledTimes(1);
  });

  it("allows two intentional equal receipts when the client uses a new submission key", async () => {
    state.money.quotedCents = 400000;
    state.money.invoicedCents = 400000;
    state.money.basisCents = 400000;
    state.money.outstandingCents = 300000;
    mocks.getZohoInvoice.mockResolvedValue({ invoice_id: "invoice-1", customer_id: "zoho-customer-1", balance: 3000 });

    const first = await record();
    expect(first.ok).toBe(true);
    reflectBalanceInMoney(state.payments[0]);

    const second = await recordBalancePayment({ ...input, submissionKey: "44444444-4444-4444-8444-444444444444" });

    expect(second).toMatchObject({ ok: true, reference: "CRM-DW-2026-0001-BAL-2" });
    expect(state.payments).toHaveLength(2);
    expect(state.payments.map((payment) => payment.reference)).toEqual([
      "CRM-DW-2026-0001-BAL-1",
      "CRM-DW-2026-0001-BAL-2",
    ]);
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledTimes(2);
  });

  it("aborts without a Zoho create when the pending claim no longer matches", async () => {
    state.missNextClaimRevalidation = true;

    const result = await record();

    expect(result).toMatchObject({
      ok: false,
      state: "released",
      error: "This payment changed before anything was sent to Zoho. Refresh.",
    });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
    expect(state.payments[0]).toMatchObject({ state: "pending", claim_token: expect.any(String) });
  });

  it("counts released and voided BAL references when numbering the next claim", async () => {
    state.payments.push(
      paymentRow({ reference: "CRM-DW-2026-0001-BAL-1", state: "released", claim_token: null }),
      paymentRow({ reference: "CRM-DW-2026-0001-BAL-2", state: "linked", voided_at: new Date() }),
    );
    state.money.payments.push(
      { kind: "balance", state: "released", voided_at: null },
      { kind: "balance", state: "linked", voided_at: new Date() },
    );

    const result = await record();

    expect(result).toMatchObject({ ok: true, reference: "CRM-DW-2026-0001-BAL-3" });
    expect(mocks.createZohoCustomerPayment).toHaveBeenCalledWith(expect.objectContaining({
      referenceNumber: "CRM-DW-2026-0001-BAL-3",
    }));
  });

  it("refuses and releases the claim when Zoho has an unknown payment on the invoice", async () => {
    mocks.listZohoInvoicePayments.mockResolvedValue([
      { payment_id: "zoho-deposit-1", payment_number: "PAY-1", amount: 1000, invoices: [{ invoice_id: "invoice-1", amount_applied: 1000 }] },
      { payment_id: "zoho-stray-1", payment_number: "PAY-77", amount: 25, invoices: [{ invoice_id: "invoice-1", amount_applied: 25 }] },
    ]);

    const result = await record();

    expect(result).toMatchObject({
      ok: false,
      state: "released",
      error: "Zoho Books already has a payment on this invoice (PAY-77, S$25) that isn't recorded here. Use Check Zoho to add it.",
    });
    expect(state.payments[0]).toMatchObject({ state: "released", claim_token: null, reference: "CRM-DW-2026-0001-BAL-1" });
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses and releases when the Zoho invoice balance is below the requested amount", async () => {
    mocks.getZohoInvoice.mockResolvedValue({ invoice_id: "invoice-1", customer_id: "zoho-customer-1", balance: 1000 });

    const result = await record();

    expect(result).toMatchObject({
      ok: false,
      state: "released",
      error: "The Zoho invoice only has S$1,000 outstanding. Check Zoho Books before recording this balance.",
    });
    expect(state.payments[0].state).toBe("released");
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("releases the claim when Zoho is unavailable before the create is attempted", async () => {
    mocks.getZohoInvoice.mockRejectedValue(new Error("request timed out"));

    const result = await record();

    expect(result).toMatchObject({ ok: false, state: "released", error: "Zoho Books is unavailable. Nothing was recorded." });
    expect(state.payments[0].state).toBe("released");
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("releases the claim with the readable error when Zoho rejects the create", async () => {
    mocks.createZohoCustomerPayment.mockRejectedValue(new ZohoRequestRejectedError("Zoho Books rejected the payment."));

    const result = await record();

    expect(result).toMatchObject({ ok: false, state: "released", error: "Zoho Books rejected the payment." });
    expect(state.payments[0].state).toBe("released");
  });

  it("marks the claim uncertain when the create response is lost", async () => {
    mocks.createZohoCustomerPayment.mockRejectedValue(new Error("socket hang up"));

    const result = await record();

    expect(result).toMatchObject({
      ok: false,
      state: "uncertain",
      error: "We couldn't confirm that Zoho saved this payment. Press Check again — it won't create a second payment.",
    });
    expect(state.payments[0]).toMatchObject({ state: "uncertain", claim_token: expect.any(String) });
  });

  it("marks the claim uncertain when verification by reference fails after create", async () => {
    mocks.findZohoPaymentsByReference.mockResolvedValue([]);

    const result = await record();

    expect(result).toMatchObject({ ok: false, state: "uncertain" });
    expect(state.payments[0].state).toBe("uncertain");
    expect(state.events).toEqual([]);
  });

  it("marks the claim uncertain when the local linked write fails after create", async () => {
    state.throwOnLinkedUpdate = true;

    const result = await record();

    expect(result).toMatchObject({ ok: false, state: "uncertain" });
    expect(state.payments[0].state).toBe("uncertain");
    expect(state.events).toEqual([]);
  });
});

describe("recordBalancePayment CRM-only branch", () => {
  it("inserts a linked crm_recorded balance without calling Zoho", async () => {
    state.ledger = null;

    const result = await record();

    expect(result).toMatchObject({ ok: true, source: "crm_recorded", reference: null });
    expect(state.payments[0]).toMatchObject({
      source: "crm_recorded",
      state: "linked",
      reference: null,
      amount_cents: 150000,
      submission_key: submissionKey,
    });
    expect(state.events).toEqual([expect.objectContaining({
      note: "[PAYMENT] Balance S$1,500 recorded (CRM)",
    })]);
    expect(mocks.assertZohoCustomerPaymentsReady).not.toHaveBeenCalled();
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("allows a deposit-free order when deposit_cents is zero", async () => {
    state.ledger = null;
    state.order!.deposit_cents = 0;
    state.money.payments = [];

    const result = await record();

    expect(result).toMatchObject({ ok: true, source: "crm_recorded" });
  });

  it("replays a CRM-only receipt after a lost browser response", async () => {
    state.ledger = null;
    const first = await record();
    expect(first).toMatchObject({ ok: true, source: "crm_recorded" });
    const row = state.payments[0];
    reflectBalanceInMoney(row);

    const second = await record();

    expect(second).toMatchObject({ ok: true, source: "crm_recorded", paymentId: row.id, reference: null });
    expect(state.payments).toHaveLength(1);
    expect(state.events).toHaveLength(1);
  });
});

describe("recheckPayment", () => {
  function seedRecheck(overrides: Partial<FakePayment> = {}) {
    const row = paymentRow({
      id: recheckPaymentId,
      claim_token: recheckClaimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      ...overrides,
    });
    state.payments.push(row);
    return row;
  }

  it("requires admin for ops and consultant roles", async () => {
    for (const role of ["ops", "consultant"]) {
      currentRole = role;
      await expect(recheckPayment({ paymentId: recheckPaymentId })).rejects.toThrow("Not found");
    }
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
  });

  it("refuses legacy orders", async () => {
    seedRecheck();
    mocks.loadIsLegacyOrder.mockResolvedValue(true);

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: false, error: "Payments for this order are handled the old way. Use the tick box at completion." });
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
  });

  it("refuses a pending row younger than two minutes by updated_at, even when created earlier", async () => {
    seedRecheck({ created_at: new Date(Date.now() - 10 * 60 * 1000), updated_at: new Date() });

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: false, error: "This payment was just recorded. Wait two minutes before checking again." });
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
  });

  it("links one matching Zoho payment with the right amount and writes the timeline note", async () => {
    const row = seedRecheck({ state: "uncertain", created_at: new Date() });
    mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment()]);

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: true, orderId, paymentId: recheckPaymentId, zohoPaymentId: "zoho-balance-1" });
    expect(mocks.sqlStatements[0]?.text).toContain("join public.orders");
    expect(mocks.sqlStatements[0]?.text).toContain("for update of o");
    expect(mocks.findZohoPaymentsByReference).toHaveBeenCalledWith("zoho-customer-1", "invoice-1", "CRM-DW-2026-0001-BAL-1");
    expect(row).toMatchObject({
      state: "linked",
      claim_token: null,
      zoho_payment_id: "zoho-balance-1",
      zoho_payment_number: "PAY-101",
    });
    expect(state.events).toEqual([expect.objectContaining({
      note: "[PAYMENT] Balance S$1,500 recorded (CRM-DW-2026-0001-BAL-1)",
    })]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("leaves the row in flight and returns the recheck wording when Zoho shows no payment", async () => {
    const row = seedRecheck({ state: "uncertain" });
    mocks.findZohoPaymentsByReference.mockResolvedValue([]);

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({
      ok: false,
      error: "Zoho Books doesn't show this payment. If it isn't there, void this entry and record the balance again.",
    });
    expect(row.state).toBe("uncertain");
    expect(state.events).toEqual([]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses rows that are no longer pending or uncertain", async () => {
    seedRecheck({ state: "linked", claim_token: null, zoho_payment_id: "zoho-balance-1" });

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: false, error: "Only an unconfirmed payment can be checked again." });
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
  });

  it("refuses when the payment has no linked Zoho invoice to check", async () => {
    seedRecheck();
    state.ledger = null;

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: false, error: "This payment has no linked Zoho invoice to check." });
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
  });

  it("does not link when the reference search returns more than one payment", async () => {
    const row = seedRecheck({ state: "uncertain" });
    mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment(), zohoPayment({ payment_id: "zoho-balance-2" })]);

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: false, error: "Zoho Books shows more than one payment with this reference. Reconcile it in Zoho Books." });
    expect(row.state).toBe("uncertain");
  });

  it("does not link a payment whose amount differs from the CRM row", async () => {
    const row = seedRecheck({ state: "uncertain" });
    mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment({ amount: 1400, invoices: [{ invoice_id: "invoice-1", amount_applied: 1400 }] })]);

    const result = await recheckPayment({ paymentId: recheckPaymentId });

    expect(result).toMatchObject({ ok: false, error: "Zoho Books has this payment, but its amount does not match. Reconcile it in Zoho Books." });
    expect(row.state).toBe("uncertain");
  });
});
