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
    getZohoCustomerPayment: mocks.getZohoCustomerPayment,
    getZohoDepositPaymentConfig: mocks.getZohoDepositPaymentConfig,
    getZohoInvoice: mocks.getZohoInvoice,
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

import {
  adoptZohoPayment,
  listUnknownZohoPayments,
  recordSettlement,
  restoreVoidedPayment,
  voidPayment,
} from "./order-payments";
import { todayInSingapore } from "@/lib/leads/sg-date";

const orderId = "a31fd642-0fe2-4066-9762-880b0e023471";
const actorId = "b482b9d1-1f82-4f8f-a979-a9c1f9aa21a8";
const targetPaymentId = "22222222-2222-4222-8222-222222222222";
const otherPaymentId = "33333333-3333-4333-8333-333333333333";
const depositPaymentId = "44444444-4444-4444-8444-444444444444";
const claimToken = "11111111-1111-4111-8111-111111111111";

let paymentSequence = 0;

function generatedPaymentId() {
  paymentSequence += 1;
  return `00000000-0000-4000-8000-${String(paymentSequence).padStart(12, "0")}`;
}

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
  voided_by: string | null;
  void_reason: string | null;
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
  throwOnNextPaymentInsert: unknown;
  throwOnNextRestoreUpdate: unknown;
};

let state: FakeState;
let currentRole = "admin";

function paymentRow(overrides: Partial<FakePayment> = {}): FakePayment {
  return {
    id: generatedPaymentId(),
    order_id: orderId,
    kind: "balance",
    amount_cents: 150000,
    received_on: "2026-12-14",
    source: "zoho",
    state: "linked",
    claim_token: null,
    reference: null,
    zoho_payment_id: "zoho-existing-1",
    zoho_payment_number: "PAY-100",
    note: null,
    submission_key: null,
    recorded_by: actorId,
    created_at: new Date(Date.now() - 5 * 60 * 1000),
    updated_at: new Date(Date.now() - 5 * 60 * 1000),
    voided_at: null,
    voided_by: null,
    void_reason: null,
    ...overrides,
  };
}

function track<T extends FakePayment>(row: T): T {
  state.payments.push(row);
  state.money.payments.push(row);
  return row;
}

function replacePayments(rows: FakePayment[]) {
  state.payments = [...rows];
  state.money.payments = [...rows];
}

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function updatePayments(where: (payment: FakePayment) => boolean, set: Partial<FakePayment>) {
  const row = state.payments.find(where);
  if (!row) return [];
  Object.assign(row, set);
  return [{ id: row.id }];
}

function insertPayment(values: unknown[]) {
  if (state.throwOnNextPaymentInsert) {
    const error = state.throwOnNextPaymentInsert;
    state.throwOnNextPaymentInsert = undefined;
    throw error;
  }
  const row = paymentRow({
    id: generatedPaymentId(),
    order_id: String(values[0]),
    kind: String(values[1]),
    amount_cents: Number(values[2]),
    received_on: String(values[3]),
    source: String(values[4]),
    state: "linked",
    claim_token: null,
    reference: null,
    zoho_payment_id: values[5] == null ? null : String(values[5]),
    zoho_payment_number: values[6] == null ? null : String(values[6]),
    note: values[7] == null ? null : String(values[7]),
    recorded_by: String(values[8]),
    created_at: new Date(),
  });
  state.payments.push(row);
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
  if (query.startsWith("select zoho_payment_id from public.order_payments")) {
    const ids = Array.isArray(values[0]) ? values[0].map(String) : [];
    return state.payments
      .filter((payment) => payment.zoho_payment_id && ids.includes(payment.zoho_payment_id))
      .map((payment) => ({ zoho_payment_id: payment.zoho_payment_id }));
  }
  if (query.startsWith("insert into public.order_payments")) {
    return insertPayment(values);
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
  if (query.startsWith("update public.order_payments set voided_at = now()")) {
    return updatePayments(
      (payment) => payment.id === values[2] && payment.voided_at === null,
      { voided_at: new Date(), voided_by: String(values[0]), void_reason: String(values[1]) },
    );
  }
  if (query.startsWith("update public.order_payments set state = 'linked'")) {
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
  if (query.startsWith("update public.order_payments set voided_at = null")) {
    if (state.throwOnNextRestoreUpdate) {
      const error = state.throwOnNextRestoreUpdate;
      state.throwOnNextRestoreUpdate = undefined;
      throw error;
    }
    return updatePayments(
      (payment) => payment.id === values[0] && payment.voided_at !== null && payment.state === "linked",
      { voided_at: null, voided_by: null, void_reason: null },
    );
  }
  if (query.startsWith("select o.id as locked_order_id")) {
    const row = state.payments.find((payment) => payment.id === values[0]);
    return row && state.order ? [{ ...row, locked_order_id: state.order.id }] : [];
  }
  if (query.startsWith("select id, order_id, kind, amount_cents, state, claim_token, reference, received_on::text as received_on")) {
    const row = state.payments.find((payment) => payment.id === values[0]);
    return row ? [{ ...row }] : [];
  }
  return [];
}

function resetState() {
  paymentSequence = 0;
  const deposit = paymentRow({
    id: depositPaymentId,
    kind: "deposit",
    amount_cents: 100000,
    reference: "CRM-DW-2026-0001-DEPOSIT",
    zoho_payment_id: "zoho-deposit-1",
    zoho_payment_number: "PAY-1",
  });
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
      payments: [deposit],
    },
    payments: [deposit],
    events: [],
    throwOnNextPaymentInsert: undefined,
    throwOnNextRestoreUpdate: undefined,
  };
}

