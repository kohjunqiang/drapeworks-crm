import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  verifyCommercialForDeposit: vi.fn(),
  loadCommercialSnapshot: vi.fn(),
  selectFrom: vi.fn(),
  updateTable: vi.fn(),
  insertInto: vi.fn(),
  getZohoContact: vi.fn(),
  createZohoContact: vi.fn(),
  requireRole: vi.fn(),
  requireSession: vi.fn(),
  revalidatePath: vi.fn(),
  getZohoEstimate: vi.fn(),
  getZohoBooksBinding: vi.fn(),
  findZohoEstimateByNumber: vi.fn(),
  findZohoInvoicesByNumber: vi.fn(),
  getZohoEstimatePdf: vi.fn(),
  markZohoEstimateSent: vi.fn(),
  syncZohoEstimate: vi.fn(),
  adminClient: vi.fn(),
  assertZohoCustomerPaymentsReady: vi.fn(),
  assertZohoInvoiceNumberingReady: vi.fn(),
  listZohoCustomerPayments: vi.fn(),
  getZohoInvoice: vi.fn(),
  convertZohoEstimateToInvoice: vi.fn(),
  renameZohoInvoice: vi.fn(),
  createZohoCustomerPayment: vi.fn(),
  getZohoCustomerPayment: vi.fn(),
  getZohoDepositPaymentConfig: vi.fn(),
  assertZohoConnectionWritable: vi.fn(),
  assertOrderAmountWritesOpen: vi.fn(),
}));

vi.mock("@/lib/quotations/commercial-store", () => ({ verifyCommercialForDeposit: mocks.verifyCommercialForDeposit, loadCommercialSnapshot: mocks.loadCommercialSnapshot }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: mocks.requireSession,
}));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    transaction: mocks.transaction,
    selectFrom: mocks.selectFrom,
    updateTable: mocks.updateTable,
    insertInto: mocks.insertInto,
  },
}));
vi.mock("@/lib/supabase/admin", () => ({ adminClient: mocks.adminClient }));
vi.mock("@/lib/payments/amount-write-guard", () => ({
  assertOrderAmountWritesOpen: mocks.assertOrderAmountWritesOpen,
}));
// Only the lifecycle lock assertion is stubbed — the real advisory-lock +
// state check is exercised by the real-DB integration suite; every other
// export stays real for transitive importers.
vi.mock("@/lib/zoho/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zoho/connection")>()),
  assertZohoConnectionWritable: mocks.assertZohoConnectionWritable,
  // The real accessor queries zoho_connections — there is no seeded row in
  // this suite, and non-unique is the non-test-dependent default.
  getZohoVerifiedCapabilities: vi.fn(async () => null),
}));
vi.mock("@/lib/zoho/books", () => ({
  getZohoEstimate: mocks.getZohoEstimate,
  getZohoContact: mocks.getZohoContact,
  createZohoContact: mocks.createZohoContact,
  getZohoBooksBinding: mocks.getZohoBooksBinding,
  findZohoEstimateByNumber: mocks.findZohoEstimateByNumber,
  findZohoInvoicesByNumber: mocks.findZohoInvoicesByNumber,
  getZohoEstimatePdf: mocks.getZohoEstimatePdf,
  markZohoEstimateSent: mocks.markZohoEstimateSent,
  syncZohoEstimate: mocks.syncZohoEstimate,
  assertZohoCustomerPaymentsReady: mocks.assertZohoCustomerPaymentsReady,
  assertZohoInvoiceNumberingReady: mocks.assertZohoInvoiceNumberingReady,
  listZohoCustomerPayments: mocks.listZohoCustomerPayments,
  getZohoInvoice: mocks.getZohoInvoice,
  convertZohoEstimateToInvoice: mocks.convertZohoEstimateToInvoice,
  renameZohoInvoice: mocks.renameZohoInvoice,
  createZohoCustomerPayment: mocks.createZohoCustomerPayment,
  getZohoCustomerPayment: mocks.getZohoCustomerPayment,
  getZohoDepositPaymentConfig: mocks.getZohoDepositPaymentConfig,
}));

import { commercialFingerprint, normalizeCommercialInvoice } from "@/lib/quotations/commercial-invoice";
import { estimateSnapshotHash, zohoAdoptionFingerprint } from "@/lib/quotations/hash";
import { QUOTATION_INVOICED_MESSAGE } from "@/lib/quotations/lifecycle";
import { defaultCustomerMessage, toLegacyZohoEstimatePayload } from "@/lib/quotations/model";
import { acknowledgeZohoConflict, adoptZohoQuotation, confirmQuotationSent, confirmZohoCustomer, createAndConfirmZohoCustomer, createQuotationRevision, ensureZohoInvoiceForOrder, ensureZohoInvoiceForOrderUi, importExistingZohoQuotation, overwriteZohoWithCrmQuotation, previewQuotationZohoDiff, saveQuotation, saveQuotationUi, syncQuotation, syncQuotationUi } from "./quotations";

const ORDER_ID = "a31fd642-0fe2-4066-9762-880b0e023471";
const QUOTE_ID = "b31fd642-0fe2-4066-9762-880b0e023472";

const LINES = [
  { zohoItemId: null, name: "Curtains and blinds", description: "", quantity: 1, rateCents: 120_000, discountPercent: 0 },
  { zohoItemId: "item-9", name: "Sheer", description: "day curtain", quantity: 2, rateCents: 45_000, discountPercent: 10 },
];

// What the action rebuilds for a legacy raw-hash quotation: the exact payload
// syncQuotation sent, reconstructed from persisted quote + order + consultant
// + org binding. Frozen as a literal with the historical bare-number
// discounts — building it from the live outbound builder (which now sends
// "10%") would conceal a regression in the byte-for-byte reconstruction.
const LEGACY_INPUT = {
  contactId: "contact-1",
  referenceNumber: "DW-1",
  issueDate: "2026-09-10",
  expiryDate: "2026-09-17",
  lines: LINES,
  notes: "leave with maid",
  terms: "50% deposit",
  salespersonName: "Kenny",
  templateId: "tmpl-1",
};
const legacyPayload = {
  customer_id: "contact-1",
  reference_number: "DW-1",
  date: "2026-09-10",
  expiry_date: "2026-09-17",
  discount_type: "item_level",
  is_inclusive_tax: false,
  template_id: "tmpl-1",
  salesperson_name: "Kenny",
  notes: "leave with maid",
  terms: "50% deposit",
  line_items: [
    { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: 0 },
    { item_id: "item-9", description: "day curtain", quantity: 2, rate: 450, discount: 10 },
  ],
};
const CANONICAL_HASH = estimateSnapshotHash(legacyPayload as Record<string, unknown>);

function makeRemote(patch: Record<string, unknown> = {}) {
  return {
    estimate_id: "est-1",
    estimate_number: "QT-677812",
    status: "sent",
    customer_id: "contact-1",
    reference_number: "DW-1",
    date: "2026-09-10",
    expiry_date: "2026-09-17",
    template_id: "tmpl-1",
    notes: "leave with maid",
    terms: "50% deposit",
    currency_code: "SGD",
    total: 2010,
    invoice_ids: [],
    line_items: [
      { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: "0%" },
      { item_id: "item-9", description: "day curtain", quantity: 2, rate: 450, discount: "10%" },
    ],
    custom_fields: [{ label: "CRM Quote Key", value: "dw:o-1:v1:q-1" }],
    ...patch,
  };
}

function makeQuote(storedHash: string | null) {
  return {
    id: QUOTE_ID,
    order_id: ORDER_ID,
    status: "sent",
    crm_quote_key: "dw:o-1:v1:q-1",
    issue_date: "2026-09-10",
    expiry_date: "2026-09-17",
    lines: LINES,
    quoted_total_cents: 201_000,
    notes: "leave with maid",
    terms: "50% deposit",
    zoho_contact_id: "contact-1",
    zoho_estimate_id: "est-1",
    zoho_estimate_number: "QT-677816",
    synced_payload_hash: storedHash,
    zoho_invoice_id: null,
    zoho_invoice_number: null,
    invoice_sync_state: "not_started",
    invoice_claimed_at: null,
    invoice_claim_token: null,
    invoice_uncertain_at: null,
    invoice_sync_error: null,
    payment_sync_state: "not_started",
    payment_claimed_at: null,
    payment_claim_token: null,
    payment_uncertain_at: null,
    payment_sync_error: null,
    zoho_payment_id: null,
    superseded_at: null,
    sent_at: null as Date | null,
    updated_at: new Date("2026-09-22T04:03:36.347Z"),
  };
}

// Every updateTable(...).set(...) payload, in call order, so tests can assert
// what the actions actually persisted.
const setCalls: Array<Record<string, unknown>> = [];

// Every insertInto(...).values(...) payload, in call order — same idea.
const insertCalls: Array<Record<string, unknown>> = [];

function builder(result: unknown) {
  const chain = {
    select: () => chain,
    selectAll: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    forUpdate: () => chain,
    set: (values: Record<string, unknown>) => { setCalls.push(values); return chain; },
    values: (values: Record<string, unknown>) => { insertCalls.push(values); return chain; },
    returning: () => chain,
    returningAll: () => chain,
    onConflict: () => chain,
    execute: async () => [] as unknown[],
    executeTakeFirst: async () => result,
    executeTakeFirstOrThrow: async () => {
      if (result === undefined) throw new Error("missing fake row");
      return result;
    },
  };
  return chain;
}

