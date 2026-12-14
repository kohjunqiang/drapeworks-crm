import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";

const mocks = vi.hoisted(() => ({
  session: vi.fn(), role: vi.fn(), redirect: vi.fn(),
  contact: vi.fn(), createContact: vi.fn(), invoicePdf: vi.fn(), receiptPdf: vi.fn(), syncEstimate: vi.fn(),
  listInvoices: vi.fn(), createInvoice: vi.fn(), getInvoice: vi.fn(),
  listPayments: vi.fn(), getPayment: vi.fn(), createPayment: vi.fn(), depositConfig: vi.fn(),
  calendarConfigured: vi.fn(), deleteEvent: vi.fn(), syncArrangement: vi.fn(), adminClient: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({ requireSession: mocks.session, requireRole: mocks.role }));
vi.mock("@/lib/supabase/admin", () => ({ adminClient: mocks.adminClient }));
vi.mock("@/lib/calendar/google", async (original) => ({ ...(await original<typeof import("@/lib/calendar/google")>()), isCalendarConfigured: mocks.calendarConfigured, deleteEvent: mocks.deleteEvent }));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({ syncFulfilmentArrangement: mocks.syncArrangement }));
vi.mock("@/lib/zoho/books", async (original) => ({
  ...(await original<typeof import("@/lib/zoho/books")>()),
  getZohoInvoiceBinding: async () => ({ organizationId: "org-test" }),
  getZohoInvoicePdf: mocks.invoicePdf,
  getZohoCustomerPaymentPdf: mocks.receiptPdf,
  getZohoContact: mocks.contact,
  createZohoContact: mocks.createContact,
  syncZohoEstimate: mocks.syncEstimate,
  listZohoCustomerInvoices: mocks.listInvoices,
  createZohoOrderInvoice: mocks.createInvoice,
  getZohoInvoice: mocks.getInvoice,
  listZohoCustomerPayments: mocks.listPayments,
  getZohoCustomerPayment: mocks.getPayment,
  createZohoCustomerPayment: mocks.createPayment,
  getZohoDepositPaymentConfig: mocks.depositConfig,
  updateZohoPrimaryContactSalutation: vi.fn(async () => {}),
}));

import { db } from "@/lib/db/kysely";
import { encryptZohoToken } from "@/lib/zoho/crypto";
import { deleteOrder } from "./orders";
import { revertOrderStatus } from "./status";
import { confirmZohoCustomer, createAndConfirmZohoCustomer, saveQuotation, syncQuotation, createQuotationRevision } from "./quotations";
import { assertZohoConnectionWritable, disconnectZohoConnection, getZohoAccessContext, verifyZohoConnection } from "@/lib/zoho/connection";
import { commercialFromQuotation } from "@/lib/quotations/commercial-invoice";
import { ZohoRequestRejectedError, ZohoRequestUncertainError } from "@/lib/zoho/books";
import { confirmOrderInvoiceCustomer, confirmOrderInvoiceDeposit, createOrderInvoice, invoiceContext, reconcileOrderInvoice, saveInvoiceDocument } from "@/lib/invoices/service";
import { PAYMENTS_GO_LIVE } from "@/lib/payments/legacy";
import { GET as receiptPdfGet } from "@/app/api/orders/[orderId]/receipt/pdf/route";
import { GET as invoicePdfGet } from "@/app/api/orders/[orderId]/invoice/pdf/route";

const url = process.env.INVOICE_FLOW_TEST_DATABASE_URL;
const ENV = `safeguards-${randomUUID().slice(0, 8)}`;
const actor = randomUUID();
const AAD = `drapeworks:zoho-books:v1:${ENV}`;
const CONNECTION_ID = randomUUID();
const ZOHO_SCOPES = ["ZohoBooks.contacts.READ", "ZohoBooks.contacts.CREATE", "ZohoBooks.contacts.UPDATE", "ZohoBooks.estimates.READ", "ZohoBooks.estimates.CREATE", "ZohoBooks.estimates.UPDATE", "ZohoBooks.invoices.READ", "ZohoBooks.invoices.CREATE", "ZohoBooks.invoices.UPDATE", "ZohoBooks.customerpayments.READ", "ZohoBooks.customerpayments.CREATE"];

describe.skipIf(!url)("Zoho financial safeguards against real Postgres", () => {
  beforeAll(async () => {
    const u = new URL(url!);
    if (u.hostname !== "127.0.0.1" || u.port !== "55439" || u.pathname !== "/drapeworks_priority_local") throw new Error("Refusing non-disposable database");
    process.env.DATABASE_URL = url;
    process.env.ZOHO_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.ZOHO_CONNECTION_ENV = ENV;
    process.env.ZOHO_OAUTH_CLIENT_ID = "safeguards-client";
    process.env.ZOHO_OAUTH_CLIENT_SECRET = "safeguards-secret";
    await db.transaction().execute(async (trx) => {
      await sql`insert into auth.users(id,email) values(${actor}::uuid,${`safeguards-${actor}@example.test`})`.execute(trx);
      await sql`delete from public.profiles where id=${actor}::uuid`.execute(trx);
      await sql`insert into public.profiles(id,email,role,full_name) values(${actor}::uuid,${`safeguards-${actor}@example.test`},'admin','Safeguards test admin')`.execute(trx);
    });
  });

  let orderId: string, customerId: string, leadId: string;
  const orderIds: string[] = [];
  let customerIds: string[] = [];
  let leadIds: string[] = [];

  const STATUS_SEQUENCE = ["order_recorded", "quotation_sent", "deposit_received", "po_ready", "sent_to_vendor", "sent_logistic", "shipping_sg", "delivered_checked", "fulfilment", "installation_completed", "completed"];
  const seedOrder = async (status = "order_recorded") => {
    orderId = randomUUID();
    orderIds.push(orderId);
    if (leadIds.length === 0) {
      leadId = randomUUID();
      leadIds.push(leadId);
      await sql`insert into public.leads(id,customer_id,lead_ref,name,contact_channel,owner_id,lead_status,funnel_stage,first_initiated_at) values(${leadId}::uuid,${customerId}::uuid,${`SAFE-${leadId}`},'Safeguards lead','Other',${actor}::uuid,'Active','Qualify Lead',now())`.execute(db);
    } else {
      leadId = leadIds[0];
    }
    await sql`insert into public.orders(id,customer_id,consultant_id,lead_id,seq_year,seq_num,display_id,property_type,development,site_address,unit_type,price_quoted_cents,deposit_cents,freight_mode,channel,extra_install_sgd_cents,discount_bps,is_draft,product_line) values(${orderId}::uuid,${customerId}::uuid,${actor}::uuid,${leadId}::uuid,2026,${Math.floor(Math.random()*900000000)+100000000},'','HDB','Synthetic','1 Test Way','4-room',473000,236500,'air','standard',0,0,false,'curtain')`.execute(db);
    // Status is trigger-maintained from order_status_events and transitions are
    // validated — walk the legal sequence event by event up to the target.
    for (const step of STATUS_SEQUENCE.slice(0, STATUS_SEQUENCE.indexOf(status) + 1)) {
      await sql`insert into public.order_status_events(order_id,status,note,created_by) values(${orderId}::uuid,${step}::public.fulfilment_status,'Synthetic safeguards test',${actor}::uuid)`.execute(db);
    }
    return orderId;
  };
  const makeLegacyOrder = async () => {
    const beforeGoLive = new Date(new Date(PAYMENTS_GO_LIVE).getTime() - 24 * 60 * 60 * 1000).toISOString();
    await sql`update public.orders set created_at=${beforeGoLive}::timestamptz where id=${orderId}::uuid`.execute(db);
    await sql`update public.order_status_events set created_at=${beforeGoLive}::timestamptz where order_id=${orderId}::uuid and status='deposit_received'`.execute(db);
  };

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

  const insertRow = async (table: string, columns: Record<string, unknown>) => {
    const keys = Object.keys(columns);
    const values = keys.map((key) => columns[key]);
    await sql`insert into ${sql.raw(`public.${table}`)}(${sql.join(keys.map((k) => sql.raw(k)))}) values(${sql.join(values.map((v) => sql`${v}`))})`.execute(db);
  };
  // Constraint-legal quotation rows: `sent` requires sent_at/by/channel plus a
  // linked estimate and stored PDF, so the default is a plain local_draft —
  // financial guards look at ids/sync flags, not the document lifecycle.
  // Pending sync states require their claim columns; estimate-linked rows use
  // zoho_draft; linked invoice/payment ids use the matching created states.
  const seedQuotation = async (order: string, patch: Record<string, unknown> = {}) =>
    insertRow("order_quotations", {
      id: randomUUID(), crm_quote_key: `dw:${order}:v1:q${patch.revision ?? 1}:${randomUUID().slice(0, 8)}`,
      issue_date: "2026-01-10", expiry_date: "2026-01-17",
      quoted_total_cents: 473000, order_id: order, revision: 1, created_by: actor, updated_by: actor,
      status: "local_draft", ...patch,
    });
  const seedLedger = async (order: string, patch: Record<string, unknown> = {}) =>
    insertRow("order_invoice_ledger", { order_id: order, ...patch });
  const seedConnection = async (status: string, expiresInMs = 3_600_000) => {
    const refresh = encryptZohoToken("fixture-refresh", AAD);
    const access = encryptZohoToken("fixture-access", AAD);
    await sql`
      insert into public.zoho_connections (
        id, environment, status, accounts_server, api_domain,
        organization_id, organization_name, currency_code, country_code,
        requested_scopes, verified_capabilities, candidate_organizations,
        refresh_token_ciphertext, refresh_token_nonce, refresh_token_tag,
        access_token_ciphertext, access_token_nonce, access_token_tag,
        access_token_expires_at, key_version,
        estimate_crm_key_api_name, estimate_crm_key_id, estimate_template_id,
        connected_by, connected_at, last_verified_at
      ) values (
        ${CONNECTION_ID}::uuid, ${ENV}, ${status}, 'https://accounts.zoho.com', 'https://www.zohoapis.com',
        'org-test', 'Test Org', 'SGD', 'SG',
        ${`{${ZOHO_SCOPES.map((s) => `"${s}"`).join(",")}}`}::text[], '{}'::jsonb, '[]'::jsonb,
        ${refresh.ciphertext}, ${refresh.nonce}, ${refresh.tag},
        ${access.ciphertext}, ${access.nonce}, ${access.tag},
        ${new Date(Date.now() + expiresInMs)}, 1,
        'cf_crm_quote_key', 'fixture-field-id', 'fixture-template-id',
        ${actor}::uuid, now(), now()
      )
      on conflict (environment) do update set
        status = excluded.status,
        refresh_token_ciphertext = excluded.refresh_token_ciphertext,
        refresh_token_nonce = excluded.refresh_token_nonce,
        refresh_token_tag = excluded.refresh_token_tag,
        access_token_ciphertext = excluded.access_token_ciphertext,
        access_token_nonce = excluded.access_token_nonce,
        access_token_tag = excluded.access_token_tag,
        access_token_expires_at = excluded.access_token_expires_at,
        estimate_crm_key_api_name = excluded.estimate_crm_key_api_name,
        estimate_crm_key_id = excluded.estimate_crm_key_id,
        estimate_template_id = excluded.estimate_template_id,
        verified_capabilities = '{}'::jsonb, last_error = null
    `.execute(db);
  };
  const connectionStatus = async () =>
    (await db.selectFrom("zoho_connections").select("status").where("environment", "=", ENV).executeTakeFirst())?.status;

  beforeEach(async () => {
    vi.clearAllMocks();
    orderIds.length = 0; leadIds = [];
    customerId = randomUUID(); customerIds = [customerId];
    mocks.session.mockResolvedValue({ user: { id: actor }, profile: { role: "admin" } });
    mocks.role.mockImplementation(async (roles: string[]) => { const s = await mocks.session(); if (!roles.includes(s.profile.role)) throw new Error("Forbidden"); return s; });
    mocks.redirect.mockImplementation((path: string) => { throw new Error(`NEXT_REDIRECT:${path}`); });
    mocks.calendarConfigured.mockReturnValue(false);
    mocks.syncArrangement.mockResolvedValue({ ok: true });
    mocks.adminClient.mockReturnValue({ storage: { from: () => ({ remove: async () => ({ error: null }) }) } });
    mocks.contact.mockResolvedValue({ contact_id: "contact-9", contact_name: "Different customer", status: "active", contact_type: "customer" });
    mocks.createContact.mockResolvedValue({ contact_id: "contact-new", contact_name: "New contact" });
    mocks.invoicePdf.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
    await sweepActorFixtures();
    await sql`insert into public.customers(id,name,mobile,created_by) values(${customerId}::uuid,'Safeguards customer','90000000',${actor}::uuid)`.execute(db);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    // Own records only, in FK order; errors must surface — silently swallowing
    // leaves synthetic rows that later block the profile/user cleanup.
    if (orderIds.length > 0) {
      await db.transaction().execute(async (trx) => {
        await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);
        await sql`delete from public.order_payments where order_id = any(${orderIds}::uuid[])`.execute(trx);
        await sql`delete from public.orders where id = any(${orderIds}::uuid[])`.execute(trx);
      });
    }
    if (leadIds.length > 0) {
      // FK children first — stage events/interactions belong to our lead.
      await sql`delete from public.appointment_events where lead_id = any(${leadIds}::uuid[])`.execute(db);
      await sql`delete from public.appointments where lead_id = any(${leadIds}::uuid[])`.execute(db);
      await sql`delete from public.lead_stage_events where lead_id = any(${leadIds}::uuid[])`.execute(db);
      await sql`delete from public.lead_interactions where lead_id = any(${leadIds}::uuid[])`.execute(db);
      await sql`delete from public.lead_import_baselines where lead_id = any(${leadIds}::uuid[])`.execute(db);
      await sql`delete from public.lead_legacy_import where lead_id = any(${leadIds}::uuid[])`.execute(db);
      await sql`delete from public.leads where id = any(${leadIds}::uuid[])`.execute(db);
    }
    await sql`delete from public.customers where id = any(${customerIds}::uuid[])`.execute(db);
    await sql`delete from public.zoho_connections where environment=${ENV}`.execute(db);
  });
  afterAll(async () => {
    try {
      // Anything this suite created but failed to clean (a red test mid-seed)
      // still belongs to the synthetic actor — sweep by ownership before the
      // profiles/auth.users delete, which FK-restricts on customers.created_by.
      await sweepActorFixtures();
      await sql`delete from public.zoho_connections where environment=${ENV}`.execute(db);
      await sql`delete from public.profiles where id=${actor}::uuid`.execute(db);
      await sql`delete from auth.users where id=${actor}::uuid`.execute(db);
    } finally {
      await db.destroy();
    }
  });

  describe("deleteOrder financial guard", () => {
    const tryDelete = async () => {
      const order = await db.selectFrom("orders").select(["order_reference", "display_id"]).where("id", "=", orderId).executeTakeFirstOrThrow();
      const identifier = order.order_reference || order.display_id;
      return deleteOrder({ orderId, confirmIdentifier: identifier });
    };

    it("deletes a clean order", async () => {
      await seedOrder();
      await expect(tryDelete()).rejects.toThrow("NEXT_REDIRECT");
      expect(await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst()).toBeUndefined();
    });

    it("rejects a quotation linked to a Zoho estimate", async () => {
      await seedOrder();
      await seedQuotation(orderId, { status: "zoho_draft", zoho_status: "draft", synced_at: new Date(), zoho_estimate_id: "est-1", zoho_contact_id: "contact-1" });
      await expect(tryDelete()).rejects.toThrow("cannot be deleted");
      expect(await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst()).toBeTruthy();
    });

    it.each([
      ["pending invoice claim on the quotation", { invoice_sync_state: "pending", invoice_claim_token: randomUUID(), invoice_claimed_at: new Date() }],
      ["uncertain payment on the quotation", { payment_sync_state: "uncertain" }],
      ["a recorded Zoho payment", { zoho_payment_id: "pay-1", payment_sync_state: "created", payment_created_at: new Date() }],
    ])("rejects %s", async (_case, patch) => {
      await seedOrder();
      await seedQuotation(orderId, patch);
      await expect(tryDelete()).rejects.toThrow("cannot be deleted");
    });

    it.each([
      ["a linked invoice", { invoice_id: "inv-1", invoice_state: "linked" }],
      ["an in-flight create claim", { claim_token: randomUUID(), claim_kind: "create", invoice_state: "pending" }],
      ["a pending payment", { payment_state: "pending", claim_token: randomUUID(), claim_kind: "payment" }],
      ["an uncertain payment", { payment_state: "uncertain" }],
      ["legacy unresolved state", { legacy_unresolved: true }],
      ["legacy operations history", { legacy_operations: JSON.stringify([{ invoice_id: "inv-9" }]) }],
    ])("rejects a ledger row carrying %s", async (_case, patch) => {
      await seedOrder();
      await seedLedger(orderId, patch);
      await expect(tryDelete()).rejects.toThrow("cannot be deleted");
      expect(await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst()).toBeTruthy();
    });

    it("rejects an order that only has invoice audit history", async () => {
      await seedOrder();
      await sql`insert into public.order_invoice_audit(order_id,action,actor_id) values(${orderId}::uuid,'invoice_sync_verified',${actor}::uuid)`.execute(db);
      await expect(tryDelete()).rejects.toThrow("cannot be deleted");
    });
  });

  describe("revertOrderStatus financial guard", () => {
    const expectRevertRefusal = async (input: { orderId: string; expectedStatus: "quotation_sent" | "deposit_received"; reason: string }, message: string) => {
      const result = await revertOrderStatus(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(message);
    };

    it.each([
      ["pending invoice claim on the quotation", { invoice_sync_state: "pending", invoice_claim_token: randomUUID(), invoice_claimed_at: new Date(), zoho_invoice_id: null }],
      ["a linked invoice", { zoho_invoice_id: "inv-1", invoice_sync_state: "created", invoice_created_at: new Date() }],
    ])("rejects quotation_sent with %s", async (_case, patch) => {
      await seedOrder("quotation_sent");
      await seedQuotation(orderId, patch);
      await expectRevertRefusal({ orderId, expectedStatus: "quotation_sent", reason: "test revert" }, "cannot be reverted");
    });

    it.each([
      ["a linked invoice id", { invoice_id: "inv-1" }],
      ["an in-flight claim", { claim_token: randomUUID(), claim_kind: "create" }],
      ["an uncertain invoice state", { invoice_state: "uncertain" }],
      ["legacy unresolved state", { legacy_unresolved: true }],
    ])("rejects quotation_sent with ledger %s", async (_case, patch) => {
      await seedOrder("quotation_sent");
      await seedLedger(orderId, patch);
      await expectRevertRefusal({ orderId, expectedStatus: "quotation_sent", reason: "test revert" }, "cannot be reverted");
    });

    it.each([
      ["a recorded payment", { payment_id: "pay-1" }],
      ["a pending payment", { payment_state: "pending", claim_token: randomUUID(), claim_kind: "payment" }],
      ["an uncertain payment", { payment_state: "uncertain" }],
    ])("rejects deposit_received with ledger %s", async (_case, patch) => {
      await seedOrder("deposit_received");
      await makeLegacyOrder();
      await seedLedger(orderId, patch);
      await expectRevertRefusal({ orderId, expectedStatus: "deposit_received", reason: "test revert" }, "cannot be reverted");
    });

    it("still reverts a quotation_sent order with no financial state", async () => {
      await seedOrder("quotation_sent");
      await expect(revertOrderStatus({ orderId, expectedStatus: "quotation_sent", reason: "test revert" })).resolves.toEqual({ ok: true });
      const events = await db.selectFrom("order_status_events").select("status").where("order_id", "=", orderId).orderBy("created_at").orderBy("id").execute();
      expect(events.map((e) => e.status)).toEqual(["order_recorded", "quotation_sent", "order_recorded"]);
    });
  });

  describe("disconnectZohoConnection in-flight guard", () => {
    it.each([
      ["a quotation syncing", () => seedQuotation(orderId, { status: "syncing", sync_claim_token: randomUUID(), sync_claimed_at: new Date() })],
      ["a pending quotation invoice claim", () => seedQuotation(orderId, { invoice_sync_state: "pending", invoice_claim_token: randomUUID(), invoice_claimed_at: new Date() })],
      ["an uncertain quotation payment", () => seedQuotation(orderId, { payment_sync_state: "uncertain" })],
      ["a ledger claim token", () => seedLedger(orderId, { claim_token: randomUUID(), claim_kind: "create", invoice_state: "pending" })],
      ["a pending ledger payment", () => seedLedger(orderId, { payment_state: "pending" })],
    ])("refuses while %s exists", async (_case, seed) => {
      await seedOrder();
      await seed();
      await seedConnection("connected");
      await expect(disconnectZohoConnection(actor)).rejects.toThrow("Wait for active");
      expect(await connectionStatus()).toBe("connected");
    });

    it("blocks a new claim once the connection is no longer writable", async () => {
      await seedConnection("reconnect_required");
      await expect(db.transaction().execute((trx) => assertZohoConnectionWritable(trx))).rejects.toThrow("not connected");
    });

    it("disconnects a clean connection and strips stored credentials", async () => {
      await seedConnection("connected");
      const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      await disconnectZohoConnection(actor);
      expect(await connectionStatus()).toBe("disconnected");
      const row = await db.selectFrom("zoho_connections").select(["refresh_token_ciphertext", "access_token_ciphertext"]).where("environment", "=", ENV).executeTakeFirstOrThrow();
      expect(row.refresh_token_ciphertext).toBeNull();
      expect(row.access_token_ciphertext).toBeNull();
    });

    it("keeps credentials and reports retryable failure when revoke fails", async () => {
      await seedConnection("connected");
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
      await expect(disconnectZohoConnection(actor)).rejects.toThrow("could not be revoked");
      expect(await connectionStatus()).toBe("reconnect_required");
    });

    it("serializes claim-vs-disconnect on the lifecycle advisory lock", async () => {
      await seedConnection("connected");
      // Hold the lifecycle lock on a separate pool connection — this is the
      // same lock disconnect() and claim() take. A competing claimant must
      // block, then proceed once the holder commits: that's the serialization
      // contract, exercised for real against Postgres.
      const holder = await db.startTransaction().execute();
      try {
        await sql`select pg_advisory_xact_lock(hashtext('drapeworks-zoho-connection'))`.execute(holder);
        let proceeded = false;
        const waiter = db.transaction().execute(async (trx) => {
          await assertZohoConnectionWritable(trx);
          proceeded = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(proceeded).toBe(false);
        // commit()/rollback() return a Command on controlled transactions —
        // it must be executed or the lock stays held and the waiter hangs.
        await holder.commit().execute();
        await waiter;
        expect(proceeded).toBe(true);
      } finally {
        try { await holder.rollback().execute(); } catch { /* already committed */ }
      }
    });
  });

  describe("token refresh failure classification", () => {
    it.each([
      ["a 5xx response", () => new Response("{}", { status: 500 })],
      ["a 429 rate limit", () => new Response(JSON.stringify({ error: "too_many_requests" }), { status: 429 })],
      ["a 400 that is not invalid_grant", () => new Response(JSON.stringify({ error: "access_denied" }), { status: 400 })],
      ["an unparseable body", () => new Response("<html>bad gateway</html>", { status: 502 })],
      ["a network failure", () => Promise.reject(new Error("socket hangup"))],
    ])("keeps the connection usable after %s", async (_case, respond) => {
      await seedConnection("connected", -1000);
      vi.stubGlobal("fetch", vi.fn(async () => respond()));
      await expect(getZohoAccessContext()).rejects.toThrow("could not be refreshed");
      expect(await connectionStatus()).toBe("connected");
    });

    // Zoho documents invalid_code for a revoked/deleted refresh token and
    // invalid_grant for an invalid grant — both definitively end the grant.
    it.each(["invalid_grant", "invalid_code"])("persists reconnect_required for a definitive %s", async (oauthError) => {
      await seedConnection("connected", -1000);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: oauthError }), { status: 400 })));
      await expect(getZohoAccessContext()).rejects.toThrow("renewed");
      expect(await connectionStatus()).toBe("reconnect_required");
    });

    it("stores the new access token on a successful refresh", async () => {
      await seedConnection("connected", -1000);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "rotated-access", expires_in: 3600 }), { status: 200 })));
      const context = await getZohoAccessContext();
      expect(context.accessToken).toBe("rotated-access");
      expect(context.tokenVersion).toBe(2);
      expect(await connectionStatus()).toBe("connected");
    });

    it("shares one Zoho refresh fetch between concurrent callers", async () => {
      await seedConnection("connected", -1000);
      const fetchMock = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(JSON.stringify({ access_token: "rotated-access", expires_in: 3600 }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const contexts = await Promise.all(Array.from({ length: 10 }, () => getZohoAccessContext()));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      for (const context of contexts) {
        expect(context.accessToken).toBe("rotated-access");
        expect(context.tokenVersion).toBe(2);
      }
    });

    it("uses the newer stored token when the refresh compare-and-set loses", async () => {
      await seedConnection("connected", -1000);
      const external = encryptZohoToken("external-access", AAD);
      const fetchMock = vi.fn(async () => {
        await db.updateTable("zoho_connections").set({
          access_token_ciphertext: external.ciphertext,
          access_token_nonce: external.nonce,
          access_token_tag: external.tag,
          access_token_expires_at: new Date(Date.now() + 3_600_000),
          token_version: 2,
          last_error: null,
        }).where("id", "=", CONNECTION_ID).execute();
        return new Response(JSON.stringify({ access_token: "rotated-access", expires_in: 3600 }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const context = await getZohoAccessContext();

      expect(context.accessToken).toBe("external-access");
      expect(context.tokenVersion).toBe(2);
      const stored = await db.selectFrom("zoho_connections").select(["token_version", "access_token_ciphertext"])
        .where("environment", "=", ENV).executeTakeFirst();
      expect(stored?.token_version).toBe(2);
      expect(stored?.access_token_ciphertext).toBe(external.ciphertext);
    });

    it("does not refresh a stale token version when the stored version is newer", async () => {
      await seedConnection("connected");
      const newer = encryptZohoToken("newer-access", AAD);
      await db.updateTable("zoho_connections").set({
        access_token_ciphertext: newer.ciphertext,
        access_token_nonce: newer.nonce,
        access_token_tag: newer.tag,
        access_token_expires_at: new Date(Date.now() + 3_600_000),
        token_version: 2,
      }).where("id", "=", CONNECTION_ID).execute();
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: "rotated-access", expires_in: 3600 }), { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const context = await getZohoAccessContext({ staleTokenVersion: 1 });

      expect(context.accessToken).toBe("newer-access");
      expect(context.tokenVersion).toBe(2);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not clobber a reconnect that bumped token_version before invalid_grant arrived", async () => {
      await seedConnection("connected", -1000);
      const reconnected = encryptZohoToken("reconnected-access", AAD);
      vi.stubGlobal("fetch", vi.fn(async () => {
        await db.updateTable("zoho_connections").set({
          status: "connected",
          access_token_ciphertext: reconnected.ciphertext,
          access_token_nonce: reconnected.nonce,
          access_token_tag: reconnected.tag,
          access_token_expires_at: new Date(Date.now() + 3_600_000),
          token_version: 2,
          last_error: null,
        }).where("id", "=", CONNECTION_ID).execute();
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }));

      await expect(getZohoAccessContext()).rejects.toThrow("Zoho authorization must be renewed (invalid_grant)");

      expect(await connectionStatus()).toBe("connected");
      const stored = await db.selectFrom("zoho_connections").select("token_version")
        .where("environment", "=", ENV).executeTakeFirst();
      expect(stored?.token_version).toBe(2);
    });

    it("does not call Zoho while the access token is still valid", async () => {
      await seedConnection("connected");
      const fetchMock = vi.fn(async () => new Response("{}", { status: 500 }));
      vi.stubGlobal("fetch", fetchMock);
      const context = await getZohoAccessContext();
      expect(context.accessToken).toBe("fixture-access");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("shared-customer relink guard", () => {
    it("rejects relinking when a related order carries financial state", async () => {
      await seedOrder();
      const first = orderId;
      await seedOrder();
      await seedQuotation(orderId, { status: "zoho_draft", zoho_status: "draft", synced_at: new Date(), zoho_estimate_id: "est-2", zoho_contact_id: "contact-1" });
      await expect(confirmZohoCustomer({ orderId: first, zohoContactId: "contact-9" }))
        .rejects.toThrow("related orders");
      expect(mocks.createContact).not.toHaveBeenCalled();
    });

    it("rejects before the non-idempotent contact POST when the shared guard blocks", async () => {
      // The Zoho state lives on a sibling order of the same customer — the
      // call target itself has none, so only the shared relink guard can stop
      // this before the contact POST.
      await seedOrder();
      const target = orderId;
      await seedOrder();
      await seedQuotation(orderId, { status: "zoho_draft", zoho_status: "draft", synced_at: new Date(), zoho_estimate_id: "est-2", zoho_contact_id: "contact-1" });
      await expect(createAndConfirmZohoCustomer(target)).rejects.toThrow("related orders");
      expect(mocks.createContact).not.toHaveBeenCalled();
    });

    it("re-confirms the same linked contact even after an official draft exists", async () => {
      await seedOrder();
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,'contact-1',${actor}::uuid)`.execute(db);
      await seedQuotation(orderId, { status: "zoho_draft", zoho_status: "draft", synced_at: new Date(), zoho_estimate_id: "est-1", zoho_contact_id: "contact-1" });
      mocks.contact.mockResolvedValue({ contact_id: "contact-1", contact_name: "Safeguards customer", status: "active", contact_type: "customer" });
      await expect(confirmZohoCustomer({ orderId, zohoContactId: "contact-1" })).resolves.toEqual({ id: "contact-1", name: "Safeguards customer" });
      const link = await db.selectFrom("customer_zoho_links").select("zoho_contact_id").where("customer_id", "=", customerId).executeTakeFirstOrThrow();
      expect(link.zoho_contact_id).toBe("contact-1");
    });

    it("still refuses to change the link once an official draft exists", async () => {
      await seedOrder();
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,'contact-1',${actor}::uuid)`.execute(db);
      await seedQuotation(orderId, { status: "zoho_draft", zoho_status: "draft", synced_at: new Date(), zoho_estimate_id: "est-1", zoho_contact_id: "contact-1" });
      await expect(confirmZohoCustomer({ orderId, zohoContactId: "contact-9" }))
        .rejects.toThrow("cannot be changed after an official draft exists");
    });

    it("allows the FIRST link while the ledger only holds a CRM draft document", async () => {
      // Items can be entered in the invoice workspace before the customer is
      // linked — an idle ledger carrying only document data is not financial
      // evidence and must not block the link.
      await seedOrder();
      await seedLedger(orderId, { document: JSON.stringify({ lines: [{ name: "Sheer", quantity: 1, rate_cents: 45000 }], total_cents: 45000 }) });
      mocks.contact.mockResolvedValue({ contact_id: "contact-1", contact_name: "Safeguards customer", status: "active", contact_type: "customer" });
      await expect(confirmZohoCustomer({ orderId, zohoContactId: "contact-1" })).resolves.toBeTruthy();
      expect(await db.selectFrom("customer_zoho_links").select("zoho_contact_id").where("customer_id", "=", customerId).executeTakeFirstOrThrow())
        .toMatchObject({ zoho_contact_id: "contact-1" });
    });

    it("blocks relink while an idle ledger still binds the old contact", async () => {
      // service.local() prefers ledger.customer_id over the link row — moving
      // the global link under a bound ledger strands the order on a permanent
      // customer mismatch. The guard must refuse without mutating the link.
      await seedOrder();
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,'contact-1',${actor}::uuid)`.execute(db);
      await seedLedger(orderId, { customer_id: "contact-1" });
      await expect(confirmZohoCustomer({ orderId, zohoContactId: "contact-9" }))
        .rejects.toThrow("related orders");
      expect(await db.selectFrom("customer_zoho_links").select("zoho_contact_id").where("customer_id", "=", customerId).executeTakeFirstOrThrow())
        .toMatchObject({ zoho_contact_id: "contact-1" });
    });
  });

  describe("quotation edit ledger guard", () => {
    it("freezes edits while the ledger holds an in-flight claim", async () => {
      await seedOrder();
      await seedQuotation(orderId, {});
      await seedLedger(orderId, { claim_token: randomUUID(), claim_kind: "create", invoice_state: "pending" });
      await expect(saveQuotation({
        orderId, quotationId: null, expectedUpdatedAt: null,
        issueDate: "2026-01-10", expiryDate: null,
        lines: [{ zohoItemId: null, name: "Curtains", description: "", quantity: 1, rateCents: 473000, discountPercent: 0 }],
        customerMessage: "", notes: "", terms: "",
      })).rejects.toThrow("operation is in progress");
    });
  });

  describe("invoice PDF route", () => {
    const callRoute = () => invoicePdfGet(
      new Request(`http://localhost/api/orders/${orderId}/invoice/pdf`),
      { params: Promise.resolve({ orderId }) },
    );

    it("serves the ledger-authoritative invoice", async () => {
      await seedOrder("deposit_received");
      await seedLedger(orderId, { invoice_id: "inv-1", invoice_number: "INV-1", invoice_state: "linked" });
      const response = await callRoute();
      expect(response.status).toBe(200);
      expect(mocks.invoicePdf).toHaveBeenCalledWith("inv-1");
      expect(response.headers.get("Content-Type")).toBe("application/pdf");
    });

    it("falls back to a single legacy invoice id", async () => {
      await seedOrder("deposit_received");
      await seedQuotation(orderId, { zoho_invoice_id: "inv-legacy", zoho_invoice_number: "INV-9", invoice_sync_state: "created", invoice_created_at: new Date() });
      const response = await callRoute();
      expect(response.status).toBe(200);
      expect(mocks.invoicePdf).toHaveBeenCalledWith("inv-legacy");
    });

    it("404s when legacy rows hold two different invoice ids", async () => {
      await seedOrder("deposit_received");
      // One current quotation per order: the older revision is superseded,
      // but its invoice id still names a real Zoho invoice — disagreement
      // across old and current rows must stay unresolvable, not serve rev 2.
      await seedQuotation(orderId, { zoho_invoice_id: "inv-a", revision: 1, status: "superseded", superseded_at: new Date(), superseded_by: actor, invoice_sync_state: "created", invoice_created_at: new Date() });
      await seedQuotation(orderId, { zoho_invoice_id: "inv-b", revision: 2, invoice_sync_state: "created", invoice_created_at: new Date() });
      const response = await callRoute();
      expect(response.status).toBe(404);
      expect(mocks.invoicePdf).not.toHaveBeenCalled();
    });

    it("404s on an organization mismatch recorded in the ledger", async () => {
      await seedOrder("deposit_received");
      await seedLedger(orderId, { invoice_id: "inv-1", invoice_state: "linked", organization_id: "other-org" });
      const response = await callRoute();
      expect(response.status).toBe(404);
      expect(mocks.invoicePdf).not.toHaveBeenCalled();
    });

    it("returns a graceful 502 when the PDF fetch fails", async () => {
      await seedOrder("deposit_received");
      await seedLedger(orderId, { invoice_id: "inv-1", invoice_state: "linked" });
      mocks.invoicePdf.mockRejectedValue(new Error("Zoho 503"));
      const response = await callRoute();
      expect(response.status).toBe(502);
    });

    it("404s when no invoice exists anywhere", async () => {
      await seedOrder("deposit_received");
      const response = await callRoute();
      expect(response.status).toBe(404);
    });

    it("rejects a consultant who does not own the order", async () => {
      await seedOrder("deposit_received");
      await seedLedger(orderId, { invoice_id: "inv-1", invoice_state: "linked" });
      mocks.session.mockResolvedValue({ user: { id: randomUUID() }, profile: { role: "consultant" } });
      const response = await callRoute();
      expect(response.status).toBe(403);
    });
  });
  describe("quotation claim and legacy edit boundaries", () => {
    it("protects an order during its first quotation POST before any estimate id exists", async () => {
      await seedOrder(); await seedConnection("connected");
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,'contact-1',${actor}::uuid)`.execute(db);
      await seedQuotation(orderId, { lines: JSON.stringify([{zohoItemId:null,name:"Curtains",description:"",quantity:1,rateCents:473000,discountPercent:0}]) });
      const quote=await db.selectFrom("order_quotations").select("id").where("order_id","=",orderId).executeTakeFirstOrThrow();
      let entered!:()=>void, release!:()=>void;
      const started=new Promise<void>(resolve=>entered=resolve), gate=new Promise<void>(resolve=>release=resolve);
      mocks.syncEstimate.mockImplementationOnce(async()=>{entered();await gate;throw new ZohoRequestRejectedError("Controlled fixture refusal");});
      const operation=syncQuotation(quote.id).then(()=>null,error=>error as Error);
      await Promise.race([started,operation.then(error=>{throw error??new Error("Sync completed without POST");})]);
      try {
        const active=await db.selectFrom("order_quotations").select(["status","zoho_estimate_id","sync_claim_token"]).where("id","=",quote.id).executeTakeFirstOrThrow();
        expect(active).toMatchObject({status:"syncing",zoho_estimate_id:null});expect(active.sync_claim_token).toBeTruthy();
        const order=await db.selectFrom("orders").select(["order_reference","display_id"]).where("id","=",orderId).executeTakeFirstOrThrow();
        await expect(deleteOrder({orderId,confirmIdentifier:order.order_reference||order.display_id})).rejects.toThrow("financial audit trail");
        await expect(confirmZohoCustomer({orderId,zohoContactId:"contact-9"})).rejects.toThrow();
        await expect(disconnectZohoConnection(actor)).rejects.toThrow("active Zoho");
        expect(mocks.deleteEvent).not.toHaveBeenCalled();
      } finally { release(); expect((await operation)?.message).toContain("Controlled fixture refusal"); }
    });
    it("freezes quotation edits and revisions for an unresolved legacy ledger",async()=>{
      await seedOrder("quotation_sent");
      await seedQuotation(orderId,{status:"sent",sent_at:new Date(),sent_by:actor,sent_channel:"WhatsApp",zoho_estimate_id:"legacy-estimate",pdf_storage_path:"fixture.pdf",pdf_sha256:"fixture"});
      await seedLedger(orderId,{legacy_unresolved:true});
      const quote=await db.selectFrom("order_quotations").select(["id","updated_at"]).where("order_id","=",orderId).executeTakeFirstOrThrow();
      await expect(saveQuotation({orderId,quotationId:quote.id,expectedUpdatedAt:new Date(quote.updated_at).toISOString(),issueDate:"2026-12-04",expiryDate:null,lines:[{zohoItemId:null,name:"Curtain",description:"",quantity:1,rateCents:473000,discountPercent:0}],customerMessage:"",notes:"",terms:""})).rejects.toThrow("operation");
      await expect(createQuotationRevision(quote.id)).rejects.toThrow("revision cannot");
      expect((await db.selectFrom("order_quotations").select("id").where("order_id","=",orderId).execute())).toHaveLength(1);
    });
    it("serializes invoice-workspace customer confirms across two orders of one customer",async()=>{
      const first=await seedOrder(),second=await seedOrder();
      mocks.contact.mockResolvedValue({contact_id:"contact-9",contact_name:"Test",status:"active",contact_type:"customer"});
      const a=await invoiceContext(first),b=await invoiceContext(second);
      const results=await Promise.allSettled([confirmOrderInvoiceCustomer(first,a.fingerprint,"contact-9"),confirmOrderInvoiceCustomer(second,b.fingerprint,"contact-9")]);
      expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
      const rejected=results.find(result=>result.status==="rejected") as PromiseRejectedResult;
      expect(rejected.reason.message).toContain("CRM order changed");
      const link=await db.selectFrom("customer_zoho_links").select("zoho_contact_id").where("customer_id","=",customerId).executeTakeFirstOrThrow();
      expect(link.zoho_contact_id).toBe("contact-9");
    });
  });

  describe("financial claims and read-only recovery", () => {
    type Invoice = Awaited<ReturnType<typeof import("@/lib/zoho/books").getZohoInvoice>>;
    type Payment = Awaited<ReturnType<typeof import("@/lib/zoho/books").getZohoCustomerPayment>>;
    let invoices: Invoice[], payments: Payment[];
    const ledger = async () => (await sql<{invoice_state:string;payment_state:string;claim_token:string|null;invoice_id:string|null;payment_id:string|null}>`select invoice_state,payment_state,claim_token,invoice_id,payment_id from public.order_invoice_ledger where order_id=${orderId}::uuid`.execute(db)).rows[0];
    const create = async () => createOrderInvoice(orderId, (await invoiceContext(orderId)).fingerprint);
    const deposit = async () => confirmOrderInvoiceDeposit({orderId,fingerprint:(await invoiceContext(orderId)).mutationFingerprint,confirmReceipt:true});
    const reconcile = async () => reconcileOrderInvoice(orderId,(await invoiceContext(orderId)).fingerprint);
    beforeEach(async () => {
      await seedOrder(); await seedConnection("connected");
      invoices=[]; payments=[];
      await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,'contact-financial',${actor}::uuid)`.execute(db);
      mocks.listInvoices.mockImplementation(async()=>structuredClone(invoices));
      mocks.getInvoice.mockImplementation(async(id:string)=>{const found=invoices.find(i=>i.invoice_id===id);if(!found)throw new Error("Missing invoice");return structuredClone(found);});
      mocks.createInvoice.mockImplementation(async(input:{customerId:string;orderId:string;lines:Invoice["line_items"];invoiceNumber?:string})=>{
        const invoice:Invoice={invoice_id:`inv-${orderId}`,invoice_number:input.invoiceNumber??"INV-TEST",reference_number:`CRM-ORDER-${input.orderId}`,customer_id:input.customerId,currency_code:"SGD",status:"sent",total:4730,payment_made:0,balance:4730,credits_applied:0,write_off_amount:0,ach_payment_initiated:false,line_items:input.lines};
        invoices.push(invoice);return structuredClone(invoice);
      });
      mocks.listPayments.mockImplementation(async()=>payments.map(p=>({payment_id:p.payment_id})));
      mocks.getPayment.mockImplementation(async(id:string)=>{const found=payments.find(p=>p.payment_id===id);if(!found)throw new Error("Missing payment");return structuredClone(found);});
      mocks.depositConfig.mockReturnValue({accountId:"999001",paymentMode:"PayNow"});
      mocks.createPayment.mockImplementation(async(input:{customerId:string;invoiceId:string;amountCents:number;referenceNumber:string})=>{
        const payment:Payment={payment_id:`pay-${orderId}`,payment_number:"PAY-TEST",customer_id:input.customerId,amount:input.amountCents/100,payment_mode:"PayNow",account_id:"999001",reference_number:input.referenceNumber,invoices:[{invoice_id:input.invoiceId,amount_applied:input.amountCents/100}]};
        payments.push(payment);invoices[0].payment_made=2365;invoices[0].balance=2365;invoices[0].status="partially_paid";return structuredClone(payment);
      });
      const c=await invoiceContext(orderId);
      await saveInvoiceDocument(orderId,c.fingerprint,commercialFromQuotation([{zohoItemId:null,name:"Curtains",description:"Agreed curtains",quantity:1,rateCents:473000,discountPercent:0}],473000));
    });
    const sentQuote=async(number="QT-000123")=>seedQuotation(orderId,{status:"sent",sent_at:new Date(),sent_by:actor,sent_channel:"WhatsApp",zoho_contact_id:"contact-financial",zoho_estimate_id:"est-number",zoho_estimate_number:number,pdf_storage_path:"fixture.pdf",pdf_sha256:"fixture"});
    const receiptRoute=()=>receiptPdfGet(new Request(`http://localhost/api/orders/${orderId}/receipt/pdf`),{params:Promise.resolve({orderId})});
    it.each([["QT-000123","INV-000123"],["000123","INV-000123"],["QT-000123-A","INV-000123-A"]])("preserves supported quotation number %s in the first invoice create",async(quoteNumber,expected)=>{
      await sentQuote(quoteNumber);await create();expect(mocks.createInvoice).toHaveBeenCalledWith(expect.objectContaining({invoiceNumber:expected}));
      expect(invoices[0].invoice_number).toBe(expected);
    });
    it("keeps automatic numbering when no quotation exists",async()=>{
      await create();expect(mocks.createInvoice.mock.calls[0][0].invoiceNumber).toBeUndefined();
    });
    it.each(["local_draft","conflict"])("keeps independent invoice numbering with a nonsent %s quotation",async status=>{
      await seedQuotation(orderId,{status,quoted_total_cents:123,zoho_estimate_number:"QT-UNSENT"});
      await create();expect(mocks.createInvoice.mock.calls[0][0].invoiceNumber).toBeUndefined();expect((await ledger()).invoice_state).toBe("linked");
    });
    it("rejects a current quote change after invoice preview without a write",async()=>{
      await sentQuote();const before=await invoiceContext(orderId);await sql`update public.order_quotations set zoho_estimate_number='QT-000124' where order_id=${orderId}::uuid`.execute(db);
      await expect(createOrderInvoice(orderId,before.fingerprint)).rejects.toThrow();expect(mocks.createInvoice).not.toHaveBeenCalled();
    });
    it("retains the intended number through lost acknowledgement and rejects a wrong-number recovery",async()=>{
      await sentQuote();const original=mocks.createInvoice.getMockImplementation()!;
      mocks.createInvoice.mockImplementationOnce(async(...args:unknown[])=>{await original(...args);invoices[0].invoice_number="INV-WRONG";throw new ZohoRequestUncertainError("lost");});
      await expect(create()).rejects.toThrow();await expect(reconcile()).rejects.toThrow("does not match");
      expect((await ledger()).claim_token).toBeTruthy();expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
      invoices[0].invoice_number="INV-000123";await reconcile();expect((await ledger()).invoice_state).toBe("linked");expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
    });
    it("blocks a successful create acknowledgement with the wrong invoice number",async()=>{
      await sentQuote();const original=mocks.createInvoice.getMockImplementation()!;
      mocks.createInvoice.mockImplementationOnce(async(...args:unknown[])=>{const result=await original(...args);invoices[0].invoice_number="INV-900";return {...result,invoice_number:"INV-900"};});
      await expect(create()).rejects.toThrow("reconciliation");expect((await ledger()).invoice_state).toBe("uncertain");expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
    });
    it("releases a duplicate-number refusal but keeps the intended number for an explicit retry",async()=>{
      await sentQuote();mocks.createInvoice.mockRejectedValueOnce(new ZohoRequestRejectedError("Invoice number already exists"));await expect(create()).rejects.toThrow();expect((await ledger()).invoice_state).toBe("idle");
      await create();expect(mocks.createInvoice.mock.calls.map(call=>call[0].invoiceNumber)).toEqual(["INV-000123","INV-000123"]);
    });
    it("serves historical paid invoice and receipt filenames from the actual invoice at later stages",async()=>{
      await create();await deposit();await sentQuote("QT-999");invoices[0].invoice_number="INV-000007";
      await sql`update public.order_invoice_ledger set invoice_number='INV-000007' where order_id=${orderId}::uuid`.execute(db);
      await sql`update public.orders set current_status='po_ready' where id=${orderId}::uuid`.execute(db);
      mocks.receiptPdf.mockResolvedValue(new TextEncoder().encode("%PDF-fixture"));
      const writes=mocks.createPayment.mock.calls.length;const response=await receiptRoute();expect(response.status).toBe(200);expect(response.headers.get("content-disposition")).toBe('attachment; filename="REC-000007.pdf"');
      const invoiceResponse=await invoicePdfGet(new Request(`http://localhost/api/orders/${orderId}/invoice/pdf?download=1`),{params:Promise.resolve({orderId})});expect(invoiceResponse.headers.get("content-disposition")).toBe('attachment; filename="INV-000007.pdf"');
      expect(mocks.createPayment).toHaveBeenCalledTimes(writes);expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
    });
    it.each(["wrong-customer","wrong-invoice","wrong-payment","wrong-amount","multiple-allocations","wrong-org","unresolved","missing"])("blocks invalid receipt %s",async variant=>{
      await create();await deposit();mocks.receiptPdf.mockClear();
      if(variant==="wrong-customer")payments[0].customer_id="other";
      if(variant==="wrong-invoice")payments[0].invoices![0].invoice_id="other";
      if(variant==="wrong-payment")mocks.getPayment.mockResolvedValue({...payments[0],payment_id:"other"});
      if(variant==="wrong-amount")payments[0].amount=1;
      if(variant==="multiple-allocations")payments[0].invoices!.push({invoice_id:"other",amount_applied:1});
      if(variant==="wrong-org")await sql`update public.order_invoice_ledger set organization_id='other' where order_id=${orderId}::uuid`.execute(db);
      if(variant==="unresolved")await sql`update public.order_invoice_ledger set payment_state='uncertain',claim_token=${randomUUID()}::uuid,claim_kind='payment' where order_id=${orderId}::uuid`.execute(db);
      if(variant==="missing")await sql`update public.order_invoice_ledger set payment_id=null where order_id=${orderId}::uuid`.execute(db);
      expect((await receiptRoute()).status).toBeGreaterThanOrEqual(400);expect(mocks.receiptPdf).not.toHaveBeenCalled();
    });
    it.each(["admin","ops","owner","other-owner"])("authorizes receipt downloads for %s",async role=>{
      await create();await deposit();mocks.receiptPdf.mockResolvedValue(new TextEncoder().encode("%PDF-fixture"));
      mocks.session.mockResolvedValue({user:{id:role==="other-owner"?randomUUID():actor},profile:{role:role.includes("owner")?"consultant":role}});
      expect((await receiptRoute()).status).toBe(role==="other-owner"?403:200);
    });
    it("a failed PDF download does not mutate the completed deposit and can be retried",async()=>{
      await create();await deposit();const before=await ledger();mocks.receiptPdf.mockRejectedValueOnce(new Error("provider unavailable")).mockResolvedValueOnce(new TextEncoder().encode("%PDF-fixture"));
      expect((await receiptRoute()).status).toBe(502);expect(await ledger()).toEqual(before);expect((await receiptRoute()).status).toBe(200);expect(mocks.createPayment).toHaveBeenCalledTimes(1);
    });
    it("releases a definitively rejected invoice claim and permits one explicit retry",async()=>{
      mocks.createInvoice.mockRejectedValueOnce(new ZohoRequestRejectedError("Invalid invoice field"));
      await expect(create()).rejects.toThrow("Invalid invoice field");
      expect(await ledger()).toMatchObject({invoice_state:"idle",claim_token:null,invoice_id:null});
      await create();expect(await ledger()).toMatchObject({invoice_state:"linked",claim_token:null});
      expect(mocks.createInvoice).toHaveBeenCalledTimes(2);expect(invoices).toHaveLength(1);
    });
    it("retains an unknown invoice claim across previews and empty searches",async()=>{
      mocks.createInvoice.mockRejectedValueOnce(new ZohoRequestUncertainError("response lost"));
      await expect(create()).rejects.toThrow("unconfirmed");const before=await ledger();
      expect(before.invoice_state).toBe("uncertain");expect(before.claim_token).toBeTruthy();
      await expect(reconcile()).rejects.toThrow();await expect(create()).rejects.toThrow("earlier operation");
      expect(await ledger()).toEqual(before);expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
    });
    it("recovers a committed invoice with a lost response by reads only",async()=>{
      const real=mocks.createInvoice.getMockImplementation()!;
      mocks.createInvoice.mockImplementationOnce(async(...args:unknown[])=>{await real(...args);throw new ZohoRequestUncertainError("lost acknowledgement");});
      await expect(create()).rejects.toThrow("unconfirmed");await reconcile();
      expect(await ledger()).toMatchObject({invoice_state:"linked",invoice_id:invoices[0].invoice_id,claim_token:null});
      await create();expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
    });
    it.each(["duplicate", "customer", "amount"])("keeps an unknown invoice claim blocked for %s evidence",async mode=>{
      const real=mocks.createInvoice.getMockImplementation()!;
      mocks.createInvoice.mockImplementationOnce(async(...args:unknown[])=>{await real(...args);throw new ZohoRequestUncertainError("lost");});
      await expect(create()).rejects.toThrow("unconfirmed");const claim=(await ledger()).claim_token;
      if(mode==="duplicate")invoices.push({...invoices[0],invoice_id:"duplicate"});
      if(mode==="customer")invoices[0].customer_id="wrong-customer";
      if(mode==="amount")invoices[0].total=4731;
      await expect(reconcile()).rejects.toThrow();expect((await ledger()).claim_token).toBe(claim);expect(mocks.createInvoice).toHaveBeenCalledTimes(1);
    });
    it("releases a refused payment claim and permits explicit retry",async()=>{
      await create();mocks.createPayment.mockRejectedValueOnce(new ZohoRequestRejectedError("Payment refused"));
      await expect(deposit()).rejects.toThrow("Payment refused");
      expect(await ledger()).toMatchObject({invoice_state:"linked",payment_state:"idle",claim_token:null});
      await deposit();expect(await ledger()).toMatchObject({payment_state:"linked",claim_token:null});expect(payments).toHaveLength(1);
    });
    it("recovers a committed payment without sending another payment POST",async()=>{
      await create();const real=mocks.createPayment.getMockImplementation()!;
      mocks.createPayment.mockImplementationOnce(async(...args:unknown[])=>{await real(...args);throw new ZohoRequestUncertainError("lost");});
      await expect(deposit()).rejects.toThrow("unconfirmed");expect((await ledger()).payment_state).toBe("uncertain");
      await reconcile();expect(await ledger()).toMatchObject({payment_state:"linked",payment_id:payments[0].payment_id,claim_token:null});
      expect(mocks.createPayment).toHaveBeenCalledTimes(1);
      expect((await db.selectFrom("orders").select("current_status").where("id","=",orderId).executeTakeFirstOrThrow()).current_status).toBe("deposit_received");
    });
    it.each(["empty", "multiple", "amount", "account", "customer"])("keeps unknown payment blocked on %s evidence",async mode=>{
      await create();const real=mocks.createPayment.getMockImplementation()!;
      mocks.createPayment.mockImplementationOnce(async(...args:unknown[])=>{await real(...args);throw new ZohoRequestUncertainError("lost");});
      await expect(deposit()).rejects.toThrow("unconfirmed");const claim=(await ledger()).claim_token;
      if(mode==="empty")payments=[];
      if(mode==="multiple")payments.push({...payments[0],payment_id:"second"});
      if(mode==="amount")payments[0].amount=1;
      if(mode==="account")payments[0].account_id="wrong-bank";
      if(mode==="customer")payments[0].customer_id="wrong-customer";
      await expect(reconcile()).rejects.toThrow();expect((await ledger()).claim_token).toBe(claim);expect(mocks.createPayment).toHaveBeenCalledTimes(1);
    });
    it("blocks delete, relink, disconnect and duplicate create while the actual invoice POST is in flight",async()=>{
      let entered!:()=>void, release!:()=>void;
      const enteredPromise=new Promise<void>(resolve=>entered=resolve), gate=new Promise<void>(resolve=>release=resolve);
      const real=mocks.createInvoice.getMockImplementation()!;
      mocks.createInvoice.mockImplementationOnce(async(...args:unknown[])=>{entered();await gate;return real(...args);});
      const operation=create();await enteredPromise;
      try {
        const order=await db.selectFrom("orders").select(["order_reference","display_id"]).where("id","=",orderId).executeTakeFirstOrThrow();
        await expect(deleteOrder({orderId,confirmIdentifier:order.order_reference||order.display_id})).rejects.toThrow("financial audit trail");
        await expect(confirmZohoCustomer({orderId,zohoContactId:"contact-9"})).rejects.toThrow("related orders");
        await expect(disconnectZohoConnection(actor)).rejects.toThrow("active Zoho");
        await expect(create()).rejects.toThrow("earlier operation");
        expect(mocks.deleteEvent).not.toHaveBeenCalled();expect(await connectionStatus()).toBe("connected");
      } finally {release();await operation;}
      expect(mocks.createInvoice).toHaveBeenCalledTimes(1);expect(invoices).toHaveLength(1);
    });
    it("a disconnect that wins the lifecycle race prevents any subsequent invoice POST",async()=>{
      vi.stubGlobal("fetch",vi.fn(async()=>new Response("{}",{status:200})));
      await disconnectZohoConnection(actor);
      await expect(create()).rejects.toThrow("not connected");expect(mocks.createInvoice).not.toHaveBeenCalled();
    });
  });

  describe("connection verification preserves known bindings on transient probes",()=>{
    const fields={fields:[{field_id:"fixture-field-id",api_name:"cf_crm_quote_key",data_type:"string",is_active:true}]};
    it.each([
      ["contacts",500], ["contacts",429], ["contacts","network"],
      ["settings/fields",500], ["estimates/templates","malformed"],
    ] as const)("does not downgrade on %s %s",async(path,failure)=>{
      await seedConnection("connected");
      process.env.ZOHO_ESTIMATE_CRM_KEY_ID="fixture-field-id";process.env.ZOHO_ESTIMATE_CRM_KEY_API_NAME="cf_crm_quote_key";process.env.ZOHO_ESTIMATE_TEMPLATE_ID="fixture-template-id";
      const before=await db.selectFrom("zoho_connections").selectAll().where("environment","=",ENV).executeTakeFirstOrThrow();
      vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request)=>{
        const route=new URL(String(input)).pathname;
        if(route.endsWith('/'+path)){
          if(failure==="network")throw new Error("socket closed");
          if(failure==="malformed")return new Response("<html>not JSON</html>",{status:200});
          return new Response(JSON.stringify({code:1,message:"temporary"}),{status:failure});
        }
        const body=route.endsWith("/organizations")?{organizations:[{organization_id:"org-test",name:"Test Org",currency_code:"SGD",country_code:"SG"}]}:route.endsWith("/settings/fields")?fields:route.endsWith("/estimates/templates")?{templates:[{template_id:"fixture-template-id"}]}:{code:0};
        return new Response(JSON.stringify(body),{status:200});
      }));
      await expect(verifyZohoConnection(actor)).rejects.toThrow();
      expect(await db.selectFrom("zoho_connections").selectAll().where("environment","=",ENV).executeTakeFirstOrThrow()).toEqual(before);
    });
  });

});
