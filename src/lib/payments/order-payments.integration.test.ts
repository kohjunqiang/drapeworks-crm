import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  role: vi.fn(),
  redirect: vi.fn(),
  invoice: vi.fn(),
  listInvoices: vi.fn(),
  createInvoice: vi.fn(),
  updateInvoice: vi.fn(),
  listPayments: vi.fn(),
  getPayment: vi.fn(),
  createPayment: vi.fn(),
  paymentConfig: vi.fn(),
  paymentsReady: vi.fn(),
  estimate: vi.fn(),
  contact: vi.fn(),
  createContact: vi.fn(),
  listContacts: vi.fn(),
  syncEstimate: vi.fn(),
  invoicePdf: vi.fn(),
  receiptPdf: vi.fn(),
  calendarConfigured: vi.fn(),
  deleteEvent: vi.fn(),
  syncArrangement: vi.fn(),
  adminClient: vi.fn(),
  assertZohoConnectionWritable: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({ requireSession: mocks.session, requireRole: mocks.role }));
vi.mock("@/lib/supabase/admin", () => ({ adminClient: mocks.adminClient }));
vi.mock("@/lib/calendar/google", async (original) => ({
  ...(await original<typeof import("@/lib/calendar/google")>()),
  isCalendarConfigured: mocks.calendarConfigured,
  deleteEvent: mocks.deleteEvent,
}));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({ syncFulfilmentArrangement: mocks.syncArrangement }));
vi.mock("@/lib/zoho/connection", async (original) => ({
  ...(await original<typeof import("@/lib/zoho/connection")>()),
  assertZohoConnectionWritable: mocks.assertZohoConnectionWritable,
}));
vi.mock("@/lib/zoho/books", async (original) => {
  const actual = await original<typeof import("@/lib/zoho/books")>();
  const listZohoInvoicePayments = async (customerId: string, invoiceId: string) => {
    const summaries = await mocks.listPayments(customerId) as ZohoCustomerPayment[];
    const candidates = [...new Map(summaries.map((payment) => [payment.payment_id, payment])).values()];
    const payments: ZohoCustomerPayment[] = [];
    for (const summary of candidates) {
      const payment = await mocks.getPayment(summary.payment_id) as ZohoCustomerPayment;
      if (payment.payment_id !== summary.payment_id || payment.customer_id !== customerId || !Array.isArray(payment.invoices)) {
        throw new Error("A Zoho payment could not be verified. Reconcile existing payments before continuing.");
      }
      if (payment.invoices.some((invoice: { invoice_id?: string }) => invoice.invoice_id === invoiceId)) payments.push(payment);
    }
    return payments as ZohoCustomerPayment[];
  };
  return {
    ...actual,
    getZohoInvoiceBinding: async () => ({ organizationId: "org-test" }),
    getZohoInvoice: mocks.invoice,
    listZohoCustomerInvoices: mocks.listInvoices,
    createZohoOrderInvoice: mocks.createInvoice,
    updateZohoInvoiceCommercial: mocks.updateInvoice,
    listZohoCustomerPayments: mocks.listPayments,
    listZohoInvoicePayments,
    getZohoCustomerPayment: mocks.getPayment,
    createZohoCustomerPayment: mocks.createPayment,
    findZohoPaymentsByReference: async (customerId: string, invoiceId: string, reference: string) =>
      (await listZohoInvoicePayments(customerId, invoiceId)).filter((payment) => payment.reference_number === reference),
    getZohoDepositPaymentConfig: mocks.paymentConfig,
    assertZohoCustomerPaymentsReady: mocks.paymentsReady,
    getZohoEstimate: mocks.estimate,
    getZohoContact: mocks.contact,
    createZohoContact: mocks.createContact,
    listZohoContacts: mocks.listContacts,
    syncZohoEstimate: mocks.syncEstimate,
    getZohoInvoicePdf: mocks.invoicePdf,
    getZohoCustomerPaymentPdf: mocks.receiptPdf,
    updateZohoPrimaryContactSalutation: vi.fn(async () => {}),
  };
});

import { db } from "@/lib/db/kysely";
import { confirmOrderInvoiceDeposit } from "@/lib/invoices/service";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { PAYMENTS_GO_LIVE } from "@/lib/payments/legacy";
import { loadOrderMoney } from "@/lib/payments/money";
import {
  adoptZohoPayment,
  listUnknownZohoPayments,
  recheckPayment,
  recordBalancePayment,
  recordSettlement,
  restoreVoidedPayment,
  voidPayment,
} from "@/lib/actions/order-payments";
import { amendOrderPayment, updateOrder } from "@/lib/actions/orders";
import { updateMeshOrder } from "@/lib/actions/mesh-orders";
import {
  CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR,
  CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR,
  LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR,
  ORDER_PAYMENT_AMOUNT_WRITE_ERROR,
  PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR,
  ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR,
} from "@/lib/payments/amount-write-guard";
import { createInvoiceFromOrder, previewOrderInvoice, saveOrderInvoiceItems } from "@/lib/actions/order-invoice";
import { advanceOrderStatus, revertOrderStatus } from "@/lib/actions/status";
import type { ZohoCustomerPayment, ZohoInvoice } from "@/lib/zoho/books";

const url = process.env.INVOICE_FLOW_TEST_DATABASE_URL;
const actor = randomUUID();
const PRICE_CENTS = 473000;
const DEPOSIT_CENTS = 236500;
const BALANCE_CENTS = PRICE_CENTS - DEPOSIT_CENTS;
// The server refuses a receipt date after today (Singapore). Computing the
// fixture date at module load keeps it valid whenever the suite runs — a date
// captured now can never be after the server's "today" moments later.
const RECEIVED_ON = todayInSingapore();
const STATUS_SEQUENCE = [
  "order_recorded",
  "quotation_sent",
  "deposit_received",
  "po_ready",
  "sent_to_vendor",
  "sent_logistic",
  "shipping_sg",
  "delivered_checked",
  "fulfilment",
  "installation_completed",
  "completed",
] as const;
type Status = (typeof STATUS_SEQUENCE)[number];

type PaymentTestRow = {
  id: string;
  order_id: string;
  kind: string;
  amount_cents: number;
  source: string;
  state: string;
  claim_token: string | null;
  reference: string | null;
  submission_key: string | null;
  zoho_payment_id: string | null;
  zoho_payment_number: string | null;
  note: string | null;
  voided_at: Date | string | null;
  voided_by: string | null;
  void_reason: string | null;
};

type CreatePaymentInput = {
  customerId: string;
  invoiceId: string;
  amountCents: number;
  date: string;
  referenceNumber: string;
  accountId: string;
  paymentMode: string;
  description?: string;
};

const clone = <T>(value: T): T => structuredClone(value);