// Minimal kysely executor so raw sql``...``.execute(trx) calls in the actions
// resolve to an empty result — the same default a real empty ledger scan
// produces. Query-builder fragments (`.where(sql``...``)`) never reach this.
const noRowsExecutor = {
  transformQuery: (node: unknown) => node,
  compileQuery: (node: unknown) => ({ query: node, sql: "", parameters: [], queryId: {} }),
  executeQuery: async () => ({ rows: [] }),
};
const getExecutor = () => noRowsExecutor;

function setup({ quote, remote }: { quote: ReturnType<typeof makeQuote>; remote: ReturnType<typeof makeRemote> }) {
  const order = {
    current_status: "quotation_sent",
    deposit_cents: 100_000,
    price_quoted_cents: 201000,
    display_id: "DW-1",
    order_reference: "DW-1",
    consultant_id: "consult-1",
  };
  const trx = {
    selectFrom: (table: string) =>
      builder(table === "orders" ? { ...order } : table === "order_quotations" ? { ...quote } : undefined),
    updateTable: () => persistentUpdate(),
    insertInto: () => builder({}),
    getExecutor,
  };
  function persistentUpdate() {
    const chain = builder({ id: QUOTE_ID });
    const originalSet = chain.set;
    chain.set = (values: Record<string, unknown>) => { Object.assign(quote, values); return originalSet(values); };
    return chain;
  }
  mocks.transaction.mockReturnValue({ execute: async (cb: (tx: typeof trx) => unknown) => cb(trx) });
  mocks.selectFrom.mockImplementation((table: string) =>
    builder(table === "profiles" ? { full_name: "Kenny" } : undefined));
  mocks.updateTable.mockImplementation(() => persistentUpdate());
  mocks.getZohoEstimate.mockResolvedValue(remote);
  mocks.getZohoBooksBinding.mockResolvedValue({
    crmKeyFieldId: "cf-1",
    crmKeyApiName: "cf_crm_quote_key",
    estimateTemplateId: "tmpl-1",
  });
  mocks.assertZohoCustomerPaymentsReady.mockResolvedValue(undefined);
  mocks.assertZohoInvoiceNumberingReady.mockResolvedValue(undefined);
  mocks.listZohoCustomerPayments.mockResolvedValue([]);
  mocks.getZohoDepositPaymentConfig.mockReturnValue({ accountId: "acc-1", paymentMode: "PayNow" });
  return { order, quote };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyCommercialForDeposit.mockImplementation(async input => { const fingerprint = commercialFingerprint(normalizeCommercialInvoice(input.invoice)); mocks.loadCommercialSnapshot.mockResolvedValue({ state: "synced", invoice_id: input.invoice.invoice_id, synced_fingerprint: fingerprint }); return fingerprint; });
  setCalls.length = 0;
  insertCalls.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.requireRole.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "admin" } });
  mocks.requireSession.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "admin" } });
  mocks.findZohoInvoicesByNumber.mockResolvedValue([]);
  mocks.assertZohoConnectionWritable.mockResolvedValue(undefined);
});

describe("retired invoice entry point", () => {
  it("preserves legacy quotation payload compatibility",()=>expect(toLegacyZohoEstimatePayload(LEGACY_INPUT)).toEqual(legacyPayload));
  it("blocks stale callers before any estimate conversion or payment", async () => {
    await expect(ensureZohoInvoiceForOrder(ORDER_ID)).rejects.toThrow("current order invoice workspace");
    expect((await ensureZohoInvoiceForOrderUi(ORDER_ID)).ok).toBe(false);
    expect(mocks.convertZohoEstimateToInvoice).not.toHaveBeenCalled();
  });
});

// Shared fixtures for the import + confirm-sent flows. The order sits at
// order_recorded behind an unlinked local_draft quotation — the exact state the
// "Use existing Zoho quotation" action operates on.
const QUOTE_FLOW_ORDER = {
  id: ORDER_ID,
  display_id: "DW-1",
  order_reference: "DW-1",
  current_status: "order_recorded",
  consultant_id: "consult-1",
  customer_id: "cust-1",
  customer_name: "Jamie Tan",
  customer_email: null,
  customer_mobile: null,
  consultant_name: "Kenny",
};
const QUOTE_FLOW_LOCKED_ORDER = { current_status: "order_recorded", lead_id: "lead-1", appointment_id: null };
const QUOTE_FLOW_LEAD = { funnel_stage: "Send Quotation" };

function quoteFlowDraftRow() {
  return {
    id: QUOTE_ID,
    order_id: ORDER_ID,
    status: "local_draft",
    crm_quote_key: "dw:o-1:v1:q-1",
    issue_date: "2026-09-01",
    expiry_date: "2026-09-08",
    lines: LINES,
    quoted_total_cents: 201_000,
    customer_message: "local draft",
    zoho_estimate_id: null,
    updated_at: new Date("2026-09-19T00:00:00Z"),
  };
}

function quoteFlowZohoDraftRow(expiryDate: string | null) {
  return {
    ...quoteFlowDraftRow(),
    status: "zoho_draft",
    issue_date: "2026-09-19",
    expiry_date: expiryDate,
    zoho_estimate_id: "est-1",
    zoho_estimate_number: "QT-677815",
    zoho_last_modified_time: null,
    synced_payload_hash: "hash",
    pdf_storage_path: "quotes/o/q/h.pdf",
    pdf_sha256: "sha",
  };
}

function quoteFlowPreviouslySentRow() {
  return {
    ...quoteFlowZohoDraftRow(null),
    status: "sent",
    zoho_status: "sent",
    zoho_last_modified_time: "t1",
    zoho_invoice_id: null,
    sent_at: new Date("2026-12-10T02:00:00.000Z"),
    sent_by: "consult-1",
    sent_channel: "WhatsApp",
  };
}

// quotationReads feeds db.selectFrom("order_quotations") in call order: the
// import reads the draft, then the already-linked check (undefined), then
// confirmQuotationSent re-reads the just-imported row.
function setupQuoteFlow({ quotationReads, remote, orderStatus = "order_recorded" }: { quotationReads: unknown[]; remote: ReturnType<typeof makeRemote>; orderStatus?: string }) {
  const order = { ...QUOTE_FLOW_ORDER, current_status: orderStatus };
  const lockedOrder = { ...QUOTE_FLOW_LOCKED_ORDER, current_status: orderStatus };
  const dbResults: Record<string, unknown[]> = {
    order_quotations: [...quotationReads],
    orders: [order, order],
  };
  mocks.selectFrom.mockImplementation((table: string) =>
    builder(table === "customer_zoho_links" ? { zoho_contact_id: "contact-1" } : dbResults[table]?.shift()));
  const trxResults: Record<string, unknown[]> = {
    orders: [lockedOrder, lockedOrder],
    leads: [QUOTE_FLOW_LEAD],
  };
  const trx = {
    selectFrom: (table: string) => builder(trxResults[table]?.shift()),
    updateTable: (table: string) => mocks.updateTable(table),
    insertInto: () => builder({}),
    getExecutor,
  };
  mocks.transaction.mockReturnValue({ execute: async (cb: (tx: typeof trx) => unknown) => cb(trx) });
  mocks.updateTable.mockImplementation(() => builder({ id: QUOTE_ID }));
  mocks.getZohoEstimate.mockResolvedValue(remote);
  mocks.findZohoEstimateByNumber.mockResolvedValue([{ estimate_id: "est-1" }]);
  mocks.getZohoEstimatePdf.mockResolvedValue(new Uint8Array([1, 2, 3]));
  mocks.adminClient.mockReturnValue({ storage: { from: () => ({ upload: async () => ({ error: null }) }) } });
  mocks.getZohoBooksBinding.mockResolvedValue({
    crmKeyFieldId: "cf-1",
    crmKeyApiName: "cf_crm_quote_key",
    estimateTemplateId: "tmpl-1",
  });
}

const importInput = { quotationId: QUOTE_ID, estimateNumber: "QT-677815", channel: "WhatsApp", note: "Imported existing Zoho quotation" };

