import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  role: "consultant" as "consultant" | "ops" | "admin",
  userId: "00000000-0000-4000-8000-0000000000e1",
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  loadInvoiceLedger: vi.fn(),
  job: undefined as Record<string, unknown> | undefined,
  lead: undefined as Record<string, unknown> | undefined,
  jobs: [] as Record<string, unknown>[],
  writes: [] as { kind: "insert" | "update"; table: string; values: Record<string, unknown> }[],
  locks: [] as string[],
  sending: false,
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/invoices/service", () => ({ loadInvoiceLedger: mocks.loadInvoiceLedger }));
vi.mock("@/lib/db/kysely", () => {
  const selectFrom = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "where", "innerJoin"]) chain[method] = () => chain;
    chain.forUpdate = () => { mocks.locks.push(table); return chain; };
    chain.executeTakeFirst = async () => (table === "orders" ? mocks.job : table === "leads" ? mocks.lead
      : table === "order_quotations" && mocks.sending ? { id: "quotation-1" } : undefined);
    chain.execute = async () => (table === "orders" ? mocks.jobs : []);
    return chain;
  };
  const trx = {
    selectFrom,
    insertInto: (table: string) => ({
      values: (values: Record<string, unknown>) => ({
        execute: async () => { mocks.writes.push({ kind: "insert", table, values }); return []; },
      }),
    }),
    updateTable: (table: string) => {
      let values: Record<string, unknown> = {};
      const chain = {
        set: (next: Record<string, unknown>) => { values = next; return chain; },
        where: () => chain,
        execute: async () => { mocks.writes.push({ kind: "update", table, values }); return []; },
      };
      return chain;
    },
  };
  return { db: { selectFrom, transaction: () => ({ execute: (run: (tx: typeof trx) => unknown) => run(trx) }) } };
});

import {
  DECLINE_FORBIDDEN_MESSAGE,
  DECLINE_INVOICE_ADMIN_MESSAGE,
  DECLINE_INVOICE_VOID_REMINDER,
  DECLINE_LEDGER_PENDING_MESSAGE,
  DECLINE_NOT_A_QUOTE_MESSAGE,
  DECLINE_QUOTE_SENDING_MESSAGE,
  UNDECLINE_CLOSED_LEAD_MESSAGE,
  UNDECLINE_NOT_DECLINED_MESSAGE,
} from "@/lib/orders/decline";

import { declineQuote, getDeclineQuoteContext, undeclineQuote } from "./quote-decline";

// Phase 18 §C / M2: Decline is for the quote's own consultant or an admin;
// Un-decline is admin-only; ops never reach either. Each refusal is a result
// object, and the status note is written before the order update.

const ORDER = "00000000-0000-4000-8000-0000000000f1";
const LEAD = "00000000-0000-4000-8000-0000000000f2";
const OWNER = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";

const sentQuote = (over: Record<string, unknown> = {}) => ({
  id: ORDER, display_id: "DW-2026-0201", lead_id: LEAD, lead_cycle: 2, consultant_id: OWNER,
  current_status: "quotation_sent", stage: "quote", is_draft: false, declined_at: null, ...over,
});
const declinedQuote = (over: Record<string, unknown> = {}) =>
  sentQuote({ stage: "declined", declined_at: new Date("2026-12-10T02:00:00Z"), ...over });
const idleLedger = { invoice_id: null, invoice_state: null, payment_state: null, claim_token: null, legacy_unresolved: false };

function as(role: "consultant" | "ops" | "admin", userId = OWNER) {
  mocks.role = role;
  mocks.userId = userId;
}

beforeEach(() => {
  vi.clearAllMocks();
  as("consultant");
  mocks.requireRole.mockImplementation(async (roles: string[]) => {
    if (!roles.includes(mocks.role)) throw new Error("Forbidden");
    return { user: { id: mocks.userId }, profile: { role: mocks.role } };
  });
  mocks.loadInvoiceLedger.mockResolvedValue(idleLedger);
  mocks.job = sentQuote();
  mocks.lead = { id: LEAD, funnel_stage: "Decision Pending", cycle: 2, is_archived: false, merged_into_lead_id: null };
  mocks.jobs = [sentQuote()];
  mocks.writes = [];
  mocks.locks = [];
  mocks.sending = false;
});