function zohoPayment(overrides: Record<string, unknown> = {}) {
  return {
    payment_id: "zoho-new-1",
    payment_number: "PAY-201",
    customer_id: "zoho-customer-1",
    payment_mode: "PayNow",
    amount: 1500,
    date: "2026-12-14",
    reference_number: null,
    invoices: [{ invoice_id: "invoice-1", amount_applied: 1500 }],
    ...overrides,
  };
}

function seedTarget(overrides: Partial<FakePayment> = {}) {
  return track(paymentRow({ id: targetPaymentId, ...overrides }));
}

function seedInFlight(overrides: Partial<FakePayment> = {}) {
  return track(paymentRow({
    id: otherPaymentId,
    state: "pending",
    claim_token: claimToken,
    reference: "CRM-DW-2026-0001-BAL-1",
    zoho_payment_id: null,
    zoho_payment_number: null,
    created_at: new Date(Date.now() - 5 * 60 * 1000),
    ...overrides,
  }));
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
  mocks.listZohoCustomerPayments.mockResolvedValue([{ payment_id: "zoho-new-1", payment_number: "PAY-201" }]);
  mocks.listZohoInvoicePayments.mockResolvedValue([zohoPayment()]);
  mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment());
  mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment()]);
  mocks.sqlRows.mockImplementation(sqlRows);
});