describe("importExistingZohoQuotation with an optional expiry", () => {
  it("imports a Zoho quotation whose expiry is blank and stores a null expiry", async () => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow(null)],
      remote: makeRemote({ estimate_number: "QT-677815", date: "2026-09-19", expiry_date: "" }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result).toEqual({ ok: true });
    const stored = setCalls.find((values) => "customer_message" in values);
    expect(stored).toMatchObject({ status: "zoho_draft", issue_date: "2026-09-19", expiry_date: null, zoho_estimate_id: "est-1" });
    expect(String(stored?.customer_message)).toContain("QT-677815");
    expect(String(stored?.customer_message)).not.toContain("valid until");
    // The import continues into confirm-sent. Phase 18 §E: the lead follows
    // the job through the database derive, so no lead field is written here.
    expect(setCalls.some((values) => values.status === "sent")).toBe(true);
    expect(setCalls.some((values) => "funnel_stage" in values || "latest_quote_cents" in values || "quotation_sent_at" in values || "quote_valid_days" in values)).toBe(false);
  });

  it("stores the remote expiry unchanged when Zoho provides one", async () => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow("2026-09-25")],
      remote: makeRemote({ estimate_number: "QT-677815", date: "2026-09-19", expiry_date: "2026-09-25" }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result).toEqual({ ok: true });
    const stored = setCalls.find((values) => "customer_message" in values);
    expect(stored).toMatchObject({ expiry_date: "2026-09-25" });
    expect(String(stored?.customer_message)).toContain("valid until 2026-09-25");
  });

  it.each([
    ["an expiry before the issue date", { date: "2026-09-19", expiry_date: "2026-09-10" }],
    ["a missing issue date", { date: "", expiry_date: "2026-09-25" }],
  ])("rejects %s", async (_case, patch) => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow(null)],
      remote: makeRemote({ estimate_number: "QT-677815", ...patch }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result).toEqual({ ok: false, error: "The Zoho quotation dates are incomplete" });
    expect(setCalls).toHaveLength(0);
  });

  it.each(["5%", "5.00%"])("imports the explicit percent discount %s", async (discount) => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow(null)],
      remote: makeRemote({
        estimate_number: "QT-677815",
        date: "2026-09-19",
        expiry_date: "",
        total: 2055,
        line_items: [
          { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: "0%" },
          { item_id: "item-9", name: "Sheer", description: "day curtain", quantity: 2, rate: 450, discount },
        ],
      }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result).toEqual({ ok: true });
    const stored = setCalls.find((values) => "customer_message" in values);
    expect(stored).toMatchObject({ quoted_total_cents: 205_500 });
    const lines = JSON.parse(String(stored?.lines)) as Array<{ discountPercent: number }>;
    expect(lines[1].discountPercent).toBe(5);
  });

  it("rejects a flat line discount without writing anything", async () => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow(null)],
      remote: makeRemote({
        estimate_number: "QT-677815",
        line_items: [
          { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: "0%" },
          { item_id: "item-9", name: "Sheer", description: "day curtain", quantity: 2, rate: 450, discount: 50 },
        ],
      }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("The Zoho quotation cannot be imported");
    expect(setCalls).toHaveLength(0);
  });

  it.each([
    ["a document-level discount", { discount: "5%" }],
    ["tax", { tax_total: 25 }],
    ["an adjustment", { adjustment: 5 }],
    ["shipping", { shipping_charge: 12 }],
  ])("rejects %s without writing anything", async (_case, patch) => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow(null)],
      remote: makeRemote({ estimate_number: "QT-677815", ...patch }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("The Zoho quotation cannot be imported");
    expect(setCalls).toHaveLength(0);
  });

  it("rejects a Zoho total that does not reconcile to the valid lines", async () => {
    setupQuoteFlow({
      quotationReads: [quoteFlowDraftRow(), undefined, quoteFlowZohoDraftRow(null)],
      remote: makeRemote({ estimate_number: "QT-677815", total: 2000 }),
    });

    const result = await importExistingZohoQuotation(importInput);

    expect(result).toEqual({ ok: false, error: "The Zoho line items do not add up to the Zoho total; reconcile it in Zoho Books first" });
    expect(setCalls).toHaveLength(0);
  });
});

describe("createQuotationRevision", () => {
  // The source read, the authorizedOrder lookup and the status re-check hit
  // the same two tables; inside the transaction the forUpdate reads return
  // the same rows again.
  function setupRevision(source: Record<string, unknown>) {
    const order = {
      id: ORDER_ID,
      display_id: "DW-1",
      order_reference: "DW-1",
      current_status: "quotation_sent",
      consultant_id: "consult-1",
      customer_id: "cust-1",
      customer_name: "Jamie Tan",
      customer_email: null,
      customer_mobile: null,
      consultant_name: "Kenny",
    };
    mocks.selectFrom.mockImplementation((table: string) =>
      builder(table === "order_quotations" ? source : table === "orders" ? order : undefined));
    const trx = {
      selectFrom: (table: string) =>
        builder(table === "orders" ? { current_status: "quotation_sent" } : table === "order_quotations" ? source : undefined),
      updateTable: (table: string) => mocks.updateTable(table),
      insertInto: () => builder({}),
      getExecutor,
    };
    mocks.transaction.mockReturnValue({ execute: async (cb: (tx: typeof trx) => unknown) => cb(trx) });
  }

  const sentQuote = () => ({ ...makeQuote(CANONICAL_HASH), revision: 1, customer_message: "sent message" });

  it("serializes the locked jsonb lines into the revision insert", async () => {
    setupRevision(sentQuote());

    const result = await createQuotationRevision(QUOTE_ID);

    expect(result).toEqual({ id: expect.any(String) });
    const inserted = insertCalls.find((values) => "crm_quote_key" in values);
    expect(inserted).toMatchObject({ order_id: ORDER_ID, revision: 2, status: "local_draft" });
    // locked.lines arrives from node-postgres as a JS array; the jsonb column
    // needs serialized JSON text, not a Postgres array literal.
    expect(inserted?.lines).toBe(JSON.stringify(LINES));
  });

  it("supersedes the source quotation inside the same transaction", async () => {
    setupRevision(sentQuote());

    await createQuotationRevision(QUOTE_ID);

    const superseded = setCalls.find((values) => values.status === "superseded");
    expect(superseded).toBeTruthy();
    expect(superseded).toHaveProperty("superseded_at");
  });

  it("rejects a source that is not sent and inserts nothing", async () => {
    setupRevision({ ...sentQuote(), status: "local_draft" });

    await expect(createQuotationRevision(QUOTE_ID)).rejects.toThrow("Only a sent quotation needs a revision");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });
});

// Phase 18 §E: confirmQuotationSent no longer writes the lead's stage or
// quote fields — the database derive moves the lead from the job.
describe("confirmQuotationSent writes no lead fields", () => {
  it("leaves the lead alone when the quotation has an expiry", async () => {
    setupQuoteFlow({ quotationReads: [quoteFlowZohoDraftRow("2026-09-26")], remote: makeRemote() });

    await confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" });

    expect(setCalls.some((values) => values.status === "sent")).toBe(true);
    expect(setCalls.some((values) => "funnel_stage" in values || "latest_quote_cents" in values || "quotation_sent_at" in values || "quote_valid_days" in values)).toBe(false);
  });

  it("leaves the lead alone when the quotation has no expiry", async () => {
    setupQuoteFlow({ quotationReads: [quoteFlowZohoDraftRow(null)], remote: makeRemote() });

    await confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" });

    expect(setCalls.some((values) => values.status === "sent")).toBe(true);
    expect(setCalls.some((values) => "funnel_stage" in values || "latest_quote_cents" in values || "quotation_sent_at" in values || "quote_valid_days" in values)).toBe(false);
  });
});

describe("saveQuotation on a sent quotation", () => {
  const saveInput = (quotationId: string, updatedAt: string) => ({
    orderId: ORDER_ID, quotationId, expectedUpdatedAt: updatedAt, issueDate: "2026-09-24", expiryDate: null,
    lines: LINES, customerMessage: "", notes: "", terms: "",
  });
  const matchingSaveInput = (quotationId: string, updatedAt: string) => ({
    orderId: ORDER_ID,
    quotationId,
    expectedUpdatedAt: updatedAt,
    issueDate: "2026-09-10",
    expiryDate: "2026-09-17",
    lines: LINES,
    customerMessage: "updated customer message",
    notes: "leave with maid",
    terms: "50% deposit",
  });

  function setupSave(orderStatus: string, current: Record<string, unknown>) {
    const order = { id: ORDER_ID, display_id: "DW-1", order_reference: "DW-1", current_status: orderStatus, consultant_id: "consult-1", customer_id: "cust-1", customer_name: "Jamie Tan", customer_email: null, customer_mobile: null, consultant_name: "Kenny" };
    mocks.selectFrom.mockImplementation((table: string) => builder(table === "orders" ? order : undefined));
    const trx = {
      selectFrom: (table: string) => builder(table === "orders" ? order : table === "order_quotations" ? current : undefined),
      updateTable: (table: string) => mocks.updateTable(table),
      insertInto: () => builder({}),
      getExecutor,
    };
    mocks.transaction.mockReturnValue({ execute: async (cb: (tx: typeof trx) => unknown) => cb(trx) });
    mocks.updateTable.mockImplementation(() => builder({ id: QUOTE_ID }));
  }

  it.each([{ invoice_sync_state: "pending" }, { invoice_sync_state: "uncertain" }, { payment_sync_state: "pending" }, { payment_sync_state: "uncertain" }])("does not edit during a financial claim %j", async patch => {
    const current = { ...makeQuote(CANONICAL_HASH), ...patch };
    setupSave("quotation_sent", current);
    await expect(saveQuotation(saveInput(QUOTE_ID, current.updated_at.toISOString()))).rejects.toThrow("operation is in progress");
    expect(setCalls).toEqual([]);
  });

  it("moves a sent quotation back to local_draft and keeps its sent fields", async () => {
    const updatedAt = new Date("2026-09-22T04:03:36.347Z");
    setupSave("quotation_sent", { ...makeQuote(CANONICAL_HASH), status: "sent", sent_at: updatedAt, updated_at: updatedAt });

    await saveQuotation(saveInput(QUOTE_ID, updatedAt.toISOString()));

    const saved = setCalls.find((values) => values.status === "local_draft");
    expect(saved).toBeTruthy();
    expect(saved?.lines).toBe(JSON.stringify(LINES));
    expect(saved).not.toHaveProperty("sent_at");
    expect(saved).not.toHaveProperty("sent_by");
  });

  it.each(["zoho_draft", "sent"])("keeps %s and all Zoho/PDF/sent state on a message-only save", async (status) => {
    const updatedAt = new Date("2026-09-22T04:03:36.347Z");
    setupSave("quotation_sent", {
      ...makeQuote(CANONICAL_HASH),
      status,
      sent_at: status === "sent" ? updatedAt : null,
      customer_message: "old customer message",
      pdf_storage_path: "quotes/o/q/h.pdf",
      pdf_sha256: "sha",
      updated_at: updatedAt,
    });

    await saveQuotation(matchingSaveInput(QUOTE_ID, updatedAt.toISOString()));

    expect(setCalls).toEqual([{ customer_message: "updated customer message", sync_error: null, updated_by: "ops-user" }]);
  });

  it.each([
    ["line", { lines: [{ ...LINES[0], rateCents: 100_000 }, LINES[1]] }],
    ["date", { issueDate: "2026-09-11" }],
    ["note", { notes: "changed note" }],
    ["term", { terms: "changed terms" }],
  ])("demotes a linked quotation when a Zoho %s changes", async (_case, patch) => {
    const updatedAt = new Date("2026-09-22T04:03:36.347Z");
    setupSave("quotation_sent", { ...makeQuote(CANONICAL_HASH), status: "zoho_draft", updated_at: updatedAt });

    await saveQuotation({ ...matchingSaveInput(QUOTE_ID, updatedAt.toISOString()), ...patch });

    expect(setCalls.find((values) => values.status === "local_draft")).toBeTruthy();
  });

  it("keeps an unchanged linked local_draft quotation on the ordinary save path", async () => {
    const updatedAt = new Date("2026-09-22T04:03:36.347Z");
    setupSave("quotation_sent", { ...makeQuote(CANONICAL_HASH), status: "local_draft", updated_at: updatedAt });

    await saveQuotation(matchingSaveInput(QUOTE_ID, updatedAt.toISOString()));

    expect(setCalls.find((values) => values.status === "local_draft")).toBeTruthy();
  });

  it("refuses once the deposit is recorded", async () => {
    setupSave("deposit_received", { ...makeQuote(CANONICAL_HASH), status: "sent" });
    await expect(saveQuotation(saveInput(QUOTE_ID, new Date().toISOString())))
      .rejects.toThrow("This quotation is final — the deposit has been recorded");
  });

  it("refuses a quotation that already has a Zoho invoice while the order is still quotation_sent", async () => {
    // DW-2026-0043 deadlock: conversion wrote zoho_invoice_id, renumbering
    // failed, the order stayed quotation_sent — the quote must still be final.
    const updatedAt = new Date("2026-09-22T04:03:36.347Z");
    setupSave("quotation_sent", { ...makeQuote(CANONICAL_HASH), status: "sync_failed", zoho_invoice_id: "inv-1", updated_at: updatedAt });

    await expect(saveQuotation(saveInput(QUOTE_ID, updatedAt.toISOString())))
      .rejects.toThrow(QUOTATION_INVOICED_MESSAGE);

    expect(setCalls.find((values) => values.status === "local_draft")).toBeUndefined();
  });
});