describe.skipIf(!url)("order payments against real Postgres", () => {
  let customerId: string;
  let leadId: string;
  let remoteInvoices: Map<string, ZohoInvoice>;
  let remotePayments: Map<string, ZohoCustomerPayment>;
  let paymentSequence: number;

  const zohoCustomerId = () => `contact-${customerId}`;
  const nonLegacyBase = () => new Date(new Date(PAYMENTS_GO_LIVE).getTime() + 60 * 60 * 1000);
  const legacyBase = () => new Date(new Date(PAYMENTS_GO_LIVE).getTime() - 24 * 60 * 60 * 1000);

  const sweepActorFixtures = async () => {
    await db.transaction().execute(async (trx) => {
      await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);
      await sql`delete from public.order_payments where order_id in (select id from public.orders where consultant_id=${actor}::uuid or customer_id in (select id from public.customers where created_by=${actor}::uuid))`.execute(trx);
      await sql`delete from public.orders where consultant_id=${actor}::uuid or customer_id in (select id from public.customers where created_by=${actor}::uuid)`.execute(trx);
    });
    await sql`delete from public.appointment_events where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
    await sql`delete from public.appointments where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
    await sql`delete from public.lead_stage_events where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
    await sql`delete from public.lead_interactions where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
    await sql`delete from public.lead_import_baselines where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
    await sql`delete from public.lead_legacy_import where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
    await sql`delete from public.leads where owner_id=${actor}::uuid`.execute(db);
    await sql`delete from public.customers where created_by=${actor}::uuid`.execute(db);
  };

  const seedOrder = async (status: Status = "order_recorded", options: { legacy?: boolean; priceCents?: number; depositCents?: number; productLine?: "curtain" | "mesh" } = {}) => {
    const orderId = randomUUID();
    const base = options.legacy ? legacyBase() : nonLegacyBase();
    await sql`
      insert into public.orders(
        id,customer_id,consultant_id,lead_id,seq_year,seq_num,display_id,property_type,development,site_address,unit_type,
        price_quoted_cents,deposit_cents,freight_mode,channel,extra_install_sgd_cents,discount_bps,is_draft,product_line,created_at
      ) values(
        ${orderId}::uuid,${customerId}::uuid,${actor}::uuid,${leadId}::uuid,2026,${Math.floor(Math.random() * 900000000) + 100000000},'',
        'HDB','Synthetic','1 Test Way','4-room',${options.priceCents ?? PRICE_CENTS},${options.depositCents ?? DEPOSIT_CENTS},
        'air','standard',0,0,false,${options.productLine ?? "curtain"}::public.product_line,${base}::timestamptz
      )
    `.execute(db);
    const targetIndex = STATUS_SEQUENCE.indexOf(status);
    for (const [index, step] of STATUS_SEQUENCE.slice(0, targetIndex + 1).entries()) {
      const at = new Date(base.getTime() + index * 1000);
      await sql`
        insert into public.order_status_events(order_id,status,note,created_by,created_at)
        values(${orderId}::uuid,${step}::public.fulfilment_status,'Synthetic payment integration test',${actor}::uuid,${at}::timestamptz)
      `.execute(db);
    }
    return orderId;
  };

  const markDepositNonLegacy = async (orderId: string) => {
    await sql`
      update public.order_status_events
      set created_at=${nonLegacyBase()}::timestamptz
      where order_id=${orderId}::uuid and status='deposit_received'
    `.execute(db);
  };

  const paymentRows = async (orderId: string) => (await sql<PaymentTestRow>`
    select id,order_id,kind,amount_cents,source,state,claim_token,reference,submission_key,zoho_payment_id,zoho_payment_number,note,voided_at,voided_by,void_reason
    from public.order_payments
    where order_id=${orderId}::uuid
    order by created_at,id
  `.execute(db)).rows;

  const insertPayment = async (orderId: string, options: {
    kind?: "deposit" | "balance" | "other";
    amountCents?: number;
    source?: "zoho" | "crm_recorded" | "legacy_checkbox" | "admin_settlement";
    state?: "pending" | "uncertain" | "linked" | "released";
    reference?: string | null;
    claimToken?: string | null;
    submissionKey?: string | null;
    zohoPaymentId?: string | null;
    zohoPaymentNumber?: string | null;
    note?: string | null;
    voided?: boolean;
  } = {}) => {
    const id = randomUUID();
    const kind = options.kind ?? "balance";
    const source = options.source ?? "crm_recorded";
    const state = options.state ?? "linked";
    const inFlight = state === "pending" || state === "uncertain";
    const reference = options.reference === undefined
      ? (inFlight ? `CRM-FIXTURE-${id.slice(0, 8)}-BAL-1` : null)
      : options.reference;
    const claimToken = options.claimToken === undefined ? (inFlight ? randomUUID() : null) : options.claimToken;
    const zohoPaymentId = options.zohoPaymentId === undefined
      ? (source === "zoho" && state === "linked" ? `zoho-fixture-${id}` : null)
      : options.zohoPaymentId;
    const note = options.note === undefined
      ? (source === "admin_settlement" ? "Synthetic settlement" : null)
      : options.note;
    await sql`
      insert into public.order_payments(
        id,order_id,kind,amount_cents,received_on,source,state,claim_token,reference,submission_key,zoho_payment_id,zoho_payment_number,note,recorded_by,voided_at,voided_by,void_reason
      ) values(
        ${id}::uuid,${orderId}::uuid,${kind},${options.amountCents ?? 100000},${RECEIVED_ON}::date,${source},${state},
        ${claimToken}::uuid,${reference},${options.submissionKey ?? null}::uuid,${zohoPaymentId},${options.zohoPaymentNumber ?? null},${note},${actor}::uuid,
        ${options.voided ? new Date() : null},${options.voided ? actor : null}::uuid,${options.voided ? "Synthetic void" : null}
      )
    `.execute(db);
    return id;
  };

  const insertLinkedLedger = async (orderId: string, totalCents = PRICE_CENTS, invoiceId = `inv-${orderId}`) => {
    const document = JSON.stringify({
      lines: [],
      totalCents,
      taxCents: 0,
      shippingCents: 0,
      adjustmentCents: 0,
      documentDiscountCents: 0,
      taxes: [],
    });
    await sql`
      insert into public.order_invoice_ledger(order_id,organization_id,customer_id,invoice_id,invoice_number,invoice_state,document,updated_by)
      values(${orderId}::uuid,'org-test',${zohoCustomerId()},${invoiceId},'INV-TEST','linked',${document}::jsonb,${actor}::uuid)
    `.execute(db);
    return invoiceId;
  };

  const markLedgerDepositInFlight = async (orderId: string, state: "pending" | "uncertain" = "pending") => {
    await insertLinkedLedger(orderId);
    await sql`
      update public.order_invoice_ledger
      set payment_state=${state},claim_token=${randomUUID()}::uuid,claim_kind='payment'
      where order_id=${orderId}::uuid
    `.execute(db);
  };

  const curtainEditInput = (priceCents: number, depositCents: number, siteAddress = "1 Test Way") => ({
    customer: { name: "Payments integration customer", mobile: "90000000" },
    order: {
      property_type: "HDB",
      development: "Synthetic",
      site_address: siteAddress,
      unit_type: "4-room",
      price_quoted_cents: priceCents,
      deposit_cents: depositCents,
      freight_mode: "air",
      channel: "standard",
      extra_install_cents: 0,
      discount_bps: 0,
      is_draft: false,
    },
    rooms: [{
      type: "Living Room",
      label: "Living",
      position: 0,
      windows: [{ variant: "track", position: 0, width_cm: 100, height_cm: 100, track_kind: "single" }],
    }],
  });

  const meshEditInput = (priceCents: number, depositCents: number) => ({
    customer: { name: "Payments integration customer", mobile: "90000000" },
    order: {
      property_type: "HDB",
      development: "Synthetic",
      site_address: "1 Test Way",
      unit_type: "4-room",
      price_quoted_cents: priceCents,
      deposit_cents: depositCents,
      freight_mode: "sea",
      channel: "standard",
      extra_install_cents: 0,
      discount_bps: 0,
      is_draft: false,
    },
    rooms: [{
      type: "Living Room",
      label: "Living",
      position: 0,
      panels: [{ position: 0, width_cm: 120, height_cm: 140, draw: "Single Left" }],
    }],
  });

  const applyPaymentToInvoice = (payment: ZohoCustomerPayment) => {
    const invoice = remoteInvoices.get(payment.invoices?.[0]?.invoice_id ?? "");
    if (!invoice) return;
    const amount = payment.amount ?? 0;
    invoice.payment_made = (invoice.payment_made ?? 0) + amount;
    invoice.balance = Math.max(0, (invoice.total ?? 0) - (invoice.payment_made ?? 0));
    invoice.status = invoice.balance === 0 ? "paid" : "partially_paid";
  };

  const putRemotePayment = (input: {
    invoiceId: string;
    amountCents: number;
    referenceNumber?: string | null;
    paymentId?: string;
    customerId?: string;
    date?: string;
    affectInvoiceBalance?: boolean;
  }) => {
    paymentSequence += 1;
    const payment: ZohoCustomerPayment = {
      payment_id: input.paymentId ?? `payment-${paymentSequence}`,
      payment_number: `PAY-${String(paymentSequence).padStart(4, "0")}`,
      customer_id: input.customerId ?? zohoCustomerId(),
      payment_mode: "PayNow",
      account_id: "bank",
      amount: input.amountCents / 100,
      date: input.date ?? RECEIVED_ON,
      reference_number: input.referenceNumber ?? undefined,
      invoices: [{ invoice_id: input.invoiceId, amount_applied: input.amountCents / 100 }],
    };
    remotePayments.set(payment.payment_id, payment);
    if (input.affectInvoiceBalance !== false) applyPaymentToInvoice(payment);
    return payment;
  };

  const createRemotePayment = async (input: CreatePaymentInput) => putRemotePayment({
    invoiceId: input.invoiceId,
    amountCents: input.amountCents,
    referenceNumber: input.referenceNumber,
    customerId: input.customerId,
    date: input.date,
  });

  const configureZohoMocks = () => {
    remoteInvoices = new Map();
    remotePayments = new Map();
    paymentSequence = 0;

    mocks.session.mockResolvedValue({ user: { id: actor }, profile: { role: "admin" } });
    mocks.role.mockImplementation(async (roles: string[]) => {
      const session = await mocks.session();
      if (!roles.includes(session.profile.role)) throw new Error("Forbidden");
      return session;
    });
    mocks.redirect.mockImplementation((path: string) => { throw new Error(`NEXT_REDIRECT:${path}`); });
    mocks.calendarConfigured.mockReturnValue(false);
    mocks.syncArrangement.mockResolvedValue({ ok: true });
    mocks.adminClient.mockReturnValue({ storage: { from: () => ({ remove: async () => ({ error: null }) }) } });
    mocks.assertZohoConnectionWritable.mockResolvedValue(undefined);
    mocks.paymentsReady.mockResolvedValue(undefined);
    mocks.paymentConfig.mockReturnValue({ accountId: "bank", paymentMode: "PayNow" });
    mocks.contact.mockResolvedValue({ contact_id: "unused-contact", contact_name: "Synthetic contact", status: "active", contact_type: "customer" });
    mocks.createContact.mockResolvedValue({ contact_id: "created-contact", contact_name: "Synthetic contact" });
    mocks.listContacts.mockResolvedValue([]);
    mocks.estimate.mockRejectedValue(new Error("Estimate endpoint must not be used"));
    mocks.syncEstimate.mockRejectedValue(new Error("Estimate endpoint must not be used"));
    mocks.invoicePdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    mocks.receiptPdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));

    mocks.listInvoices.mockImplementation(async (customer: string) =>
      [...remoteInvoices.values()].filter((invoice) => invoice.customer_id === customer).map(clone));
    mocks.invoice.mockImplementation(async (invoiceId: string) => {
      const invoice = remoteInvoices.get(invoiceId);
      if (!invoice) throw new Error("Invoice not found");
      return clone(invoice);
    });
    mocks.createInvoice.mockImplementation(async (input: { orderId: string; customerId: string; lines: NonNullable<ZohoInvoice["line_items"]>; invoiceNumber?: string }) => {
      const invoice: ZohoInvoice = {
        invoice_id: `inv-${input.orderId}`,
        invoice_number: input.invoiceNumber ?? "INV-TEST",
        reference_number: `CRM-ORDER-${input.orderId}`,
        customer_id: input.customerId,
        currency_code: "SGD",
        status: "sent",
        total: PRICE_CENTS / 100,
        payment_made: 0,
        balance: PRICE_CENTS / 100,
        credits_applied: 0,
        write_off_amount: 0,
        tax_amount_withheld: 0,
        ach_payment_initiated: false,
        line_items: clone(input.lines),
      };
      remoteInvoices.set(invoice.invoice_id, invoice);
      return clone(invoice);
    });
    mocks.updateInvoice.mockImplementation(async (invoiceId: string, lines: ZohoInvoice["line_items"]) => {
      const invoice = remoteInvoices.get(invoiceId);
      if (!invoice) throw new Error("Invoice not found");
      invoice.line_items = clone(lines);
    });
    mocks.listPayments.mockImplementation(async (customer: string) =>
      [...remotePayments.values()]
        .filter((payment) => payment.customer_id === customer)
        .map((payment) => {
          const summary = clone(payment);
          delete summary.invoices;
          return summary;
        }));
    mocks.getPayment.mockImplementation(async (paymentId: string) => {
      const payment = remotePayments.get(paymentId);
      if (!payment) throw new Error("Payment not found");
      return clone(payment);
    });
    mocks.createPayment.mockImplementation(createRemotePayment);
  };

  const seedInvoiceBackedOrder = async () => {
    const orderId = await seedOrder("order_recorded");
    let preview = await previewOrderInvoice(orderId);
    await saveOrderInvoiceItems({
      orderId,
      fingerprint: preview.fingerprint,
      totalCents: PRICE_CENTS,
      lines: [
        { name: "Curtains", description: "Living room\nSheer curtains", quantity: 1, rateCents: 473000, discountPercent: 0 },
        { name: "Installation", description: "23 units", quantity: 23, rateCents: 1000, discountPercent: 0 },
        { name: "Installation waiver", description: "Agreed waiver", quantity: 1, rateCents: -23000, discountPercent: 0 },
      ],
    });
    preview = await previewOrderInvoice(orderId);
    await createInvoiceFromOrder({ orderId, fingerprint: preview.fingerprint });
    return orderId;
  };

  const confirmDepositThroughZoho = async (orderId: string) => {
    const preview = await previewOrderInvoice(orderId);
    await confirmOrderInvoiceDeposit({ orderId, fingerprint: preview.mutationFingerprint, confirmReceipt: true });
    await markDepositNonLegacy(orderId);
  };

  const seedZohoDepositedOrder = async () => {
    const orderId = await seedInvoiceBackedOrder();
    await confirmDepositThroughZoho(orderId);
    const rows = await paymentRows(orderId);
    const deposit = rows.find((row) => row.kind === "deposit");
    if (!deposit) throw new Error("Deposit fixture was not written");
    return { orderId, deposit };
  };

  const invoiceIdFor = async (orderId: string) => {
    const row = (await sql<{ invoice_id: string | null }>`select invoice_id from public.order_invoice_ledger where order_id=${orderId}::uuid`.execute(db)).rows[0];
    if (!row?.invoice_id) throw new Error("Ledger invoice fixture missing");
    return row.invoice_id;
  };

  const displayIdFor = async (orderId: string) =>
    (await db.selectFrom("orders").select("display_id").where("id", "=", orderId).executeTakeFirstOrThrow()).display_id;

  beforeAll(async () => {
    const u = new URL(url!);
    if (u.hostname !== "127.0.0.1" || u.port !== "55439" || u.pathname !== "/drapeworks_priority_local") {
      throw new Error("Refusing non-disposable database");
    }
    process.env.DATABASE_URL = url;
    await db.transaction().execute(async (trx) => {
      await sql`insert into auth.users(id,email) values(${actor}::uuid,${`payments-${actor}@example.test`})`.execute(trx);
      await sql`delete from public.profiles where id=${actor}::uuid`.execute(trx);
      await sql`insert into public.profiles(id,email,role,full_name) values(${actor}::uuid,${`payments-${actor}@example.test`},'admin','Payments integration admin')`.execute(trx);
    });
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    configureZohoMocks();
    await sweepActorFixtures();
    customerId = randomUUID();
    leadId = randomUUID();
    await sql`insert into public.customers(id,name,mobile,created_by) values(${customerId}::uuid,'Payments integration customer','90000000',${actor}::uuid)`.execute(db);
    await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,${zohoCustomerId()},${actor}::uuid)`.execute(db);
    await sql`insert into public.leads(id,customer_id,lead_ref,contact_channel,owner_id,lead_status,funnel_stage,first_initiated_at) values(${leadId}::uuid,${customerId}::uuid,${`PAY-${leadId}`},'Other',${actor}::uuid,'Active','Qualify Lead',now())`.execute(db);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await sweepActorFixtures();
  });

  afterAll(async () => {
    try {
      await sweepActorFixtures();
      await sql`delete from public.profiles where id=${actor}::uuid`.execute(db);
      await sql`delete from auth.users where id=${actor}::uuid`.execute(db);
    } finally {
      await db.destroy();
    }
  });

  describe("deposit dual-write", () => {
    it("writes one Zoho deposit, re-verifies without a second row, and upgrades a CRM-reviewed deposit in place", async () => {
      const zohoOrder = await seedInvoiceBackedOrder();
      await confirmDepositThroughZoho(zohoOrder);
      let rows = await paymentRows(zohoOrder);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "deposit",
        source: "zoho",
        state: "linked",
        amount_cents: DEPOSIT_CENTS,
      });
      expect(rows[0].zoho_payment_id).toBeTruthy();
      expect(mocks.createPayment).toHaveBeenCalledTimes(1);

      let preview = await previewOrderInvoice(zohoOrder);
      await confirmOrderInvoiceDeposit({
        orderId: zohoOrder,
        fingerprint: preview.mutationFingerprint,
        paymentId: rows[0].zoho_payment_id!,
      });
      expect(await paymentRows(zohoOrder)).toHaveLength(1);
      expect(mocks.createPayment).toHaveBeenCalledTimes(1);

      const crmOrder = await seedInvoiceBackedOrder();
      preview = await previewOrderInvoice(crmOrder);
      await advanceOrderStatus({
        orderId: crmOrder,
        expectedStatus: "order_recorded",
        invoiceReviewedDeposit: true,
        invoiceFingerprint: preview.fingerprint,
      });
      await markDepositNonLegacy(crmOrder);
      rows = await paymentRows(crmOrder);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "deposit", source: "crm_recorded", state: "linked", zoho_payment_id: null });
      const crmRowId = rows[0].id;

      const invoiceId = await invoiceIdFor(crmOrder);
      const reference = `CRM-${await displayIdFor(crmOrder)}-DEPOSIT`;
      const remoteDeposit = putRemotePayment({ invoiceId, amountCents: DEPOSIT_CENTS, referenceNumber: reference });
      preview = await previewOrderInvoice(crmOrder);
      await confirmOrderInvoiceDeposit({
        orderId: crmOrder,
        fingerprint: preview.mutationFingerprint,
        paymentId: remoteDeposit.payment_id,
      });

      rows = await paymentRows(crmOrder);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: crmRowId,
        kind: "deposit",
        source: "zoho",
        state: "linked",
        zoho_payment_id: remoteDeposit.payment_id,
        amount_cents: DEPOSIT_CENTS,
      });
    });
  });

  describe("record balance", () => {
    const recordBalance = (orderId: string, amountCents = BALANCE_CENTS, submissionKey = randomUUID()) => recordBalancePayment({
      orderId,
      amountCents,
      receivedOn: RECEIVED_ON,
      note: "Synthetic balance",
      submissionKey,
    });

    it("links a successful Zoho balance as BAL-1", async () => {
      const { orderId, deposit } = await seedZohoDepositedOrder();
      const key = randomUUID();
      const result = await recordBalance(orderId, BALANCE_CENTS, key);
      expect(result).toMatchObject({ ok: true, orderId, source: "zoho" });

      const rows = await paymentRows(orderId);
      expect(rows).toHaveLength(2);
      const balance = rows.find((row) => row.kind === "balance");
      expect(balance).toMatchObject({
        source: "zoho",
        state: "linked",
        amount_cents: BALANCE_CENTS,
        claim_token: null,
        submission_key: key,
      });
      expect(balance?.reference).toMatch(/-BAL-1$/);
      expect(balance?.zoho_payment_id).toBeTruthy();
      expect(balance?.zoho_payment_id).not.toBe(deposit.zoho_payment_id);
    });

    it("enforces one payment row per non-null submission key", async () => {
      const orderId = await seedOrder("installation_completed");
      const key = randomUUID();
      await insertPayment(orderId, { submissionKey: key });
      await expect(insertPayment(orderId, { submissionKey: key })).rejects.toMatchObject({ code: "23505" });
    });

    const replayCases: Array<[string, number]> = [
      ["a partial receipt", 100000],
      ["a full receipt", BALANCE_CENTS],
    ];
    it.each(replayCases)("replays %s after a lost browser response without a second payment", async (_label, amountCents) => {
      const { orderId } = await seedZohoDepositedOrder();
      const key = randomUUID();

      const first = await recordBalance(orderId, amountCents, key);
      expect(first).toMatchObject({ ok: true, orderId, source: "zoho" });
      const second = await recordBalance(orderId, amountCents, key);

      expect(second).toMatchObject({ ok: true, orderId, paymentId: first.ok ? first.paymentId : undefined });
      const balances = (await paymentRows(orderId)).filter((row) => row.kind === "balance");
      expect(balances).toHaveLength(1);
      expect(balances[0]).toMatchObject({ state: "linked", submission_key: key });
      const balanceCreates = mocks.createPayment.mock.calls.filter(([input]) => String(input.referenceNumber).includes("-BAL-"));
      expect(balanceCreates).toHaveLength(1);
    });

    it("allows two intentional equal receipts with distinct submission keys", async () => {
      const { orderId } = await seedZohoDepositedOrder();
      const amountCents = 100000;

      const first = await recordBalance(orderId, amountCents, randomUUID());
      const second = await recordBalance(orderId, amountCents, randomUUID());

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      const balances = (await paymentRows(orderId))
        .filter((row) => row.kind === "balance")
        .sort((a, b) => (a.reference ?? "").localeCompare(b.reference ?? ""));
      expect(balances).toHaveLength(2);
      expect(balances.map((row) => row.reference)).toEqual([
        expect.stringMatching(/-BAL-1$/),
        expect.stringMatching(/-BAL-2$/),
      ]);
      expect(new Set(balances.map((row) => row.zoho_payment_id)).size).toBe(2);
    });

    it("never duplicates the receipt when the same submission retries concurrently", async () => {
      const { orderId } = await seedZohoDepositedOrder();
      const key = randomUUID();
      let finishCreate!: () => void;
      mocks.createPayment.mockImplementationOnce(async (input: CreatePaymentInput) => {
        await new Promise<void>((resolve) => { finishCreate = resolve; });
        return createRemotePayment(input);
      });
      const createCallsBeforeBalance = mocks.createPayment.mock.calls.length;
      const firstPromise = recordBalance(orderId, 100000, key);
      await vi.waitFor(() => expect(mocks.createPayment.mock.calls.length).toBe(createCallsBeforeBalance + 1));

      const secondPromise = recordBalance(orderId, 100000, key);
      await new Promise((resolve) => setTimeout(resolve, 25));
      finishCreate();
      const results = await Promise.all([firstPromise, secondPromise]);

      expect(results.some((result) => result.ok)).toBe(true);
      const balances = (await paymentRows(orderId)).filter((row) => row.kind === "balance");
      expect(balances).toHaveLength(1);
      const balanceCreates = mocks.createPayment.mock.calls.filter(([input]) => String(input.referenceNumber).includes("-BAL-"));
      expect(balanceCreates).toHaveLength(1);
    });

    it("reserves CRM-only entry for a genuinely absent invoice and blocks an unresolved invoice", async () => {
      const unresolvedOrder = await seedOrder("installation_completed");
      await insertPayment(unresolvedOrder, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertLinkedLedger(unresolvedOrder);
      await sql`
        update public.order_invoice_ledger
        set invoice_state='pending',claim_token=${randomUUID()}::uuid,claim_kind='update'
        where order_id=${unresolvedOrder}::uuid
      `.execute(db);

      const blocked = await recordBalance(unresolvedOrder, 100000, randomUUID());
      expect(blocked).toMatchObject({
        ok: false,
        error: "An earlier Zoho invoice operation must be reconciled before recording a balance.",
      });
      expect((await paymentRows(unresolvedOrder)).filter((row) => row.kind === "balance")).toEqual([]);

      const absentOrder = await seedOrder("installation_completed");
      await insertPayment(absentOrder, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const crmOnly = await recordBalance(absentOrder, 100000, randomUUID());
      expect(crmOnly).toMatchObject({ ok: true, source: "crm_recorded", reference: null });
      const crmRows = (await paymentRows(absentOrder)).filter((row) => row.kind === "balance");
      expect(crmRows).toHaveLength(1);
      expect(crmRows[0]).toMatchObject({ source: "crm_recorded", state: "linked" });
    });

    it("releases the claim when Zoho already has an unknown payment on the invoice", async () => {
      const { orderId } = await seedZohoDepositedOrder();
      const invoiceId = await invoiceIdFor(orderId);
      putRemotePayment({ invoiceId, amountCents: 10000, referenceNumber: "manual-transfer" });

      const result = await recordBalance(orderId, 10000);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("already has a payment");
        expect(result.state).toBe("released");
      }
      const rows = await paymentRows(orderId);
      const balance = rows.find((row) => row.kind === "balance");
      expect(balance).toMatchObject({ state: "released", claim_token: null, zoho_payment_id: null });
      expect(balance?.reference).toMatch(/-BAL-1$/);
      expect(mocks.createPayment).toHaveBeenCalledTimes(1); // deposit only — the unknown payment stops the balance create
    });

    it("marks a lost create uncertain and recheck links the same payment without a duplicate", async () => {
      const { orderId } = await seedZohoDepositedOrder();
      mocks.createPayment.mockImplementationOnce(async (input: CreatePaymentInput) => {
        await createRemotePayment(input);
        throw new Error("response lost after write");
      });

      const result = await recordBalance(orderId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("couldn't confirm");
        expect(result.state).toBe("uncertain");
      }
      const paymentId = result.paymentId;
      expect(paymentId).toBeTruthy();
      let balance = (await paymentRows(orderId)).find((row) => row.id === paymentId);
      expect(balance).toMatchObject({ state: "uncertain", zoho_payment_id: null });
      expect(mocks.createPayment).toHaveBeenCalledTimes(2); // deposit + balance attempt

      const rechecked = await recheckPayment({ paymentId: paymentId! });
      expect(rechecked).toMatchObject({ ok: true, orderId, paymentId });
      balance = (await paymentRows(orderId)).find((row) => row.id === paymentId);
      expect(balance).toMatchObject({ state: "linked", claim_token: null });
      expect(balance?.zoho_payment_id).toBeTruthy();
      expect(mocks.createPayment).toHaveBeenCalledTimes(2);
    });

    it("numbers BAL references across released and voided rows", async () => {
      const { orderId } = await seedZohoDepositedOrder();
      mocks.invoice.mockImplementationOnce(async () => { throw new Error("Zoho read failed"); });
      const released = await recordBalance(orderId);
      if (released.ok) throw new Error("The released fixture unexpectedly recorded");
      expect(released.state).toBe("released");

      mocks.createPayment.mockImplementationOnce(async () => { throw new Error("create response lost before a write"); });
      const uncertain = await recordBalance(orderId);
      if (uncertain.ok) throw new Error("The uncertain fixture unexpectedly recorded");
      expect(uncertain.state).toBe("uncertain");
      const voided = await voidPayment({ paymentId: uncertain.paymentId!, reason: "Synthetic void of an unwritten payment" });
      expect(voided.ok).toBe(true);

      const linked = await recordBalance(orderId);
      expect(linked.ok).toBe(true);
      const references = (await paymentRows(orderId))
        .filter((row) => row.kind === "balance")
        .map((row) => ({ reference: row.reference, state: row.state, voided: row.voided_at !== null }));
      expect(references).toEqual([
        expect.objectContaining({ reference: expect.stringMatching(/-BAL-1$/), state: "released", voided: false }),
        expect.objectContaining({ reference: expect.stringMatching(/-BAL-2$/), state: "uncertain", voided: true }),
        expect.objectContaining({ reference: expect.stringMatching(/-BAL-3$/), state: "linked", voided: false }),
      ]);
    });

    it("enforces one in-flight row at the database and returns the readable refusal", async () => {
      const { orderId } = await seedZohoDepositedOrder();
      await insertPayment(orderId, { state: "pending", reference: `CRM-FIXTURE-${randomUUID()}-BAL-90` });
      await expect(insertPayment(orderId, { state: "uncertain", reference: `CRM-FIXTURE-${randomUUID()}-BAL-91` }))
        .rejects.toMatchObject({ code: "23505", constraint: "order_payments_one_in_flight" });

      const result = await recordBalance(orderId);
      expect(result).toMatchObject({
        ok: false,
        error: "Another payment is being recorded for this order. Refresh.",
      });
    });
  });

  describe("order_money", () => {
    it("counts only live linked rows and exposes mismatch and in-flight state", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertLinkedLedger(orderId, PRICE_CENTS + 27000);
      await insertPayment(orderId, { kind: "deposit", amountCents: 100000, source: "crm_recorded" });
      const pendingId = await insertPayment(orderId, { amountCents: 50000, state: "pending" });
      await insertPayment(orderId, { amountCents: 20000, state: "released", claimToken: null, reference: `CRM-FIXTURE-${randomUUID()}-BAL-8` });
      await insertPayment(orderId, { kind: "other", amountCents: 30000, voided: true });

      let money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({
        quotedCents: PRICE_CENTS,
        invoicedCents: PRICE_CENTS + 27000,
        invoiceNumber: "INV-TEST",
        zohoInvoiceReady: true,
        paidCents: 100000,
        outstandingCents: PRICE_CENTS + 27000 - 100000,
        invoiceMismatch: true,
        inFlight: true,
        invoicePresent: true,
        invoiceUnresolved: false,
      });

      await sql`update public.order_payments set state='uncertain' where id=${pendingId}::uuid`.execute(db);
      money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({ paidCents: 100000, inFlight: true });

      await sql`update public.order_payments set state='released',claim_token=null where id=${pendingId}::uuid`.execute(db);
      money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({ paidCents: 100000, inFlight: false });

      const deposit = (await paymentRows(orderId)).find((row) => row.kind === "deposit")!;
      await sql`update public.order_payments set voided_at=now(),voided_by=${actor}::uuid,void_reason='Synthetic void' where id=${deposit.id}::uuid`.execute(db);
      money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({ paidCents: 0, outstandingCents: PRICE_CENTS + 27000, inFlight: false });
    });

    it("distinguishes an unresolved invoice operation from a genuinely absent invoice", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertLinkedLedger(orderId);
      await sql`
        update public.order_invoice_ledger
        set invoice_state='uncertain',claim_token=${randomUUID()}::uuid,claim_kind='update'
        where order_id=${orderId}::uuid
      `.execute(db);

      let money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({
        invoiceNumber: "INV-TEST",
        invoicePresent: true,
        invoiceUnresolved: true,
        zohoInvoiceReady: false,
        invoicedCents: null,
      });

      await sql`
        update public.order_invoice_ledger
        set invoice_id=null,invoice_number=null,invoice_state='pending',claim_kind='create'
        where order_id=${orderId}::uuid
      `.execute(db);
      money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({ invoiceNumber: null, invoicePresent: false, invoiceUnresolved: true });

      await sql`
        update public.order_invoice_ledger
        set invoice_state='idle',claim_token=null,claim_kind=null
        where order_id=${orderId}::uuid
      `.execute(db);
      money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({ invoiceNumber: null, invoicePresent: false, invoiceUnresolved: false });
    });
  });

  describe("order amount write guard", () => {
    it.each(["pending", "uncertain"] as const)("blocks a direct amount change while a %s ledger deposit claim is in flight, but not a same-amount non-price edit", async (ledgerState) => {
      const orderId = await seedOrder("deposit_received");
      await markLedgerDepositInFlight(orderId, ledgerState);

      await expect(sql`
        update public.orders
        set price_quoted_cents=${PRICE_CENTS + 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: expect.stringContaining("Open the invoice workspace and reconcile it"),
      });
      expect((await db.selectFrom("orders").select("price_quoted_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).price_quoted_cents)
        .toBe(PRICE_CENTS);

      await sql`
        update public.orders
        set price_quoted_cents=${PRICE_CENTS},deposit_cents=${DEPOSIT_CENTS},development='Synthetic renamed'
        where id=${orderId}::uuid
      `.execute(db);
      expect((await db.selectFrom("orders").select("development").where("id", "=", orderId).executeTakeFirstOrThrow()).development)
        .toBe("Synthetic renamed");
    });

    it("blocks pre-cutover order amount edits while a ledger deposit claim is in flight", async () => {
      const orderId = await seedOrder("deposit_received", { legacy: true });
      await markLedgerDepositInFlight(orderId);

      await expect(sql`
        update public.orders
        set price_quoted_cents=${PRICE_CENTS + 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: expect.stringContaining("Open the invoice workspace and reconcile it"),
      });
      expect((await db.selectFrom("orders").select("price_quoted_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).price_quoted_cents)
        .toBe(PRICE_CENTS);
    });

    it("blocks pre-cutover order amount edits while an order payment is in flight", async () => {
      const orderId = await seedOrder("deposit_received", { legacy: true });
      await insertPayment(orderId, { amountCents: 1000, state: "pending" });

      await expect(sql`
        update public.orders
        set deposit_cents=${DEPOSIT_CENTS + 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: ORDER_PAYMENT_AMOUNT_WRITE_ERROR,
      });
      expect((await db.selectFrom("orders").select("deposit_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).deposit_cents)
        .toBe(DEPOSIT_CENTS);
    });

    it("blocks a direct amount change when a payment claim token remains even after the payment state is linked", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertLinkedLedger(orderId);
      await sql`
        update public.order_invoice_ledger
        set payment_state='linked',claim_token=${randomUUID()}::uuid,claim_kind='payment'
        where order_id=${orderId}::uuid
      `.execute(db);

      await expect(sql`
        update public.orders
        set deposit_cents=${DEPOSIT_CENTS + 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: expect.stringContaining("Open the invoice workspace and reconcile it"),
      });
    });

    it.each(["pending", "uncertain"] as const)("blocks a direct amount change while a %s order payment is in flight", async (paymentState) => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { amountCents: 1000, state: paymentState });

      await expect(sql`
        update public.orders
        set deposit_cents=${DEPOSIT_CENTS + 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: ORDER_PAYMENT_AMOUNT_WRITE_ERROR,
      });
      expect((await db.selectFrom("orders").select("deposit_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).deposit_cents)
        .toBe(DEPOSIT_CENTS);
    });

    it("blocks a direct price reduction below what linked payments cover, but allows a shallower reduction", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: 100000 });

      await expect(sql`
        update public.orders
        set price_quoted_cents=${DEPOSIT_CENTS + 50000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR,
      });
      expect((await db.selectFrom("orders").select("price_quoted_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).price_quoted_cents)
        .toBe(PRICE_CENTS);

      await sql`
        update public.orders
        set price_quoted_cents=${DEPOSIT_CENTS + 100000 + 5000}
        where id=${orderId}::uuid
      `.execute(db);
      expect((await db.selectFrom("orders").select("price_quoted_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).price_quoted_cents)
        .toBe(DEPOSIT_CENTS + 100000 + 5000);
    });

    it("blocks a direct deposit edit against a Zoho-linked deposit while a price-only change stays open", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, {
        kind: "deposit",
        amountCents: DEPOSIT_CENTS,
        source: "zoho",
        zohoPaymentId: "zoho-deposit-9",
        zohoPaymentNumber: "PAY-0009",
      });

      await expect(sql`
        update public.orders
        set deposit_cents=${DEPOSIT_CENTS - 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR,
      });
      expect((await db.selectFrom("orders").select("deposit_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).deposit_cents)
        .toBe(DEPOSIT_CENTS);

      await sql`
        update public.orders
        set price_quoted_cents=${PRICE_CENTS + 10000}
        where id=${orderId}::uuid
      `.execute(db);
      expect((await db.selectFrom("orders").select("price_quoted_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).price_quoted_cents)
        .toBe(PRICE_CENTS + 10000);
    });

    it("blocks zeroing a live CRM deposit directly", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      await expect(sql`
        update public.orders
        set deposit_cents=0
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR,
      });
      expect((await db.selectFrom("orders").select("deposit_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).deposit_cents)
        .toBe(DEPOSIT_CENTS);
    });

    it("blocks changing a live CRM deposit directly because its receipt would be stranded", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      await expect(sql`
        update public.orders
        set deposit_cents=${DEPOSIT_CENTS - 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR,
      });
      expect((await db.selectFrom("orders").select("deposit_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).deposit_cents)
        .toBe(DEPOSIT_CENTS);
    });

    it("keeps pre-deposit quote amount changes and unchanged rewrites open", async () => {
      const orderId = await seedOrder("order_recorded");

      await sql`
        update public.orders
        set price_quoted_cents=${PRICE_CENTS - 20000},deposit_cents=${DEPOSIT_CENTS - 10000}
        where id=${orderId}::uuid
      `.execute(db);
      const changed = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(changed).toMatchObject({ price_quoted_cents: PRICE_CENTS - 20000, deposit_cents: DEPOSIT_CENTS - 10000 });

      await sql`
        update public.orders
        set price_quoted_cents=${PRICE_CENTS - 20000},deposit_cents=${DEPOSIT_CENTS - 10000},development='Synthetic renamed again'
        where id=${orderId}::uuid
      `.execute(db);
      expect((await db.selectFrom("orders").select("development").where("id", "=", orderId).executeTakeFirstOrThrow()).development)
        .toBe("Synthetic renamed again");
    });

    it("applies the four edit checks to pre-cutover orders with linked payments", async () => {
      const orderId = await seedOrder("deposit_received", { legacy: true });
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: 100000 });

      await expect(sql`
        update public.orders
        set price_quoted_cents=${DEPOSIT_CENTS + 50000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR,
      });
      await expect(sql`
        update public.orders
        set deposit_cents=${DEPOSIT_CENTS - 1000}
        where id=${orderId}::uuid
      `.execute(db)).rejects.toMatchObject({
        code: "P18AW",
        message: CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR,
      });
      const unchanged = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(unchanged).toMatchObject({ price_quoted_cents: PRICE_CENTS, deposit_cents: DEPOSIT_CENTS });
    });

    it("refuses a curtain form deposit edit against a live CRM deposit before any consultation rows change", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      await expect(updateOrder(orderId, curtainEditInput(PRICE_CENTS, DEPOSIT_CENTS - 1000), true))
        .rejects.toThrow(CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR);
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: PRICE_CENTS, deposit_cents: DEPOSIT_CENTS });
      expect(await db.selectFrom("rooms").select("id").where("order_id", "=", orderId).execute()).toEqual([]);
    });

    it("refuses a curtain form price reduction below what has been paid", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: 100000 });

      await expect(updateOrder(orderId, curtainEditInput(DEPOSIT_CENTS + 50000, DEPOSIT_CENTS), true))
        .rejects.toThrow(PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR);
      expect((await db.selectFrom("orders").select("price_quoted_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).price_quoted_cents)
        .toBe(PRICE_CENTS);
    });

    it("allows a curtain form amount change on a pre-deposit quote", async () => {
      const orderId = await seedOrder("order_recorded");

      const result = await updateOrder(orderId, curtainEditInput(PRICE_CENTS - 20000, DEPOSIT_CENTS - 10000), true);

      expect("roomIds" in result).toBe(true);
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: PRICE_CENTS - 20000, deposit_cents: DEPOSIT_CENTS - 10000 });
    });

    it("refuses a mesh form deposit edit against a live CRM deposit before any rows change", async () => {
      const orderId = await seedOrder("deposit_received", { productLine: "mesh" });
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      await expect(updateMeshOrder(orderId, meshEditInput(PRICE_CENTS, DEPOSIT_CENTS - 1000), true))
        .rejects.toThrow(CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR);
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: PRICE_CENTS, deposit_cents: DEPOSIT_CENTS });
      expect(await db.selectFrom("rooms").select("id").where("order_id", "=", orderId).execute()).toEqual([]);
    });

    it("refuses a mesh form price reduction below what has been paid and zeroing its live deposit", async () => {
      const orderId = await seedOrder("deposit_received", { productLine: "mesh" });
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: 100000 });

      await expect(updateMeshOrder(orderId, meshEditInput(DEPOSIT_CENTS + 50000, DEPOSIT_CENTS), true))
        .rejects.toThrow(PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR);
      await expect(updateMeshOrder(orderId, meshEditInput(PRICE_CENTS, 0), true))
        .rejects.toThrow(CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR);
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: PRICE_CENTS, deposit_cents: DEPOSIT_CENTS });
    });

    it("allows a mesh non-money edit while a CRM deposit is live", async () => {
      const orderId = await seedOrder("deposit_received", { productLine: "mesh" });
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const input = meshEditInput(PRICE_CENTS, DEPOSIT_CENTS);
      input.order.development = "Synthetic mesh renamed";

      const result = await updateMeshOrder(orderId, input, true);

      expect("roomIds" in result).toBe(true);
      expect((await db.selectFrom("orders").select("development").where("id", "=", orderId).executeTakeFirstOrThrow()).development)
        .toBe("Synthetic mesh renamed");
    });

    it("refuses a stale curtain order form amount write before any consultation rows change", async () => {
      const orderId = await seedOrder("order_recorded");
      await sql`update public.orders set price_quoted_cents=${PRICE_CENTS + 7000} where id=${orderId}::uuid`.execute(db);
      await markLedgerDepositInFlight(orderId);

      await expect(updateOrder(orderId, curtainEditInput(PRICE_CENTS, DEPOSIT_CENTS), true))
        .rejects.toThrow(LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR);
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: PRICE_CENTS + 7000, deposit_cents: DEPOSIT_CENTS });
      expect(await db.selectFrom("rooms").select("id").where("order_id", "=", orderId).execute()).toEqual([]);
    });

    it("allows a same-price curtain non-price edit while a ledger deposit claim is in flight", async () => {
      const orderId = await seedOrder("order_recorded");
      await markLedgerDepositInFlight(orderId);

      const result = await updateOrder(orderId, curtainEditInput(PRICE_CENTS, DEPOSIT_CENTS, "2 Synthetic Way"), true);

      expect("roomIds" in result).toBe(true);
      expect((await db.selectFrom("orders").select("site_address").where("id", "=", orderId).executeTakeFirstOrThrow()).site_address)
        .toBe("2 Synthetic Way");
    });

    it("refuses a mesh order form amount write while an order payment is in flight", async () => {
      const orderId = await seedOrder("deposit_received", { productLine: "mesh" });
      await insertPayment(orderId, { amountCents: 1000, state: "pending" });

      await expect(updateMeshOrder(orderId, meshEditInput(PRICE_CENTS + 1000, DEPOSIT_CENTS), true))
        .rejects.toThrow(ORDER_PAYMENT_AMOUNT_WRITE_ERROR);
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: PRICE_CENTS, deposit_cents: DEPOSIT_CENTS });
      expect(await db.selectFrom("rooms").select("id").where("order_id", "=", orderId).execute()).toEqual([]);
    });
  });

  describe("completion", () => {
    it("refuses non-legacy completion while outstanding or in flight and allows it at zero", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
        .rejects.toThrow("outstanding");

      const pendingId = await insertPayment(orderId, { amountCents: 1000, state: "pending" });
      await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
        .rejects.toThrow("still being confirmed");
      await sql`update public.order_payments set state='released',claim_token=null where id=${pendingId}::uuid`.execute(db);

      await insertPayment(orderId, { amountCents: BALANCE_CENTS });
      await advanceOrderStatus({ orderId, expectedStatus: "installation_completed" });
      const status = await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(status.current_status).toBe("completed");
    });

    it("keeps intentional completion available when live payments exceed the order total", async () => {
      const orderId = await seedOrder("installation_completed", { priceCents: 100000, depositCents: 40000 });
      await insertPayment(orderId, { kind: "deposit", amountCents: 40000 });
      await insertPayment(orderId, { amountCents: 70000 });

      expect((await loadOrderMoney(db, orderId))?.outstandingCents).toBeLessThan(0);
      await advanceOrderStatus({ orderId, expectedStatus: "installation_completed" });
      const status = await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(status.current_status).toBe("completed");
    });

    it("refuses completion while the invoice total differs even after payments cover it, until reconciliation", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertLinkedLedger(orderId, PRICE_CENTS + 27000);
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: PRICE_CENTS + 27000 - DEPOSIT_CENTS });

      const money = await loadOrderMoney(db, orderId);
      expect(money).toMatchObject({ invoiceMismatch: true, outstandingCents: 0 });

      await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
        .rejects.toThrow("Reconcile them before completing this order");
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("installation_completed");

      await sql`
        update public.order_invoice_ledger
        set document=jsonb_set(document,'{totalCents}',to_jsonb(${PRICE_CENTS}::integer))
        where order_id=${orderId}::uuid
      `.execute(db);
      expect((await loadOrderMoney(db, orderId))).toMatchObject({ invoiceMismatch: false, outstandingCents: -27000 });

      await advanceOrderStatus({ orderId, expectedStatus: "installation_completed" });
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("completed");
    });

    it("database guard refuses completion over a mismatched invoice even when the application gate is bypassed", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertLinkedLedger(orderId, PRICE_CENTS + 27000);
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: PRICE_CENTS + 27000 - DEPOSIT_CENTS });

      await expect(sql`
        insert into public.order_status_events(order_id,status,note,created_by)
        values(${orderId}::uuid,'completed'::public.fulfilment_status,'Synthetic bypass attempt',${actor}::uuid)
      `.execute(db)).rejects.toMatchObject({
        code: "P18CP",
        message: expect.stringContaining("invoice_total_mismatch"),
      });
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("installation_completed");
    });

    it("database guard still allows same-status notes on a completed order with a mismatched invoice", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: BALANCE_CENTS });
      await advanceOrderStatus({ orderId, expectedStatus: "installation_completed" });
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("completed");

      await insertLinkedLedger(orderId, PRICE_CENTS + 27000);
      await sql`
        insert into public.order_status_events(order_id,status,note,created_by)
        values(${orderId}::uuid,'completed'::public.fulfilment_status,'Synthetic post-completion note',${actor}::uuid)
      `.execute(db);
      const notes = await sql<{ note: string | null }>`
        select note from public.order_status_events
        where order_id=${orderId}::uuid and note='Synthetic post-completion note'
      `.execute(db);
      expect(notes.rows).toHaveLength(1);
    });

    it("lets a legacy order complete with the tick box even when its invoice total differs", async () => {
      const orderId = await seedOrder("installation_completed", { legacy: true });
      await insertLinkedLedger(orderId, PRICE_CENTS + 27000);

      await advanceOrderStatus({
        orderId,
        expectedStatus: "installation_completed",
        balanceReceivedConfirmed: true,
      });
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("completed");
    });

    it("lets a legacy order complete with the tick box and no payment rows", async () => {
      const orderId = await seedOrder("installation_completed", { legacy: true });
      await advanceOrderStatus({
        orderId,
        expectedStatus: "installation_completed",
        balanceReceivedConfirmed: true,
        note: "Synthetic legacy completion",
      });
      const status = await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(status.current_status).toBe("completed");
      expect(await paymentRows(orderId)).toEqual([]);
      const completed = (await sql<{ note: string | null }>`
        select note from public.order_status_events
        where order_id=${orderId}::uuid and status='completed'
        order by created_at desc,id desc limit 1
      `.execute(db)).rows[0];
      expect(completed.note).toContain("Confirmed remaining balance received in full.");
    });
  });

  describe("void, undo void, adopt and settlement", () => {
    it("voids and restores a linked payment with order_money following each state", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const balanceId = await insertPayment(orderId, { amountCents: 100000 });

      const voided = await voidPayment({ paymentId: balanceId, reason: "Synthetic correction" });
      expect(voided.ok).toBe(true);
      let row = (await paymentRows(orderId)).find((payment) => payment.id === balanceId);
      expect(row).toMatchObject({ voided_by: actor, void_reason: "Synthetic correction" });
      expect((await loadOrderMoney(db, orderId))?.paidCents).toBe(DEPOSIT_CENTS);

      const restored = await restoreVoidedPayment({ paymentId: balanceId, reason: "Synthetic undo" });
      expect(restored.ok).toBe(true);
      row = (await paymentRows(orderId)).find((payment) => payment.id === balanceId);
      expect(row).toMatchObject({ voided_at: null, voided_by: null, void_reason: null });
      expect((await loadOrderMoney(db, orderId))?.paidCents).toBe(DEPOSIT_CENTS + 100000);
    });

    it("lists an unknown Zoho payment and adopts it as a balance without a Zoho write", async () => {
      const orderId = await seedOrder("deposit_received");
      const invoiceId = await insertLinkedLedger(orderId);
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const remote = putRemotePayment({ invoiceId, amountCents: 100000, referenceNumber: "manual-balance", affectInvoiceBalance: false });

      const unknown = await listUnknownZohoPayments({ orderId });
      expect(unknown.ok).toBe(true);
      if (unknown.ok) expect(unknown.payments).toEqual([expect.objectContaining({ id: remote.payment_id, amountCents: 100000 })]);

      const adopted = await adoptZohoPayment({ orderId, paymentId: remote.payment_id, kind: "balance" });
      expect(adopted).toMatchObject({ ok: true, orderId, zohoPaymentId: remote.payment_id, amountCents: 100000 });
      const rows = await paymentRows(orderId);
      const adoptedRow = rows.find((row) => row.zoho_payment_id === remote.payment_id);
      expect(adoptedRow).toMatchObject({ kind: "balance", source: "zoho", state: "linked", reference: null });
      expect(mocks.createPayment).not.toHaveBeenCalled();
    });

    it("records a settlement for the outstanding balance in the CRM only", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      const result = await recordSettlement({ orderId, reason: "Synthetic goodwill settlement" });
      expect(result).toMatchObject({ ok: true, orderId, amountCents: BALANCE_CENTS });
      const rows = await paymentRows(orderId);
      const settlement = rows.find((row) => row.source === "admin_settlement");
      expect(settlement).toMatchObject({ kind: "balance", amount_cents: BALANCE_CENTS, state: "linked" });
      expect((await loadOrderMoney(db, orderId))?.outstandingCents).toBe(0);
    });

    it("refuses a settlement while the invoice operation is unresolved because it creates a balance row", async () => {
      const orderId = await seedOrder("installation_completed");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const invoiceId = await insertLinkedLedger(orderId);
      await sql`
        update public.order_invoice_ledger
        set invoice_id=null,invoice_number=null,invoice_state='uncertain',claim_token=${randomUUID()}::uuid,claim_kind='update'
        where order_id=${orderId}::uuid
      `.execute(db);
      expect((await loadOrderMoney(db, orderId))).toMatchObject({ invoicePresent: false, invoiceUnresolved: true });

      const result = await recordSettlement({ orderId, reason: "Synthetic goodwill settlement" });

      expect(result).toMatchObject({
        ok: false,
        error: "An earlier Zoho invoice operation must be reconciled before recording a balance.",
      });
      expect((await paymentRows(orderId)).filter((row) => row.source === "admin_settlement")).toEqual([]);
      expect((await loadOrderMoney(db, orderId))?.outstandingCents).toBe(BALANCE_CENTS);

      await sql`
        update public.order_invoice_ledger
        set invoice_id=${invoiceId},invoice_state='linked',claim_token=null,claim_kind=null
        where order_id=${orderId}::uuid
      `.execute(db);
      expect((await loadOrderMoney(db, orderId))?.invoiceUnresolved).toBe(false);
      const reconciled = await recordSettlement({ orderId, reason: "Synthetic goodwill settlement" });
      expect(reconciled).toMatchObject({ ok: true, amountCents: BALANCE_CENTS });
    });

    it("refuses a stale-tab undo void after the order was reverted to a quote and keeps the payment void", async () => {
      const orderId = await seedOrder("deposit_received");
      const depositId = await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      const voided = await voidPayment({ paymentId: depositId, reason: "Synthetic duplicate deposit" });
      expect(voided.ok).toBe(true);
      const reverted = await revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Synthetic revert after void" });
      expect(reverted).toEqual({ ok: true });
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("quotation_sent");

      const restored = await restoreVoidedPayment({ paymentId: depositId, reason: "Synthetic stale-tab undo" });
      expect(restored).toMatchObject({ ok: false, error: "This order is not ready for a balance payment." });
      const row = (await paymentRows(orderId)).find((payment) => payment.id === depositId);
      expect(row?.voided_at).not.toBeNull();
    });

    it("proves the one-deposit index and surfaces the readable undo-void refusal", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const voidedDeposit = await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS, voided: true });

      const restored = await restoreVoidedPayment({ paymentId: voidedDeposit, reason: "Synthetic undo" });
      expect(restored).toMatchObject({ ok: false, error: "This order already has a deposit on record." });
      await expect(sql`
        update public.order_payments
        set voided_at=null,voided_by=null,void_reason=null
        where id=${voidedDeposit}::uuid
      `.execute(db)).rejects.toMatchObject({ code: "23505", constraint: "order_payments_one_deposit" });
    });
  });

  describe("amend_order_payment refusals through amendOrderPayment", () => {
    it("refuses a price below what has been paid", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const result = await amendOrderPayment({ orderId, quotedCents: 200000, depositCents: 100000 });
      expect(result).toEqual({ ok: false, error: "The price can't go below what has been paid (S$2365.00)." });
    });

    it("refuses to change a Zoho deposit", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, {
        kind: "deposit",
        amountCents: DEPOSIT_CENTS,
        source: "zoho",
        zohoPaymentId: "zoho-deposit-1",
        zohoPaymentNumber: "PAY-0001",
      });
      const result = await amendOrderPayment({ orderId, quotedCents: PRICE_CENTS, depositCents: 200000 });
      expect(result).toEqual({ ok: false, error: "This deposit is Zoho payment PAY-0001. Correct it in Zoho Books." });
    });

    it("refuses to change a CRM deposit to zero", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const result = await amendOrderPayment({ orderId, quotedCents: PRICE_CENTS, depositCents: 0 });
      expect(result).toEqual({ ok: false, error: "Void the deposit instead of setting it to S$0." });
    });

    it("refuses while any payment is in flight", async () => {
      const orderId = await seedOrder("deposit_received");
      await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      await insertPayment(orderId, { amountCents: 1000, state: "pending" });
      const result = await amendOrderPayment({ orderId, quotedCents: PRICE_CENTS + 1000, depositCents: DEPOSIT_CENTS });
      expect(result).toEqual({ ok: false, error: "A payment is being recorded for this order. Finish it before changing the price." });
    });

    it("refuses while the invoice ledger deposit claim is in flight", async () => {
      const orderId = await seedOrder("order_recorded");
      await markLedgerDepositInFlight(orderId);

      const result = await amendOrderPayment({ orderId, quotedCents: PRICE_CENTS + 1000, depositCents: DEPOSIT_CENTS });

      expect(result).toEqual({ ok: false, error: LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR });
    });

    it("refuses a deposit increase whose projected payments would exceed the unchanged price", async () => {
      const orderId = await seedOrder("deposit_received", { priceCents: 100000, depositCents: 30000 });
      await insertPayment(orderId, { kind: "deposit", amountCents: 30000 });
      await insertPayment(orderId, { amountCents: 70000 });

      const result = await amendOrderPayment({ orderId, quotedCents: 100000, depositCents: 40000 });

      expect(result).toEqual({
        ok: false,
        error: "This change would leave S$1100.00 recorded in payments against a S$1000.00 order. Lower the deposit or void a payment first.",
      });
      const rows = await paymentRows(orderId);
      expect(rows.find((row) => row.kind === "deposit")).toMatchObject({ amount_cents: 30000 });
      expect((await db.selectFrom("orders").select("deposit_cents").where("id", "=", orderId).executeTakeFirstOrThrow()).deposit_cents)
        .toBe(30000);
    });

    it("permits correcting an existing overpayment by projecting the live CRM deposit delta", async () => {
      const orderId = await seedOrder("deposit_received", { priceCents: 100000, depositCents: 40000 });
      await insertPayment(orderId, { kind: "deposit", amountCents: 40000 });
      await insertPayment(orderId, { amountCents: 70000 });

      const result = await amendOrderPayment({ orderId, quotedCents: 100000, depositCents: 30000 });

      expect(result).toEqual({ ok: true });
      const rows = await paymentRows(orderId);
      expect(rows.find((row) => row.kind === "deposit")).toMatchObject({ amount_cents: 30000 });
      const order = await db.selectFrom("orders").select(["price_quoted_cents", "deposit_cents"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(order).toMatchObject({ price_quoted_cents: 100000, deposit_cents: 30000 });
      expect(await loadOrderMoney(db, orderId)).toMatchObject({ paidCents: 100000, outstandingCents: 0 });
    });

    it("still refuses a correction that leaves projected payments above the price", async () => {
      const orderId = await seedOrder("deposit_received", { priceCents: 100000, depositCents: 40000 });
      await insertPayment(orderId, { kind: "deposit", amountCents: 40000 });
      await insertPayment(orderId, { amountCents: 70000 });

      const result = await amendOrderPayment({ orderId, quotedCents: 100000, depositCents: 35000 });

      expect(result).toEqual({
        ok: false,
        error: "This change would leave S$1050.00 recorded in payments against a S$1000.00 order. Lower the deposit or void a payment first.",
      });
      expect((await paymentRows(orderId)).find((row) => row.kind === "deposit")).toMatchObject({ amount_cents: 40000 });
    });
  });

  describe("revert below deposit_received", () => {
    it("refuses with a live non-legacy payment and allows it after the payment is voided", async () => {
      const orderId = await seedOrder("deposit_received");
      const depositId = await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });

      const refused = await revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Synthetic revert" });
      expect(refused).toEqual({ ok: false, error: "Void the recorded payments before reverting below Deposit Received." });

      const voided = await voidPayment({ paymentId: depositId, reason: "Synthetic revert setup" });
      expect(voided.ok).toBe(true);
      const allowed = await revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Synthetic revert" });
      expect(allowed).toEqual({ ok: true });
      const status = await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow();
      expect(status.current_status).toBe("quotation_sent");
    });

    it("refuses to strand a live quote when the job belongs to an earlier enquiry cycle", async () => {
      const orderId = await seedOrder("deposit_received");
      const depositId = await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const voided = await voidPayment({ paymentId: depositId, reason: "Synthetic revert setup" });
      expect(voided.ok).toBe(true);

      await sql`update public.leads set cycle=cycle+1 where id=${leadId}::uuid`.execute(db);

      const refused = await revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Synthetic historical revert" });
      expect(refused).toMatchObject({ ok: false });
      if (!refused.ok) {
        expect(refused.error).toContain("earlier enquiry");
        expect(refused.error).toContain("active enquiry");
      }
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("deposit_received");

      const stranded = await sql<{ count: string }>`
        select count(*)::text as count
          from public.orders o
          join public.leads l on l.id = o.lead_id
         where o.stage = 'quote' and not o.is_draft
           and o.lead_cycle is distinct from l.cycle
           and l.id = ${leadId}::uuid
      `.execute(db);
      expect(stranded.rows[0]?.count).toBe("0");
    });

    it("allows the revert once the job is carried back into the active enquiry cycle", async () => {
      const orderId = await seedOrder("deposit_received");
      const depositId = await insertPayment(orderId, { kind: "deposit", amountCents: DEPOSIT_CENTS });
      const voided = await voidPayment({ paymentId: depositId, reason: "Synthetic revert setup" });
      expect(voided.ok).toBe(true);

      await sql`update public.leads set cycle=cycle+1 where id=${leadId}::uuid`.execute(db);
      await sql`update public.orders set lead_cycle=(select cycle from public.leads where id=${leadId}::uuid) where id=${orderId}::uuid`.execute(db);

      const allowed = await revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Synthetic carried revert" });
      expect(allowed).toEqual({ ok: true });
      expect((await db.selectFrom("orders").select("current_status").where("id", "=", orderId).executeTakeFirstOrThrow()).current_status)
        .toBe("quotation_sent");
    });
  });
});