describe("payment adjustment access and legacy refusals", () => {
  const actions = (): [string, () => Promise<unknown>][] => [
    ["listUnknownZohoPayments", () => listUnknownZohoPayments({ orderId })],
    ["adoptZohoPayment", () => adoptZohoPayment({ orderId, paymentId: "zoho-new-1", kind: "balance" })],
    ["voidPayment", () => voidPayment({ paymentId: targetPaymentId, reason: "Duplicate" })],
    ["recordSettlement", () => recordSettlement({ orderId, reason: "Write-off approved" })],
    ["restoreVoidedPayment", () => restoreVoidedPayment({ paymentId: targetPaymentId, reason: "Voided by mistake" })],
  ];

  it.each(["ops", "consultant"])("refuses every action to a %s before touching the database", async (role) => {
    currentRole = role;
    seedTarget();
    for (const [name, run] of actions()) {
      await expect(run(), name).rejects.toThrow("Not found");
    }
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses legacy orders for every action", async () => {
    seedTarget();
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    for (const [name, run] of actions()) {
      await expect(run(), name).resolves.toMatchObject({
        ok: false,
        error: "Payments for this order are handled the old way. Use the tick box at completion.",
      });
    }
    expect(mocks.getZohoCustomerPayment).not.toHaveBeenCalled();
    expect(mocks.listZohoInvoicePayments).not.toHaveBeenCalled();
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("validates that void, settlement and restore reasons are non-blank", async () => {
    await expect(voidPayment({ paymentId: targetPaymentId, reason: "   " })).resolves.toMatchObject({ ok: false, error: "Enter a reason" });
    await expect(recordSettlement({ orderId, reason: "" })).resolves.toMatchObject({ ok: false, error: "Enter a reason" });
    await expect(restoreVoidedPayment({ paymentId: targetPaymentId, reason: "" })).resolves.toMatchObject({ ok: false, error: "Enter a reason" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("listUnknownZohoPayments", () => {
  it("returns allocated payments not already known and not carrying a claimed BAL reference", async () => {
    track(paymentRow({
      id: otherPaymentId,
      zoho_payment_id: "zoho-voided-known",
      voided_at: new Date(),
      voided_by: actorId,
      void_reason: "Old mistake",
    }));
    state.money.payments.push({ kind: "balance", state: "released", voided_at: null, reference: "CRM-DW-2026-0001-BAL-2" });
    mocks.listZohoInvoicePayments.mockResolvedValue([
      zohoPayment({ payment_id: "zoho-deposit-1", payment_number: "PAY-1" }),
      zohoPayment(),
      zohoPayment({ payment_id: "zoho-voided-known", payment_number: "PAY-55" }),
      zohoPayment({ payment_id: "zoho-claimed", reference_number: "CRM-DW-2026-0001-BAL-2" }),
    ]);

    const result = await listUnknownZohoPayments({ orderId });

    expect(result).toEqual({
      ok: true,
      orderId,
      payments: [{
        id: "zoho-new-1",
        number: "PAY-201",
        date: "2026-12-14",
        amountCents: 150000,
        mode: "PayNow",
        reference: null,
      }],
    });
    expect(mocks.sqlStatements[0]?.text).toContain("from public.orders");
    expect(mocks.sqlStatements[0]?.text).not.toContain("for update");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it.each([
    ["quote stage", { stage: "quote", current_status: "deposit_received" }],
    ["before deposit", { stage: "order", current_status: "quotation_sent" }],
    ["draft", { stage: "order", current_status: "deposit_received", is_draft: true }],
  ])("refuses %s orders before calling Zoho", async (_label, orderPatch) => {
    state.order = { ...state.order!, ...orderPatch };

    const result = await listUnknownZohoPayments({ orderId });

    expect(result).toMatchObject({ ok: false, error: "This order is not ready for a balance payment." });
    expect(mocks.listZohoInvoicePayments).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does not treat a voided BAL claim reference as claimed", async () => {
    state.money.payments.push({ kind: "balance", state: "released", voided_at: new Date(), reference: "CRM-DW-2026-0001-BAL-2" });
    mocks.listZohoInvoicePayments.mockResolvedValue([
      zohoPayment({ reference_number: "CRM-DW-2026-0001-BAL-2" }),
    ]);

    const result = await listUnknownZohoPayments({ orderId });

    expect(result).toEqual({
      ok: true,
      orderId,
      payments: [expect.objectContaining({ id: "zoho-new-1", reference: "CRM-DW-2026-0001-BAL-2" })],
    });
  });

  it("refuses when there is no linked ledger invoice", async () => {
    state.ledger = { ...state.ledger!, invoice_state: "pending" };

    const result = await listUnknownZohoPayments({ orderId });

    expect(result).toMatchObject({ ok: false, error: "This order has no Zoho invoice." });
    expect(mocks.listZohoInvoicePayments).not.toHaveBeenCalled();
  });

  it("refuses while any payment row is in flight", async () => {
    seedInFlight();

    const result = await listUnknownZohoPayments({ orderId });

    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
    expect(mocks.listZohoInvoicePayments).not.toHaveBeenCalled();
  });

  it("returns a readable refusal when Zoho is unavailable", async () => {
    mocks.listZohoInvoicePayments.mockRejectedValue(new Error("socket hang up"));

    const result = await listUnknownZohoPayments({ orderId });

    expect(result).toMatchObject({ ok: false, error: "Zoho Books is unavailable. Try again later." });
  });
});

describe("adoptZohoPayment", () => {
  function adopt(kind: "balance" | "other" | "deposit" = "balance") {
    return adoptZohoPayment({ orderId, paymentId: "zoho-new-1", kind });
  }

  it("adopts a balance and supersedes a live legacy checkbox row", async () => {
    const legacy = seedTarget({
      source: "legacy_checkbox",
      amount_cents: 120000,
      zoho_payment_id: null,
      zoho_payment_number: null,
    });

    const result = await adopt("balance");

    expect(result).toMatchObject({ ok: true, orderId, zohoPaymentId: "zoho-new-1", amountCents: 150000 });
    expect(legacy).toMatchObject({
      voided_by: actorId,
      void_reason: "Superseded by adopted Zoho payment PAY-201",
    });
    expect(legacy.voided_at).toBeInstanceOf(Date);
    const adopted = state.payments.find((payment) => payment.zoho_payment_id === "zoho-new-1");
    expect(adopted).toMatchObject({
      kind: "balance",
      source: "zoho",
      state: "linked",
      amount_cents: 150000,
      received_on: "2026-12-14",
      reference: null,
      zoho_payment_number: "PAY-201",
      recorded_by: actorId,
    });
    expect(state.events).toEqual([expect.objectContaining({
      status: "installation_completed",
      note: "[PAYMENT] Zoho payment PAY-201 adopted as balance (S$1,500)",
      created_by: actorId,
    })]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("adopts a deposit and supersedes a live CRM-recorded deposit row", async () => {
    const crmDeposit = paymentRow({
      id: depositPaymentId,
      kind: "deposit",
      amount_cents: 100000,
      source: "crm_recorded",
      zoho_payment_id: null,
      zoho_payment_number: null,
    });
    replacePayments([crmDeposit]);
    mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment({
      amount: 1000,
      invoices: [{ invoice_id: "invoice-1", amount_applied: 1000 }],
    }));

    const result = await adopt("deposit");

    expect(result).toMatchObject({ ok: true, amountCents: 100000 });
    expect(crmDeposit.void_reason).toBe("Superseded by adopted Zoho payment PAY-201");
    expect(state.payments.find((payment) => payment.zoho_payment_id === "zoho-new-1")).toMatchObject({
      kind: "deposit",
      source: "zoho",
      amount_cents: 100000,
    });
  });

  it("adopts an other payment without superseding anything", async () => {
    const result = await adopt("other");

    expect(result).toMatchObject({ ok: true, amountCents: 150000 });
    expect(state.payments.find((payment) => payment.zoho_payment_id === "zoho-new-1")).toMatchObject({ kind: "other" });
    expect(state.payments.filter((payment) => payment.voided_at !== null)).toEqual([]);
  });

  it("refuses an overpayment using the post-supersede outstanding amount", async () => {
    seedTarget({ source: "legacy_checkbox", amount_cents: 50000, zoho_payment_id: null });
    mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment({
      amount: 2501,
      invoices: [{ invoice_id: "invoice-1", amount_applied: 2501 }],
    }));

    const result = await adopt("balance");

    expect(result).toMatchObject({
      ok: false,
      error: "This Zoho payment is more than the S$2,500 still owed. Fix it in Zoho Books first.",
    });
    expect(state.payments.some((payment) => payment.zoho_payment_id === "zoho-new-1")).toBe(false);
    expect(state.payments.find((payment) => payment.id === targetPaymentId)?.voided_at).toBeNull();
  });

  it("refuses a deposit adoption when the order has no deposit amount", async () => {
    state.order!.deposit_cents = 0;
    replacePayments([]);

    const result = await adopt("deposit");

    expect(result).toMatchObject({ ok: false, error: "This order has no deposit to adopt." });
  });

  it("refuses a deposit adoption while a live Zoho deposit exists", async () => {
    const result = await adopt("deposit");

    expect(result).toMatchObject({ ok: false, error: "This order already has a deposit on record." });
    expect(state.payments.some((payment) => payment.zoho_payment_id === "zoho-new-1")).toBe(false);
  });

  it("refuses a payment already known on any CRM payment row", async () => {
    seedTarget({ zoho_payment_id: "zoho-new-1", voided_at: new Date(), voided_by: actorId, void_reason: "Old" });

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "This Zoho payment is already recorded in the CRM." });
  });

  it("refuses a payment carrying one of this order's claimed BAL references", async () => {
    state.money.payments.push({ kind: "balance", state: "released", voided_at: null, reference: "CRM-DW-2026-0001-BAL-2" });
    mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment({ reference_number: "CRM-DW-2026-0001-BAL-2" }));

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "This Zoho payment belongs to a CRM payment claim. Use Check again instead." });
  });

  it("adopts a payment whose BAL reference belongs only to a voided claim", async () => {
    state.money.payments.push({ kind: "balance", state: "released", voided_at: new Date(), reference: "CRM-DW-2026-0001-BAL-2" });
    mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment({ reference_number: "CRM-DW-2026-0001-BAL-2" }));

    const result = await adopt();

    expect(result).toMatchObject({ ok: true, zohoPaymentId: "zoho-new-1" });
  });

  it.each([
    ["quote stage", { stage: "quote", current_status: "deposit_received" }],
    ["before deposit", { stage: "order", current_status: "quotation_sent" }],
    ["draft", { stage: "order", current_status: "deposit_received", is_draft: true }],
  ])("refuses %s orders before reading the Zoho payment", async (_label, orderPatch) => {
    state.order = { ...state.order!, ...orderPatch };

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "This order is not ready for a balance payment." });
    expect(mocks.getZohoCustomerPayment).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("reads the Zoho payment before opening the order transaction and re-checks under that lock", async () => {
    mocks.getZohoCustomerPayment.mockImplementation(async () => {
      expect(mocks.transaction).not.toHaveBeenCalled();
      return zohoPayment();
    });
    mocks.transaction.mockReturnValueOnce({
      execute: async (callback: (trx: object) => unknown) => {
        state.money.inFlight = true;
        return callback({});
      },
    });

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
    expect(state.payments.some((payment) => payment.zoho_payment_id === "zoho-new-1")).toBe(false);
  });

  it("refuses a payment for another customer", async () => {
    mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment({ customer_id: "other-customer" }));

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "This Zoho payment belongs to a different customer." });
  });

  it("refuses a payment not allocated to the ledger invoice", async () => {
    mocks.getZohoCustomerPayment.mockResolvedValue(zohoPayment({ invoices: [{ invoice_id: "invoice-2", amount_applied: 1500 }] }));

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "This Zoho payment is not allocated to this order's invoice." });
  });

  it("refuses when there is no linked invoice or a row is in flight", async () => {
    state.ledger = null;
    await expect(adopt()).resolves.toMatchObject({ ok: false, error: "This order has no Zoho invoice." });

    resetState();
    seedInFlight();
    await expect(adopt()).resolves.toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
    expect(mocks.getZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("maps a concurrent one-deposit unique violation", async () => {
    const crmDeposit = paymentRow({ kind: "deposit", source: "crm_recorded", zoho_payment_id: null });
    replacePayments([crmDeposit]);
    state.throwOnNextPaymentInsert = Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "order_payments_one_deposit",
    });

    const result = await adopt("deposit");

    expect(result).toMatchObject({ ok: false, error: "This order already has a deposit on record." });
  });

  it("returns a readable refusal when Zoho is unavailable", async () => {
    mocks.getZohoCustomerPayment.mockRejectedValue(new Error("timeout"));

    const result = await adopt();

    expect(result).toMatchObject({ ok: false, error: "Zoho Books is unavailable. Try again later." });
  });
});

describe("voidPayment", () => {
  function run() {
    return voidPayment({ paymentId: targetPaymentId, reason: "Entered twice" });
  }

  it("voids a linked row in the CRM only and writes a timeline note", async () => {
    const row = seedTarget();

    const result = await run();

    expect(result).toMatchObject({
      ok: true,
      orderId,
      paymentId: targetPaymentId,
      message: "Voided in the CRM only. Reverse the payment in Zoho Books if it was recorded there.",
    });
    expect(row).toMatchObject({ voided_by: actorId, void_reason: "Entered twice" });
    expect(row.voided_at).toBeInstanceOf(Date);
    expect(state.events).toEqual([expect.objectContaining({
      note: "[PAYMENT] Balance S$1,500 voided — Entered twice",
    })]);
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("trims the void reason before storing it", async () => {
    const row = seedTarget();

    const result = await voidPayment({ paymentId: targetPaymentId, reason: "  Entered twice  " });

    expect(result).toMatchObject({ ok: true });
    expect(row.void_reason).toBe("Entered twice");
  });

  it("refuses to void a pending row younger than two minutes", async () => {
    const row = seedTarget({
      state: "pending",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
      created_at: new Date(Date.now() - 10 * 60 * 1000),
      updated_at: new Date(),
    });

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This payment is still being recorded. Wait a moment and try again." });
    expect(row.voided_at).toBeNull();
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
  });

  it("links an uncertain row instead when Zoho has the payment with the right amount", async () => {
    const row = seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
      zoho_payment_number: null,
    });
    mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment({ reference_number: "CRM-DW-2026-0001-BAL-1" })]);

    const result = await run();

    expect(result).toMatchObject({
      ok: true,
      message: "Zoho Books has this payment, so it was linked instead of voided.",
    });
    expect(mocks.findZohoPaymentsByReference).toHaveBeenCalledWith("zoho-customer-1", "invoice-1", "CRM-DW-2026-0001-BAL-1");
    expect(row).toMatchObject({
      state: "linked",
      claim_token: null,
      zoho_payment_id: "zoho-new-1",
      zoho_payment_number: "PAY-201",
      voided_at: null,
    });
    expect(state.events[0]?.note).toContain("linked to Zoho payment PAY-201 instead of voided");
  });

  it("voids an uncertain row when the reference is not found in Zoho", async () => {
    const row = seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
    });
    mocks.findZohoPaymentsByReference.mockResolvedValue([]);

    const result = await run();

    expect(result).toMatchObject({ ok: true, message: "Voided in the CRM only. Reverse the payment in Zoho Books if it was recorded there." });
    expect(row.voided_at).toBeInstanceOf(Date);
    expect(row.void_reason).toBe("Entered twice");
  });

  it("refuses rather than voiding when the reference exists in Zoho with the wrong amount", async () => {
    const row = seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
    });
    mocks.findZohoPaymentsByReference.mockResolvedValue([zohoPayment({
      amount: 1400,
      invoices: [{ invoice_id: "invoice-1", amount_applied: 1400 }],
    })]);

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "Zoho Books has this payment, but its amount does not match. Reconcile it in Zoho Books." });
    expect(row.voided_at).toBeNull();
    expect(row.state).toBe("uncertain");
  });

  it("refuses to void when Zoho cannot be checked safely", async () => {
    const row = seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
    });
    mocks.findZohoPaymentsByReference.mockRejectedValue(new Error("Zoho down"));

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "Zoho Books is unavailable, so this entry can't be voided safely. Try again later." });
    expect(row.voided_at).toBeNull();
    expect(row.state).toBe("uncertain");
  });

  it("reads Zoho before opening the order transaction for an in-flight void search", async () => {
    seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
    });
    mocks.findZohoPaymentsByReference.mockImplementation(async () => {
      expect(mocks.transaction).not.toHaveBeenCalled();
      return [];
    });

    const result = await run();

    expect(result).toMatchObject({ ok: true });
    expect(mocks.transaction).toHaveBeenCalled();
  });

  it("re-validates the claim under the lock before voiding", async () => {
    const row = seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
    });
    mocks.findZohoPaymentsByReference.mockResolvedValue([]);
    mocks.transaction.mockReturnValueOnce({
      execute: async (callback: (trx: object) => unknown) => {
        row.claim_token = "99999999-9999-4999-8999-999999999999";
        return callback({});
      },
    });

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This payment changed while Zoho was checked. Refresh before trying again." });
    expect(row.voided_at).toBeNull();
  });

  it("refuses released and already-voided rows", async () => {
    seedTarget({ state: "released", zoho_payment_id: null });
    await expect(run()).resolves.toMatchObject({ ok: false, error: "A payment that was not sent to Zoho cannot be voided." });

    replacePayments([]);
    seedTarget({ voided_at: new Date(), voided_by: actorId, void_reason: "Already void" });
    await expect(run()).resolves.toMatchObject({ ok: false, error: "This payment has already been voided." });
    expect(mocks.findZohoPaymentsByReference).not.toHaveBeenCalled();
  });
});