describe("syncQuotation for a previously-sent quotation", () => {
  const SENT_AT = new Date("2026-09-22T04:03:36.347Z");
  const UPDATED_AT = new Date("2026-09-24T02:00:00.000Z");
  const EDITED_LINES = [{ ...LINES[0], rateCents: 50000 }];

  function editedSentRow(overrides: Record<string, unknown> = {}) {
    return {
      ...makeQuote(CANONICAL_HASH), status: "local_draft", sent_at: SENT_AT, sent_by: "consult-1", sent_channel: "WhatsApp",
      zoho_estimate_id: "est-1", zoho_estimate_number: "QT-677819", zoho_last_modified_time: "t1",
      lines: EDITED_LINES, quoted_total_cents: 50000, updated_at: UPDATED_AT, ...overrides,
    };
  }

  function setupSync(row: Record<string, unknown>, remoteBefore: Record<string, unknown>, remoteAfter: Record<string, unknown>[]) {
    const order = { id: ORDER_ID, display_id: "DW-1", order_reference: "DW-1", current_status: "quotation_sent", consultant_id: "consult-1", customer_id: "cust-1", customer_name: "Jamie Tan", customer_email: null, customer_mobile: null, consultant_name: "Kenny", lead_id: "lead-1", appointment_id: null };
    const tables: Record<string, unknown[]> = {
      order_quotations: [row],
      orders: [order],
    };
    // The customer link is read before the claim and re-read after it — a
    // stable row, not a consumed queue entry.
    mocks.selectFrom.mockImplementation((table: string) =>
      builder(table === "customer_zoho_links" ? { zoho_contact_id: "contact-1" } : tables[table]?.shift()));
    mocks.updateTable.mockImplementation(() => builder({ ...row, status: "syncing" }));
    const trx = {
      selectFrom: (table: string) => builder(
        table === "orders" ? order
          : table === "order_quotation_versions" ? { max_version: 1 }
          : table === "leads" ? { id: "lead-1" }
          : undefined),
      updateTable: (table: string) => mocks.updateTable(table),
      insertInto: () => builder({}),
      getExecutor,
    };
    mocks.transaction.mockReturnValue({ execute: async (cb: (tx: typeof trx) => unknown) => cb(trx) });
    mocks.getZohoEstimate.mockResolvedValueOnce(remoteBefore);
    for (const remote of remoteAfter) mocks.getZohoEstimate.mockResolvedValueOnce(remote);
    mocks.syncZohoEstimate.mockResolvedValue({ estimate_id: "est-1", estimate_number: "QT-677819" });
    mocks.getZohoEstimatePdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70, 45]));
    mocks.adminClient.mockReturnValue({ storage: { from: () => ({ upload: async () => ({ error: null }) }) } });
    mocks.getZohoBooksBinding.mockResolvedValue({ crmKeyFieldId: "cf-1", crmKeyApiName: "cf_crm_quote_key", estimateTemplateId: "tmpl-1" });
  }

  // makeRemote(...) builds a Zoho estimate matching the CRM row; pass the
  // edited lines so the post-sync snapshot and total match.
  const remoteFor = (status: string, lines = EDITED_LINES, modified = "t1") =>
    makeRemote({ status, last_modified_time: modified, total: lines.reduce((sum, line) => sum + line.rateCents * line.quantity, 0) / 100, line_items: lines.map((line) => ({ item_id: line.zohoItemId ?? undefined, name: line.name, description: line.description, quantity: line.quantity, rate: line.rateCents / 100, discount: `${line.discountPercent}%` })) });

  it("updates the same Zoho estimate, returns to sent and writes a version snapshot", async () => {
    setupSync(editedSentRow(), remoteFor("sent", LINES), [remoteFor("sent", EDITED_LINES, "t2")]);

    await syncQuotation(QUOTE_ID);

    expect(mocks.syncZohoEstimate).toHaveBeenCalledWith(expect.objectContaining({ estimateId: "est-1" }));
    expect(setCalls.find((values) => values.status === "sent")).toMatchObject({ zoho_estimate_number: "QT-677819", zoho_last_modified_time: "t2" });
    const version = insertCalls.find((values) => "version" in values);
    expect(version).toMatchObject({ quotation_id: QUOTE_ID, version: 2, quoted_total_cents: 50000 });
    expect(version?.lines).toBe(JSON.stringify(EDITED_LINES));
    expect(setCalls.find((values) => "price_quoted_cents" in values)).toMatchObject({ price_quoted_cents: 50000 });
    expect(mocks.assertOrderAmountWritesOpen).toHaveBeenCalledWith(expect.anything(), ORDER_ID, { priceQuotedCents: 50000 });
    // Phase 18 §E: the price reaches the job only, never the lead.
    expect(setCalls.some((values) => "latest_quote_cents" in values)).toBe(false);
  });

  it("does not write the order price when the payment amount guard refuses a re-sync", async () => {
    setupSync(editedSentRow(), remoteFor("sent", LINES), [remoteFor("sent", EDITED_LINES, "t2")]);
    mocks.assertOrderAmountWritesOpen.mockRejectedValueOnce(new Error("payment in flight"));

    await expect(syncQuotation(QUOTE_ID)).rejects.toThrow("payment in flight");

    expect(setCalls.find((values) => "price_quoted_cents" in values)).toBeUndefined();
  });

  it("re-marks the estimate sent when Zoho reverted it to draft on edit", async () => {
    setupSync(editedSentRow(), remoteFor("sent", LINES), [remoteFor("draft", EDITED_LINES, "t2"), remoteFor("sent", EDITED_LINES, "t3")]);

    await syncQuotation(QUOTE_ID);

    expect(mocks.markZohoEstimateSent).toHaveBeenCalledWith("est-1");
    expect(setCalls.find((values) => values.status === "sent")).toMatchObject({ zoho_last_modified_time: "t3" });
  });

  it("refuses an invoiced estimate without entering conflict", async () => {
    setupSync(editedSentRow(), { ...remoteFor("invoiced", LINES), invoice_ids: ["inv-1"] }, []);

    await expect(syncQuotation(QUOTE_ID)).rejects.toThrow("already been invoiced");
    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "sync_failed")).toBeTruthy();
    expect(setCalls.find((values) => values.status === "conflict")).toBeUndefined();
  });

  it("refuses a quotation that already has a Zoho invoice before claiming or touching Zoho", async () => {
    setupSync(editedSentRow({ status: "sync_failed", zoho_invoice_id: "inv-1" }), remoteFor("sent", LINES), []);
    // setupSync queues a remote the action must never read; drop it so the
    // once-queue stays clean for the next test.
    mocks.getZohoEstimate.mockReset();

    await expect(syncQuotation(QUOTE_ID)).rejects.toThrow(QUOTATION_INVOICED_MESSAGE);

    expect(mocks.getZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(setCalls.find((values) => "status" in values)).toBeUndefined();
  });

  it("does not treat a status-only timestamp change as drift", async () => {
    // Stored hash equals the remote snapshot (content unchanged), timestamp moved by mark-sent.
    const remote = remoteFor("sent", LINES, "t9");
    setupSync(editedSentRow({ synced_payload_hash: estimateSnapshotHash(remote as Record<string, unknown>) }), remote, [remoteFor("sent", EDITED_LINES, "t10")]);

    await syncQuotation(QUOTE_ID);

    expect(setCalls.find((values) => values.status === "conflict")).toBeUndefined();
    expect(setCalls.find((values) => values.status === "sent")).toBeTruthy();
  });

  it("syncs a previously-sent quotation whose remote never had a CRM Quote Key", async () => {
    // An estimate brought in via "Use existing Zoho quote" carries no CRM
    // Quote Key until a successful sync stamps it; the absence must not
    // conflict.
    setupSync(
      editedSentRow(),
      { ...remoteFor("sent", LINES), custom_fields: [] },
      [{ ...remoteFor("sent", EDITED_LINES, "t2"), custom_fields: [] }],
    );

    await syncQuotation(QUOTE_ID);

    expect(setCalls.find((values) => values.status === "sent")).toBeTruthy();
    expect(setCalls.find((values) => values.status === "conflict")).toBeUndefined();
  });

  it("still refuses a remote carrying a different CRM Quote Key", async () => {
    setupSync(
      editedSentRow(),
      { ...remoteFor("sent", LINES), custom_fields: [{ label: "CRM Quote Key", value: "dw:other:v1:q-9" }] },
      [],
    );

    await expect(syncQuotation(QUOTE_ID)).rejects.toThrow("The Zoho CRM Quote Key changed");

    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "conflict")).toBeTruthy();
  });

  it("refuses the legacy one-way reconcile and points at the review dialog", async () => {
    setupSync(
      { ...editedSentRow(), status: "conflict" },
      makeRemote({ status: "sent", last_modified_time: "t5", custom_fields: [] }),
      [],
    );

    await expect(acknowledgeZohoConflict(QUOTE_ID)).rejects.toThrow("Review Zoho details");

    expect(setCalls).toHaveLength(0);
    expect(mocks.getZohoEstimate).not.toHaveBeenCalled();
  });

  it("accepts an already-sent remote for a never-sent quotation and stays zoho_draft", async () => {
    // A failed confirm-sent can leave Zoho "sent" while the CRM row still has
    // sent_at = null. Re-syncing must accept that remote instead of deadlocking
    // the quotation on the draft-only status check.
    const row = { ...makeQuote(CANONICAL_HASH), status: "local_draft", sent_at: null, zoho_estimate_id: "est-1", zoho_last_modified_time: "t1", updated_at: UPDATED_AT };
    setupSync(row, makeRemote({ status: "sent", last_modified_time: "t1" }), [makeRemote({ status: "sent", last_modified_time: "t2" })]);

    await syncQuotation(QUOTE_ID);

    expect(setCalls.find((values) => values.status === "zoho_draft")).toBeTruthy();
    expect(setCalls.find((values) => values.status === "sent")).toBeUndefined();
    expect(mocks.markZohoEstimateSent).not.toHaveBeenCalled();
    expect(insertCalls.find((values) => "version" in values)).toBeUndefined();
  });

  it("syncs a never-sent quotation even when another Zoho invoice holds the matching number", async () => {
    // Zoho Books owns invoice numbering; an unrelated invoice holding the
    // quotation's suffix no longer gates the send.
    const row = { ...makeQuote(CANONICAL_HASH), status: "local_draft", sent_at: null, zoho_estimate_id: "est-1", zoho_last_modified_time: "t1", updated_at: UPDATED_AT };
    setupSync(row, makeRemote({ status: "sent", last_modified_time: "t1" }), [makeRemote({ status: "sent", last_modified_time: "t2" })]);
    mocks.findZohoInvoicesByNumber.mockResolvedValue([{ invoice_id: "other", invoice_number: "INV-677819" }]);

    await syncQuotation(QUOTE_ID);

    expect(mocks.findZohoInvoicesByNumber).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "zoho_draft")).toBeTruthy();
    expect(setCalls.find((values) => values.status === "sync_failed")).toBeUndefined();
    expect(setCalls.find((values) => values.status === "conflict")).toBeUndefined();
  });
});