const decline = (over: Record<string, unknown> = {}) =>
  declineQuote({ order_id: ORDER, reason: "Price / Budget", note: "Went with a cheaper quote", ...over });

describe("declineQuote", () => {
  it("lets the owning consultant decline a sent quote, writing the note before the order", async () => {
    await expect(decline()).resolves.toEqual({ ok: true });
    expect(mocks.writes.map((write) => `${write.kind}:${write.table}`)).toEqual(["insert:order_status_events", "update:orders"]);
    expect(mocks.writes[0].values).toMatchObject({
      order_id: ORDER, status: "quotation_sent", created_by: OWNER,
      note: "[QUOTE DECLINED] Price / Budget — Went with a cheaper quote",
    });
    expect(mocks.writes[1].values).toMatchObject({
      declined_by: OWNER, declined_reason: "Price / Budget", declined_note: "Went with a cheaper quote",
    });
    expect(mocks.writes[1].values.declined_at).toBeInstanceOf(Date);
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${LEAD}`);
  });

  it("E-S5: locks the job before its lead, like every other job writer", async () => {
    await expect(decline()).resolves.toEqual({ ok: true });
    expect(mocks.locks.slice(0, 2)).toEqual(["orders", "leads"]);
  });

  it("E-S4: refuses while the quotation is being sent, with no writes", async () => {
    mocks.sending = true;
    await expect(decline()).resolves.toEqual({ ok: false, error: DECLINE_QUOTE_SENDING_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });

  it("refuses a consultant who does not own the quote, with no writes", async () => {
    as("consultant", OTHER);
    await expect(decline()).resolves.toEqual({ ok: false, error: DECLINE_FORBIDDEN_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });

  it("lets an admin decline any consultant's quote", async () => {
    as("admin", OTHER);
    await expect(decline({ note: "" })).resolves.toEqual({ ok: true });
    expect(mocks.writes[0].values.note).toBe("[QUOTE DECLINED] Price / Budget");
    expect(mocks.writes[1].values).toMatchObject({ declined_by: OTHER, declined_note: null });
  });

  it("refuses ops through the role guard", async () => {
    as("ops");
    await expect(decline()).rejects.toThrow("Forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
    expect(mocks.writes).toEqual([]);
  });

  it.each([
    ["a draft", { is_draft: true, current_status: "order_recorded" }, "Quote not found"],
    ["an order", { stage: "order", current_status: "deposit_received" }, DECLINE_NOT_A_QUOTE_MESSAGE],
    ["an already declined quote", { stage: "declined", declined_at: new Date() }, "This quote is already declined."],
  ])("refuses %s", async (_label, over, error) => {
    mocks.job = sentQuote(over);
    await expect(decline()).resolves.toEqual({ ok: false, error });
    expect(mocks.writes).toEqual([]);
  });

  it("requires a closure reason", async () => {
    await expect(decline({ reason: "" })).resolves.toEqual({ ok: false, error: "Select a reason" });
    expect(mocks.requireRole).toHaveBeenCalled();
  });

  it.each([
    ["an invoice being recorded", { invoice_state: "pending" }],
    ["an uncertain payment", { payment_state: "uncertain" }],
    ["a held claim", { claim_token: "claim-1" }],
    ["an unresolved legacy entry", { legacy_unresolved: true }],
  ])("refuses while the ledger has %s, even for an admin", async (_label, over) => {
    as("admin");
    mocks.loadInvoiceLedger.mockResolvedValue({ ...idleLedger, ...over });
    await expect(decline()).resolves.toEqual({ ok: false, error: DECLINE_LEDGER_PENDING_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });

  it("sends an invoiced quote to an admin, who may decline it", async () => {
    mocks.loadInvoiceLedger.mockResolvedValue({ ...idleLedger, invoice_id: "inv-1", invoice_state: "linked" });
    await expect(decline()).resolves.toEqual({ ok: false, error: DECLINE_INVOICE_ADMIN_MESSAGE });
    expect(mocks.writes).toEqual([]);
    as("admin");
    await expect(decline()).resolves.toEqual({ ok: true });
    expect(mocks.loadInvoiceLedger).toHaveBeenLastCalledWith(ORDER, expect.anything(), true);
  });
});

describe("undeclineQuote", () => {
  beforeEach(() => {
    as("admin");
    mocks.job = declinedQuote();
    mocks.lead = { id: LEAD, funnel_stage: "Lost", cycle: 2, is_archived: false, merged_into_lead_id: null };
  });

  it("E-S5: locks the job before its lead", async () => {
    await expect(undeclineQuote({ order_id: ORDER })).resolves.toEqual({ ok: true });
    expect(mocks.locks.slice(0, 2)).toEqual(["orders", "leads"]);
  });

  it("is admin-only: the owning consultant is refused", async () => {
    as("consultant");
    await expect(undeclineQuote({ order_id: ORDER })).rejects.toThrow("Forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expect(mocks.writes).toEqual([]);
  });

  it("clears the decline in the current enquiry, writing the note first", async () => {
    await expect(undeclineQuote({ order_id: ORDER, note: "Customer came back" })).resolves.toEqual({ ok: true });
    expect(mocks.writes.map((write) => `${write.kind}:${write.table}`)).toEqual(["insert:order_status_events", "update:orders"]);
    expect(mocks.writes[0].values).toMatchObject({ note: "[QUOTE UN-DECLINED] Customer came back", created_by: OWNER });
    expect(mocks.writes[1].values).toMatchObject({ declined_at: null, declined_by: null, declined_reason: null, declined_note: null });
    expect(mocks.writes[1].values).not.toHaveProperty("lead_cycle");
  });

  it("carries an earlier-enquiry quote into the open lead's current enquiry", async () => {
    mocks.job = declinedQuote({ lead_cycle: 1 });
    mocks.lead = { ...mocks.lead!, funnel_stage: "Qualify Lead", cycle: 2 };
    await expect(undeclineQuote({ order_id: ORDER })).resolves.toEqual({ ok: true });
    expect(mocks.writes[0].values.note).toBe("[QUOTE UN-DECLINED]");
    expect(mocks.writes[1].values).toMatchObject({ lead_cycle: 2 });
  });

  it.each(["Won", "Lost", "Not Qualified"])("refuses an earlier-enquiry quote while the lead is %s", async (stage) => {
    mocks.job = declinedQuote({ lead_cycle: 1 });
    mocks.lead = { ...mocks.lead!, funnel_stage: stage, cycle: 2 };
    await expect(undeclineQuote({ order_id: ORDER })).resolves.toEqual({ ok: false, error: UNDECLINE_CLOSED_LEAD_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });

  it("refuses a quote that is not declined", async () => {
    mocks.job = sentQuote();
    await expect(undeclineQuote({ order_id: ORDER })).resolves.toEqual({ ok: false, error: UNDECLINE_NOT_DECLINED_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });
});

describe("getDeclineQuoteContext", () => {
  it("shows the consequence and no refusal for the owner", async () => {
    await expect(getDeclineQuoteContext({ order_id: ORDER })).resolves.toEqual({
      ok: true,
      job: { id: ORDER, displayId: "DW-2026-0201", declined: false },
      consequence: "The lead will be marked Lost.",
      invoiceReminder: null,
      refusal: null,
    });
  });

  it("reports the ownership refusal to another consultant", async () => {
    as("consultant", OTHER);
    await expect(getDeclineQuoteContext({ order_id: ORDER })).resolves.toMatchObject({ ok: true, refusal: DECLINE_FORBIDDEN_MESSAGE });
  });

  it("reminds an admin to void a linked invoice in Zoho", async () => {
    as("admin");
    mocks.loadInvoiceLedger.mockResolvedValue({ ...idleLedger, invoice_id: "inv-1", invoice_state: "linked" });
    await expect(getDeclineQuoteContext({ order_id: ORDER })).resolves.toMatchObject({
      ok: true, refusal: null, invoiceReminder: DECLINE_INVOICE_VOID_REMINDER,
    });
  });

  it("tells a consultant that only an admin can un-decline", async () => {
    mocks.job = declinedQuote();
    await expect(getDeclineQuoteContext({ order_id: ORDER })).resolves.toMatchObject({
      ok: true, job: { declined: true }, refusal: "Only an admin can un-decline a quote.",
    });
  });

  it("treats a draft as not found", async () => {
    mocks.job = sentQuote({ is_draft: true });
    await expect(getDeclineQuoteContext({ order_id: ORDER })).resolves.toEqual({ ok: false, error: "Quote not found" });
  });
});