describe("recordSettlement", () => {
  function run() {
    return recordSettlement({ orderId, reason: "Write-off approved" });
  }

  it.each(["installation_completed", "completed"])("records the full outstanding balance at %s", async (status) => {
    state.order!.current_status = status;

    const result = await run();

    expect(result).toMatchObject({
      ok: true,
      orderId,
      amountCents: 200000,
      message: "Settlement recorded in the CRM only.",
    });
    const row = state.payments.find((payment) => payment.source === "admin_settlement");
    expect(row).toMatchObject({
      kind: "balance",
      state: "linked",
      amount_cents: 200000,
      note: "Write-off approved",
      received_on: todayInSingapore(),
      recorded_by: actorId,
    });
    expect(state.events).toEqual([expect.objectContaining({
      status,
      note: "[PAYMENT] Balance S$2,000 settled by admin: Write-off approved",
    })]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses before installation completion", async () => {
    state.order!.current_status = "deposit_received";

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "A settlement can only be recorded after installation is completed." });
  });

  it("refuses when nothing is outstanding", async () => {
    state.money.outstandingCents = 0;

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This order has no outstanding balance to settle." });
  });

  it("refuses while a row is in flight", async () => {
    seedInFlight();

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
  });

  it("refuses an invoice mismatch", async () => {
    state.money.invoiceMismatch = true;
    state.money.invoicedCents = 310000;

    const result = await run();

    expect(result).toMatchObject({
      ok: false,
      error: "The Zoho invoice is S$3,100 but the order price is S$3,000. Make them match before recording a balance.",
    });
  });

  it("refuses while the invoice operation is unresolved because a settlement creates a balance row", async () => {
    state.money.invoiceUnresolved = true;

    const result = await run();

    expect(result).toMatchObject({
      ok: false,
      error: "An earlier Zoho invoice operation must be reconciled before recording a balance.",
    });
    expect(state.payments.some((payment) => payment.source === "admin_settlement")).toBe(false);
  });
});