describe("confirmQuotationSent first send", () => {
  it("refuses a quotation that was already sent", async () => {
    setupQuoteFlow({ quotationReads: [{ ...quoteFlowZohoDraftRow(null), sent_at: new Date() }], remote: makeRemote() });
    await expect(confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" }))
      .rejects.toThrow("already been sent");
  });

  it("stores Zoho's post-send timestamp and writes version 1", async () => {
    setupQuoteFlow({ quotationReads: [quoteFlowZohoDraftRow(null)], remote: makeRemote({ status: "draft" }) });
    mocks.getZohoEstimate.mockReset();
    mocks.getZohoEstimate.mockResolvedValueOnce(makeRemote({ status: "draft" })).mockResolvedValueOnce(makeRemote({ status: "sent", last_modified_time: "after-send" }));

    await confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" });

    expect(setCalls.find((values) => values.status === "sent")).toMatchObject({ zoho_last_modified_time: "after-send" });
    expect(insertCalls.find((values) => "version" in values)).toMatchObject({ quotation_id: QUOTE_ID, version: 1 });
    expect(mocks.assertOrderAmountWritesOpen).toHaveBeenCalledWith(expect.anything(), ORDER_ID, { priceQuotedCents: 201_000 });
  });

  it("does not write the order price when the payment amount guard refuses", async () => {
    setupQuoteFlow({ quotationReads: [quoteFlowZohoDraftRow(null)], remote: makeRemote({ status: "draft" }) });
    mocks.getZohoEstimate.mockReset();
    mocks.getZohoEstimate.mockResolvedValueOnce(makeRemote({ status: "draft" })).mockResolvedValueOnce(makeRemote({ status: "sent", last_modified_time: "after-send" }));
    mocks.assertOrderAmountWritesOpen.mockRejectedValueOnce(new Error("payment in flight"));

    await expect(confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" })).rejects.toThrow("payment in flight");

    expect(setCalls.find((values) => "price_quoted_cents" in values)).toBeUndefined();
  });
});

describe("confirmQuotationSent revised send", () => {
  it("records the re-send at order_recorded without writing another version", async () => {
    const row = quoteFlowPreviouslySentRow();
    setupQuoteFlow({ quotationReads: [row], remote: makeRemote({ status: "sent", last_modified_time: "t1" }) });

    await confirmQuotationSent({ quotationId: QUOTE_ID, channel: "Telegram", note: "Revised requirements" });

    const sentUpdate = setCalls.find((values) => values.status === "sent");
    expect(sentUpdate).toMatchObject({ zoho_status: "sent", sent_channel: "Telegram", sent_note: "Revised requirements", zoho_last_modified_time: "t1" });
    expect(sentUpdate?.sent_at).toBeInstanceOf(Date);
    expect((sentUpdate?.sent_at as Date).getTime()).toBeGreaterThan(row.sent_at.getTime());
    expect(insertCalls.find((values) => values.status === "quotation_sent")).toMatchObject({
      order_id: ORDER_ID,
      note: "Revised quotation QT-677815 sent via Telegram",
    });
    expect(insertCalls.find((values) => "version" in values)).toBeUndefined();
    // Phase 18 §E: the re-send writes no lead fields.
    expect(setCalls.some((values) => "funnel_stage" in values || "latest_quote_cents" in values || "quotation_sent_at" in values || "quote_valid_days" in values)).toBe(false);
    expect(mocks.markZohoEstimateSent).not.toHaveBeenCalled();
  });

  it("still refuses a previously-sent quotation while the order remains quotation_sent", async () => {
    setupQuoteFlow({ quotationReads: [quoteFlowPreviouslySentRow()], remote: makeRemote({ status: "sent", last_modified_time: "t1" }), orderStatus: "quotation_sent" });

    await expect(confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" }))
      .rejects.toThrow("already been sent");

    expect(mocks.getZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("invoice numbers owned by Zoho before the quote goes to the customer", () => {
  it("confirmQuotationSent proceeds even when another Zoho invoice holds the matching number", async () => {
    setupQuoteFlow({ quotationReads: [quoteFlowZohoDraftRow(null)], remote: makeRemote({ status: "draft" }) });
    mocks.findZohoInvoicesByNumber.mockResolvedValue([{ invoice_id: "other", invoice_number: "INV-677815" }]);
    mocks.getZohoEstimate.mockReset();
    mocks.getZohoEstimate.mockResolvedValueOnce(makeRemote({ status: "draft" })).mockResolvedValueOnce(makeRemote({ status: "sent", last_modified_time: "after-send" }));

    await confirmQuotationSent({ quotationId: QUOTE_ID, channel: "WhatsApp", note: "" });

    expect(mocks.findZohoInvoicesByNumber).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "sent")).toBeTruthy();
  });
});

describe("reconcile and deposit with editable quotations", () => {
  it("does not overwrite Zoho from the deprecated acknowledge action", async () => {
    const row = { ...makeQuote(CANONICAL_HASH), status: "conflict", zoho_estimate_id: "est-1", sent_at: new Date(), updated_at: new Date() };
    const order = { id: ORDER_ID, display_id: "DW-1", order_reference: "DW-1", current_status: "quotation_sent", consultant_id: "consult-1", customer_id: "cust-1", customer_name: "Jamie Tan", customer_email: null, customer_mobile: null, consultant_name: "Kenny" };
    mocks.selectFrom.mockImplementation((table: string) => builder(table === "order_quotations" ? row : table === "orders" ? order : undefined));

    await expect(acknowledgeZohoConflict(QUOTE_ID)).rejects.toThrow("Review Zoho details");

    expect(setCalls).toHaveLength(0);
    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
  });

  it("asks to sync unsynced edits before the deposit", async () => {
    // Reuse setup(...) from the ensureZohoInvoiceForOrder tests with a previously-sent local_draft quote.
    setup({ quote: { ...makeQuote(CANONICAL_HASH), status: "local_draft", sent_at: new Date() }, remote: makeRemote() });
    await expect(ensureZohoInvoiceForOrder(ORDER_ID)).rejects.toThrow("Open the current order invoice workspace");
  });
});

// Review-and-apply flow: the comparison preview binds an apply call to the
// exact CRM revision and remote snapshot the reviewer saw.
const REVIEW_ORDER = {
  id: ORDER_ID,
  display_id: "DW-1",
  order_reference: "DW-1",
  current_status: "quotation_sent",
  consultant_id: "consult-1",
  customer_id: "cust-1",
  customer_name: "Jamie Tan",
  customer_email: null,
  customer_mobile: null,
  consultant_name: "Kenny",
};
const REVIEW_LOCKED_ORDER = { current_status: "quotation_sent", lead_id: "lead-1", appointment_id: null };

function reviewRow(patch: Record<string, unknown> = {}) {
  return {
    ...makeQuote(CANONICAL_HASH),
    status: "conflict",
    sent_at: null,
    sent_by: null,
    sent_channel: null,
    customer_message: "local draft",
    zoho_estimate_id: "est-1",
    zoho_estimate_number: "QT-677816",
    zoho_last_modified_time: "t9",
    updated_at: new Date("2026-10-01T00:00:00Z"),
    ...patch,
  };
}

// A remote with explicit percentage discounts: 2 × S$450 − 10% = S$810.
function reviewRemote(patch: Record<string, unknown> = {}) {
  return makeRemote({
    date: "2026-10-05",
    expiry_date: "2026-10-12",
    notes: "remote notes",
    terms: "remote terms",
    total: 810,
    last_modified_time: "t9",
    line_items: [{ item_id: "item-9", name: "Sheer", description: "day", quantity: 2, rate: 450, discount: "10%" }],
    ...patch,
  });
}

function remoteMatchingReviewRow(patch: Record<string, unknown> = {}) {
  return reviewRemote({
    date: "2026-09-10",
    expiry_date: "2026-09-17",
    notes: "leave with maid",
    terms: "50% deposit",
    total: 2010,
    line_items: [
      { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: "0%" },
      { item_id: "item-9", name: "Sheer", description: "day curtain", quantity: 2, rate: 450, discount: "10%" },
    ],
    ...patch,
  });
}

function setupReview(row: Record<string, unknown>, remote: Record<string, unknown>) {
  const dbResults: Record<string, unknown[]> = {
    order_quotations: [row],
    orders: [REVIEW_ORDER],
  };
  mocks.selectFrom.mockImplementation((table: string) =>
    builder(table === "customer_zoho_links" ? { zoho_contact_id: "contact-1" } : dbResults[table]?.shift()));
  const trxResults: Record<string, unknown[]> = {
    order_quotation_versions: [{ max_version: 1 }],
    leads: [{ id: "lead-1", funnel_stage: "Decision Pending" }],
  };
  const trx = {
    // Orders is locked/read several times inside the transaction — sticky row,
    // not a queue that a new lock call would exhaust.
    selectFrom: (table: string) => builder(table === "orders" ? REVIEW_LOCKED_ORDER : trxResults[table]?.shift()),
    updateTable: (table: string) => mocks.updateTable(table),
    insertInto: () => builder({}),
    getExecutor,
  };
  mocks.transaction.mockReturnValue({ execute: async (cb: (tx: typeof trx) => unknown) => cb(trx) });
  mocks.updateTable.mockImplementation(() => builder({ id: QUOTE_ID }));
  mocks.getZohoEstimate.mockResolvedValue(remote);
  mocks.getZohoEstimatePdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70, 45]));
  mocks.adminClient.mockReturnValue({ storage: { from: () => ({ upload: async () => ({ error: null }) }) } });
  mocks.getZohoBooksBinding.mockResolvedValue({ crmKeyFieldId: "cf-1", crmKeyApiName: "cf_crm_quote_key", estimateTemplateId: "tmpl-1" });
}

function reviewInput(row: Record<string, unknown>, remote: Record<string, unknown>) {
  return {
    quotationId: QUOTE_ID,
    expectedUpdatedAt: new Date(row.updated_at as Date).toISOString(),
    remoteFingerprint: zohoAdoptionFingerprint(remote as Record<string, unknown>),
  };
}

describe("previewQuotationZohoDiff", () => {
  it("returns both sides, the binding fingerprints and adopt issues", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReview(row, remote);

    const preview = await previewQuotationZohoDiff(QUOTE_ID);

    expect(preview.quotationId).toBe(QUOTE_ID);
    expect(preview.crmRevision).toBe(new Date("2026-10-01T00:00:00Z").toISOString());
    expect(preview.remoteFingerprint).toBe(zohoAdoptionFingerprint(remote as Record<string, unknown>));
    expect(preview.crm).toMatchObject({ totalCents: 201_000, previouslySent: false, issueDate: "2026-09-10" });
    expect(preview.zoho).toMatchObject({ estimateNumber: "QT-677812", totalCents: 81_000, issueDate: "2026-10-05" });
    expect(preview.identical).toBe(false);
    expect(preview.adoptIssues).toEqual([]);
  });

  it("shows a readable comparison with actions blocked during a pending invoice operation", async () => {
    setupReview(reviewRow({ invoice_sync_state: "pending" }), reviewRemote());
    const preview = await previewQuotationZohoDiff(QUOTE_ID);
    expect(preview.overwriteBlockedReason).toContain("still in progress");
    expect(preview.adoptIssues.join(" ")).toContain("still in progress");
  });

  it("reports identical only when every compared field actually matches", async () => {
    const row = reviewRow();
    // Same content as the saved CRM draft, expressed the way Zoho echoes it.
    const remote = reviewRemote({
      date: "2026-09-10", expiry_date: "2026-09-17", notes: "leave with maid", terms: "50% deposit", total: 2010,
      line_items: [
        { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: "0%" },
        { item_id: "item-9", name: "Sheer", description: "day curtain", quantity: 2, rate: 450, discount: "10%" },
      ],
    });
    setupReview(row, remote);

    const preview = await previewQuotationZohoDiff(QUOTE_ID);
    expect(preview.identical).toBe(true);
    expect(preview.warnings).toEqual([]);
  });

  it("does not claim a match when a catalog item was renamed on the same item_id", async () => {
    const row = reviewRow();
    const remote = reviewRemote({
      date: "2026-09-10", expiry_date: "2026-09-17", notes: "leave with maid", terms: "50% deposit", total: 2010,
      line_items: [
        { name: "Curtains and blinds", description: "", quantity: 1, rate: 1200, discount: "0%" },
        { item_id: "item-9", name: "Renamed sheer", description: "day curtain", quantity: 2, rate: 450, discount: "10%" },
      ],
    });
    setupReview(row, remote);

    const preview = await previewQuotationZohoDiff(QUOTE_ID);
    expect(preview.identical).toBe(false);
  });

  it("warns when a previously-sent quotation's Zoho copy is not in a sent state", async () => {
    const row = reviewRow({ sent_at: new Date("2026-09-20T00:00:00Z") });
    setupReview(row, reviewRemote({ status: "draft" }));

    const preview = await previewQuotationZohoDiff(QUOTE_ID);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.warnings[0]).toContain("draft");
    expect(preview.warnings[0]).toContain("sent or accepted");
  });
});

describe("adoptZohoQuotation", () => {
  it("adopts the remote document into the same row without any Zoho write", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.markZohoEstimateSent).not.toHaveBeenCalled();
    const adopted = setCalls.find((values) => values.status === "zoho_draft");
    expect(adopted).toMatchObject({
      issue_date: "2026-10-05",
      expiry_date: "2026-10-12",
      quoted_total_cents: 81_000,
      notes: "remote notes",
      terms: "remote terms",
      zoho_estimate_number: "QT-677812",
      zoho_status: "sent",
      synced_payload_hash: estimateSnapshotHash(remote as Record<string, unknown>),
    });
    // Sent attribution is preserved: never written, never cleared.
    expect(adopted).not.toHaveProperty("sent_at");
    expect(adopted).not.toHaveProperty("sent_by");
    // The choice is recorded on the order timeline at the unchanged status.
    const audit = insertCalls.find((values) => "note" in values);
    expect(audit).toMatchObject({ order_id: ORDER_ID, status: "quotation_sent", created_by: "ops-user" });
    expect(String(audit?.note)).toContain("used the Zoho details");
    // A plain (non-generated) message is preserved verbatim.
    expect(adopted?.customer_message).toBe("local draft");
    // The unsent quote is not marked sent — Confirm quotation sent is still required.
    expect(setCalls.find((values) => values.status === "sent")).toBeUndefined();
    expect(insertCalls.find((values) => "version" in values)).toBeUndefined();
  });

  it("restores an unchanged conflicted link to zoho_draft without any Zoho write", async () => {
    const row = reviewRow({ status: "conflict" });
    const remote = remoteMatchingReviewRow();
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.markZohoEstimateSent).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "zoho_draft")).toBeTruthy();
    const audit = insertCalls.find((values) => "note" in values);
    expect(String(audit?.note)).toContain("re-linked to the unchanged Zoho quotation");
    expect(String(audit?.note)).toContain("Zoho status: sent");
  });

  it("restores an unchanged sync_failed sent quotation to sent without any Zoho write", async () => {
    const row = reviewRow({ status: "sync_failed", sent_at: new Date("2026-09-20T00:00:00Z"), sent_by: "consult-1", sent_channel: "WhatsApp" });
    const remote = remoteMatchingReviewRow();
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.markZohoEstimateSent).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "sent")).toBeTruthy();
    const audit = insertCalls.find((values) => "note" in values);
    expect(String(audit?.note)).toContain("re-linked to the unchanged Zoho quotation");
  });

  it("refreshes a generated customer message when price and dates change", async () => {
    const row = reviewRow({
      customer_message: defaultCustomerMessage({ customerName: "Jamie Tan", displayId: "QT-677816", totalCents: 201_000, expiryDate: "2026-09-17" }),
    });
    const remote = reviewRemote();
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    const adopted = setCalls.find((values) => values.status === "zoho_draft");
    expect(String(adopted?.customer_message)).toContain("QT-677812");
    expect(String(adopted?.customer_message)).toContain("valid until 2026-10-12");
  });

  it("returns a previously-sent quotation to sent with a version snapshot and price propagation", async () => {
    const row = reviewRow({ sent_at: new Date("2026-09-20T00:00:00Z"), sent_by: "consult-1", sent_channel: "WhatsApp" });
    const remote = reviewRemote();
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    const adopted = setCalls.find((values) => values.status === "sent");
    expect(adopted).toBeTruthy();
    expect(adopted).not.toHaveProperty("sent_at");
    const version = insertCalls.find((values) => "version" in values);
    expect(version).toMatchObject({ quotation_id: QUOTE_ID, version: 2, quoted_total_cents: 81_000 });
    expect(setCalls.find((values) => "price_quoted_cents" in values)).toMatchObject({ price_quoted_cents: 81_000 });
    expect(mocks.assertOrderAmountWritesOpen).toHaveBeenCalledWith(expect.anything(), ORDER_ID, { priceQuotedCents: 81_000 });
    // Phase 18 §E: the price reaches the job only, never the lead.
    expect(setCalls.some((values) => "latest_quote_cents" in values)).toBe(false);
  });

  it("rejects when Zoho moved since the preview and restores the prior status", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReview(row, remote);

    await expect(adoptZohoQuotation({ ...reviewInput(row, remote), remoteFingerprint: "stale" }))
      .rejects.toThrow("changed since it was previewed");

    expect(mocks.getZohoEstimatePdf).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "conflict" && "sync_error" in values)).toBeTruthy();
    expect(setCalls.find((values) => "lines" in values)).toBeUndefined();
  });

  it("rejects when the CRM row moved since the preview without claiming", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReview(row, remote);

    await expect(adoptZohoQuotation({ ...reviewInput(row, remote), expectedUpdatedAt: new Date("2026-10-02T00:00:00Z").toISOString() }))
      .rejects.toThrow("changed since it was previewed");

    expect(setCalls).toHaveLength(0);
    expect(mocks.getZohoEstimate).not.toHaveBeenCalled();
  });

  it("rejects unsupported remote financial structures instead of reinterpreting them", async () => {
    const row = reviewRow();
    const remote = reviewRemote({ line_items: [{ name: "Sheer", quantity: 2, rate: 450, discount: 50 }] });
    setupReview(row, remote);

    await expect(adoptZohoQuotation(reviewInput(row, remote))).rejects.toThrow("cannot be adopted");

    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.getZohoEstimatePdf).not.toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "conflict" && "sync_error" in values)).toBeTruthy();
  });

  it("refuses a duplicate apply when the claim was already taken", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReview(row, remote);
    mocks.updateTable.mockImplementation(() => builder(undefined)); // racing apply won the claim

    await expect(adoptZohoQuotation(reviewInput(row, remote))).rejects.toThrow("already being processed");
    expect(mocks.getZohoEstimate).not.toHaveBeenCalled();
  });

  it("rejects a remote with no customer identity as unverified", async () => {
    const row = reviewRow();
    const remote = reviewRemote({ customer_id: null });
    setupReview(row, remote);

    await expect(adoptZohoQuotation(reviewInput(row, remote))).rejects.toThrow("different customer");
    expect(mocks.getZohoEstimatePdf).not.toHaveBeenCalled();
  });

  it("rejects lines the CRM schema cannot hold even when the remote parses", async () => {
    const row = reviewRow();
    const remote = reviewRemote({ line_items: [{ name: "Sheer", quantity: -2, rate: 450 }], total: -900 });
    setupReview(row, remote);

    await expect(adoptZohoQuotation(reviewInput(row, remote))).rejects.toThrow("cannot be represented");
    expect(setCalls.find((values) => "lines" in values)).toBeUndefined();
  });

  it("adopts an explicit percentage with Zoho's consistent derived amounts", async () => {
    const row = reviewRow();
    const remote = reviewRemote({
      total: 180,
      line_items: [{ item_id: "item-9", name: "Sheer", description: "day", quantity: 2, rate: 100, discount: "10%", discount_amount: 20, item_total: 180 }],
    });
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    const adopted = setCalls.find((values) => values.status === "zoho_draft");
    expect(adopted).toMatchObject({ quoted_total_cents: 18_000 });
    const lines = JSON.parse(String(adopted?.lines)) as Array<{ discountPercent: number }>;
    expect(lines[0].discountPercent).toBe(10);
  });

  it("adopts a draft remote onto a previously-sent row without touching Zoho or sent attribution", async () => {
    // Product behavior with explicit visibility: the CRM keeps its original
    // sent record, nothing is written or marked in Zoho, and the audit note
    // records the remote status the reviewer saw.
    const row = reviewRow({ sent_at: new Date("2026-09-20T00:00:00Z"), sent_by: "consult-1", sent_channel: "WhatsApp" });
    const remote = reviewRemote({ status: "draft" });
    setupReview(row, remote);

    await adoptZohoQuotation(reviewInput(row, remote));

    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
    expect(mocks.markZohoEstimateSent).not.toHaveBeenCalled();
    const adopted = setCalls.find((values) => values.status === "sent");
    expect(adopted).toBeTruthy();
    expect(adopted).toMatchObject({ zoho_status: "draft" });
    expect(adopted).not.toHaveProperty("sent_at");
    const audit = insertCalls.find((values) => "note" in values);
    expect(String(audit?.note)).toContain("draft");
  });

  it("rejects a remote with a non-calendar date before any storage write", async () => {
    const row = reviewRow();
    const remote = reviewRemote({ date: "2026-02-30" });
    setupReview(row, remote);

    await expect(adoptZohoQuotation(reviewInput(row, remote))).rejects.toThrow("dates");
    expect(mocks.getZohoEstimatePdf).not.toHaveBeenCalled();
    expect(setCalls.find((values) => "issue_date" in values)).toBeUndefined();
  });
});

describe("overwriteZohoWithCrmQuotation", () => {
  // The reviewed overwrite claims the previewed row once, straight to
  // syncing: the guard reads the row/order/link, then syncQuotationInternal
  // reads them again as its seed. Remote fetches: guard check, pre-push
  // fingerprint, post-write verify, post-PDF check.
  function setupReviewedSync(row: Record<string, unknown>, remote: Record<string, unknown>, remoteMatchesCrm: Record<string, unknown>) {
    setupReview(row, remote);
    mocks.selectFrom.mockImplementation((table: string) => {
      const results: Record<string, unknown[]> = {
        order_quotations: [row, row],
        orders: [REVIEW_ORDER, REVIEW_ORDER],
      };
      return builder(table === "customer_zoho_links" ? { zoho_contact_id: "contact-1" } : results[table]?.shift());
    });
    mocks.getZohoEstimate.mockReset();
    mocks.getZohoEstimate
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce(remote)
      .mockResolvedValue(remoteMatchesCrm);
    mocks.syncZohoEstimate.mockResolvedValue({ estimate_id: "est-1", estimate_number: "QT-677816" });
  }

  it("claims the previewed conflict row once and pushes the saved CRM version to the same estimate", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReviewedSync(row, remote, makeRemote({ status: "sent", last_modified_time: "t9" }));

    await overwriteZohoWithCrmQuotation(reviewInput(row, remote));

    // One claim straight to syncing — no reset-to-local_draft window that an
    // unpreviewed save could slip through.
    expect(setCalls[0]).toMatchObject({ status: "syncing" });
    expect(setCalls.find((values) => values.status === "local_draft")).toBeUndefined();
    expect(mocks.syncZohoEstimate).toHaveBeenCalledWith(expect.objectContaining({ estimateId: "est-1" }));
    expect(setCalls.find((values) => values.status === "zoho_draft")).toBeTruthy();
    const audit = insertCalls.find((values) => "note" in values);
    expect(String(audit?.note)).toContain("overwrote Zoho Books");
  });

  it("pushes a previously-sent quotation whose Zoho copy was edited", async () => {
    // A plain sync refuses a sent row outright; the reviewed binding is the
    // approval to push the CRM side back over the remote edit.
    const row = reviewRow({ status: "sent", sent_at: new Date("2026-09-20T00:00:00Z"), sent_by: "consult-1", sent_channel: "WhatsApp" });
    const remote = reviewRemote({ last_modified_time: "t10" });
    setupReviewedSync(row, remote, makeRemote({ status: "sent", last_modified_time: "t10" }));

    await overwriteZohoWithCrmQuotation(reviewInput(row, remote));

    expect(mocks.syncZohoEstimate).toHaveBeenCalledWith(expect.objectContaining({ estimateId: "est-1" }));
    expect(setCalls.find((values) => values.status === "sent")).toBeTruthy();
    expect(insertCalls.find((values) => "version" in values)).toBeTruthy();
  });

  it("pushes a zoho_draft quotation whose remote drifted — the review approves that exact drift", async () => {
    const row = reviewRow({ status: "zoho_draft" });
    // Remote moved (t10 vs stored t9) and carries different lines, so a plain
    // sync would report drift; the reviewed fingerprint is what authorizes it.
    const remote = reviewRemote({ last_modified_time: "t10" });
    setupReviewedSync(row, remote, makeRemote({ status: "sent", last_modified_time: "t10" }));

    await overwriteZohoWithCrmQuotation(reviewInput(row, remote));

    expect(mocks.syncZohoEstimate).toHaveBeenCalled();
    expect(setCalls.find((values) => values.status === "zoho_draft")).toBeTruthy();
  });

  it("loses the atomic claim when the row was saved after the preview", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReviewedSync(row, remote, makeRemote({ status: "sent", last_modified_time: "t9" }));
    mocks.updateTable.mockImplementation(() => builder(undefined)); // another save won the claim

    await expect(overwriteZohoWithCrmQuotation(reviewInput(row, remote))).rejects.toThrow("changed or is already syncing");
    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
  });

  it("rejects when Zoho changed while its PDF was downloading", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    const remoteMatchesCrm = makeRemote({ status: "sent", last_modified_time: "t9" });
    setupReviewedSync(row, remote, remoteMatchesCrm);
    mocks.getZohoEstimate.mockReset();
    mocks.getZohoEstimate
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce(remoteMatchesCrm)
      .mockResolvedValue({ ...remoteMatchesCrm, notes: "changed during download", last_modified_time: "t11" });

    await expect(overwriteZohoWithCrmQuotation(reviewInput(row, remote))).rejects.toThrow("while its PDF was being fetched");
    // Recoverable failure — the row lands back on sync_failed, not a false success.
    expect(setCalls.find((values) => values.status === "sync_failed")).toBeTruthy();
    expect(setCalls.find((values) => values.status === "zoho_draft")).toBeUndefined();
  });

  it("rejects when Zoho moved since the preview before any write", async () => {
    const row = reviewRow();
    const remote = reviewRemote();
    setupReview(row, remote);

    await expect(overwriteZohoWithCrmQuotation({ ...reviewInput(row, remote), remoteFingerprint: "stale" }))
      .rejects.toThrow("changed since it was previewed");

    expect(setCalls).toHaveLength(0);
    expect(mocks.syncZohoEstimate).not.toHaveBeenCalled();
  });
});