describe("restoreVoidedPayment", () => {
  function run() {
    return restoreVoidedPayment({ paymentId: targetPaymentId, reason: "Voided by mistake" });
  }

  function seedVoidedLinked(overrides: Partial<FakePayment> = {}) {
    return seedTarget({
      amount_cents: 150000,
      state: "linked",
      voided_at: new Date(),
      voided_by: actorId,
      void_reason: "Wrong entry",
      ...overrides,
    });
  }

  it("restores a voided row that was linked and writes a timeline note", async () => {
    const row = seedVoidedLinked();

    const result = await run();

    expect(result).toMatchObject({ ok: true, orderId, paymentId: targetPaymentId, message: "Payment restored." });
    expect(row).toMatchObject({ voided_at: null, voided_by: null, void_reason: null });
    expect(state.events).toEqual([expect.objectContaining({
      note: "[PAYMENT] Balance S$1,500 restored — Voided by mistake",
    })]);
    expect(mocks.createZohoCustomerPayment).not.toHaveBeenCalled();
  });

  it("refuses a stale-tab restore after the order was reverted to a quote and keeps the payment void", async () => {
    const row = seedVoidedLinked({ kind: "deposit", source: "crm_recorded", zoho_payment_id: null });
    replacePayments(state.payments.filter((payment) => payment.id !== depositPaymentId));
    state.order = { ...state.order!, current_status: "quotation_sent", stage: "quote" };

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This order is not ready for a balance payment." });
    expect(row.voided_at).not.toBeNull();
    expect(state.events).toEqual([]);
  });

  it("refuses a stale-tab restore while the order is still a draft", async () => {
    const row = seedVoidedLinked();
    state.order = { ...state.order!, is_draft: true };

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This order is not ready for a balance payment." });
    expect(row.voided_at).not.toBeNull();
  });

  it("refuses a row that is not voided", async () => {
    seedTarget();

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "Only a voided payment can be restored." });
  });

  it("refuses a voided in-flight row because its state was never linked", async () => {
    seedTarget({
      state: "uncertain",
      claim_token: claimToken,
      reference: "CRM-DW-2026-0001-BAL-1",
      zoho_payment_id: null,
      voided_at: new Date(),
      voided_by: actorId,
      void_reason: "Stuck claim",
    });

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "Only a payment that was linked before it was voided can be restored." });
  });

  it("refuses while another row is in flight", async () => {
    seedVoidedLinked();
    seedInFlight();

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "Another payment is being recorded for this order. Refresh." });
  });

  it("refuses to restore a deposit while another live deposit exists", async () => {
    seedVoidedLinked({ kind: "deposit", source: "crm_recorded", zoho_payment_id: null });

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This order already has a deposit on record." });
  });

  it.each(["balance", "other"])("refuses to restore a %s row above the outstanding amount", async (kind) => {
    seedVoidedLinked({ kind, amount_cents: 200001 });

    const result = await run();

    expect(result).toMatchObject({
      ok: false,
      error: "Restoring this would take payments above the price. Void the other payment first.",
    });
  });

  it("maps a concurrent one-deposit unique violation on restore", async () => {
    seedVoidedLinked({ kind: "deposit", source: "crm_recorded", zoho_payment_id: null });
    replacePayments(state.payments.filter((payment) => payment.id !== depositPaymentId));
    state.throwOnNextRestoreUpdate = Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "order_payments_one_deposit",
    });

    const result = await run();

    expect(result).toMatchObject({ ok: false, error: "This order already has a deposit on record." });
  });
});