describe("UI action wrappers", () => {
  it("returns a guard message instead of throwing", async () => {
    mocks.selectFrom.mockImplementation(() => builder(undefined));
    await expect(syncQuotationUi(QUOTE_ID)).resolves.toEqual({ ok: false, error: "Quotation not found" });
  });
  it("hides unexpected errors behind a fallback", async () => {
    mocks.selectFrom.mockImplementation(() => { throw new Error("connection terminated unexpectedly"); });
    const result = await saveQuotationUi({ orderId: ORDER_ID, quotationId: null, expectedUpdatedAt: null, issueDate: "2026-09-24", expiryDate: null, lines: LINES, customerMessage: "", notes: "", terms: "" });
    expect(result).toEqual({ ok: false, error: "The quotation could not be saved. Refresh and try again." });
  });
});

// The workspace closes matching on the returned identity — both link paths
// must hand back the authoritative Zoho contact, and a stored title over
// Zoho's cap must fail before the non-idempotent create POST.
describe("Zoho customer link identity", () => {
  const linkOrder = {
    id: ORDER_ID,
    current_status: "order_recorded",
    consultant_id: "consult-1",
    display_id: "DW-1",
    order_reference: "DW-1",
    site_address: "Blk 1 Tampines",
    price_quoted_cents: 0,
    deposit_cents: 0,
    customer_id: "customer-1",
    customer_name: "Tan Wei Ming",
    customer_salutation: "Mr.",
    customer_email: "tan@example.com",
    customer_mobile: "+6591234567",
    consultant_name: "Kenny",
  };

  beforeEach(() => {
    mocks.selectFrom.mockImplementation((table: string) =>
      builder(table === "orders" ? { ...linkOrder } : undefined));
    mocks.insertInto.mockImplementation(() => builder({}));
    // The link write runs inside a transaction: no orders under the fake
    // customer, so the relink guard's orders scan returns empty and the link
    // row reads come back absent — the same default the real guard would
    // produce for a customer with no financial state. The customer row itself
    // is live (Phase 18A: a merged customer cannot take a Zoho link).
    mocks.transaction.mockReturnValue({
      execute: async (cb: (tx: unknown) => unknown) => cb({
        selectFrom: (table: string) => builder(table === "customers" ? { id: "customer-1", merged_into_id: null } : undefined),
        updateTable: (table: string) => mocks.updateTable(table),
        insertInto: () => builder({}),
        getExecutor,
      }),
    });
  });

  it("refuses to link a Zoho contact to a merged customer and writes nothing", async () => {
    mocks.transaction.mockReturnValue({
      execute: async (cb: (tx: unknown) => unknown) => cb({
        selectFrom: (table: string) => builder(table === "customers" ? { id: "customer-1", merged_into_id: "survivor-1" } : undefined),
        updateTable: (table: string) => mocks.updateTable(table),
        insertInto: () => builder({}),
        getExecutor,
      }),
    });
    mocks.getZohoContact.mockResolvedValue({ contact_id: "c-9", contact_name: "Tan Wei Ming", status: "active", contact_type: "customer" });
    await expect(confirmZohoCustomer({ orderId: ORDER_ID, zohoContactId: "c-9" }))
      .rejects.toThrow("This customer has been merged. Open the surviving customer instead.");
    expect(insertCalls).toHaveLength(0);
  });

  it("confirmZohoCustomer returns the confirmed contact and parks the title push", async () => {
    mocks.getZohoContact.mockResolvedValue({
      contact_id: "c-9",
      contact_name: "Tan Wei Ming",
      status: "active",
      contact_type: "customer",
    });

    await expect(confirmZohoCustomer({ orderId: ORDER_ID, zohoContactId: "c-9" }))
      .resolves.toEqual({ id: "c-9", name: "Tan Wei Ming" });

    expect(insertCalls[0]).toMatchObject({
      customer_id: "customer-1",
      zoho_contact_id: "c-9",
      pending_salutation: "Mr.",
      salutation_sync_error: expect.any(String),
    });
  });

  it("refuses to link anything that is not an active Zoho customer", async () => {
    mocks.getZohoContact.mockResolvedValue({
      contact_id: "c-9",
      contact_name: "Supplier Co",
      status: "active",
      contact_type: "vendor",
    });

    await expect(confirmZohoCustomer({ orderId: ORDER_ID, zohoContactId: "c-9" }))
      .rejects.toThrow("Only a Zoho customer can be linked to an order");
    expect(insertCalls).toHaveLength(0);
  });

  it("createAndConfirmZohoCustomer sends the CRM identity and returns the new contact", async () => {
    mocks.createZohoContact.mockResolvedValue({ contact_id: "c-9", contact_name: "Mr. Tan Wei Ming" });

    await expect(createAndConfirmZohoCustomer(ORDER_ID))
      .resolves.toEqual({ id: "c-9", name: "Mr. Tan Wei Ming" });

    expect(mocks.createZohoContact).toHaveBeenCalledWith({
      name: "Tan Wei Ming",
      salutation: "Mr.",
      email: "tan@example.com",
      mobile: "+6591234567",
      address: "Blk 1 Tampines",
    });
    expect(insertCalls[0]).toMatchObject({ customer_id: "customer-1", zoho_contact_id: "c-9" });
  });

  it("rejects an over-cap stored title before the non-idempotent contact POST", async () => {
    mocks.selectFrom.mockImplementation((table: string) =>
      builder(table === "orders"
        ? { ...linkOrder, customer_salutation: "x".repeat(26) }
        : undefined));

    await expect(createAndConfirmZohoCustomer(ORDER_ID))
      .rejects.toThrow("Zoho allows 25");
    expect(mocks.createZohoContact).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });

  it("keeps the uncertain-create message — a lost POST response is never retried blindly", async () => {
    mocks.createZohoContact.mockRejectedValue(new Error("Zoho 500"));

    await expect(createAndConfirmZohoCustomer(ORDER_ID))
      .rejects.toThrow("Refresh and check for the customer before trying again");
    expect(mocks.createZohoContact).toHaveBeenCalledTimes(1);
    expect(insertCalls).toHaveLength(0);
  });
});
