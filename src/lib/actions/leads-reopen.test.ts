import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  transaction: vi.fn(),
  loadInvoiceLedger: vi.fn(),
  lead: undefined as Record<string, unknown> | undefined,
  owner: undefined as { id: string; full_name?: string } | undefined,
  jobs: [] as Record<string, unknown>[],
  writes: [] as { kind: "insert" | "update"; table: string; values: Record<string, unknown> }[],
  locks: [] as string[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn(), unsyncAppointment: vi.fn() }));
vi.mock("@/lib/customers/confirm-link", () => ({
  executeConfirmedCustomerLink: vi.fn(),
  canActorLinkCustomers: vi.fn(async () => true),
  linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })),
}));
vi.mock("@/lib/invoices/service", () => ({ loadInvoiceLedger: mocks.loadInvoiceLedger }));
vi.mock("@/lib/db/kysely", () => {
  const selectFrom = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "selectAll", "innerJoin", "orderBy", "limit", "where"]) chain[method] = () => chain;
    chain.forUpdate = () => { mocks.locks.push(table); return chain; };
    chain.executeTakeFirst = async () => (table === "leads" ? mocks.lead : table === "profiles" ? mocks.owner : undefined);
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
  mocks.transaction.mockImplementation(() => ({ execute: (run: (tx: typeof trx) => unknown) => run(trx) }));
  return { db: { selectFrom, transaction: mocks.transaction } };
});

import { REOPEN_CHOICE_MISSING_MESSAGE, REOPEN_NOT_CLOSED_MESSAGE, REOPEN_STALE_MESSAGE } from "@/lib/leads/reopen";

import { reopenLead } from "./leads";

// Phase 18 §B Reopen: one transaction, statement order per spec — the lead
// first (cycle + 1, Qualify Lead), then the `reopened` event, then declines,
// carries and bring-backs, each status note before its order UPDATE.

const LEAD = "00000000-0000-4000-8000-0000000000a1";
const ACTOR = "00000000-0000-4000-8000-0000000000d1";
const OWNER = "00000000-0000-4000-8000-0000000000d2";
const UPDATED = new Date("2026-12-10T02:00:00Z");
const job = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000010${n}`, display_id: `DW-2026-010${n}`, stage: "quote",
  current_status: "quotation_sent", created_at: new Date(`2026-12-0${n}T02:00:00Z`), lead_cycle: 1, is_draft: false,
  consultant_id: ACTOR, declined_at: null, declined_reason: null, price_quoted_cents: 100_000, ...over,
});
const input = (over: Record<string, unknown> = {}) => ({
  lead_id: LEAD, expected_updated_at: UPDATED.toISOString(), source: "Referral", owner_id: OWNER, note: "Customer called back",
  live_quotes: [], bring_back: [], ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: ACTOR }, profile: { role: "consultant" } });
  mocks.loadInvoiceLedger.mockResolvedValue(null);
  mocks.lead = {
    id: LEAD, funnel_stage: "Lost", lead_status: "Closed – Lost", is_archived: false, merged_into_lead_id: null, cycle: 1, updated_at: UPDATED,
    closure_reason: "Competitor", source: "Facebook", owner_id: OWNER, assigned_consultant_id: OWNER,
  };
  mocks.owner = { id: OWNER, full_name: "Fixture Owner" };
  mocks.jobs = [];
  mocks.writes = [];
  mocks.locks = [];
});

describe("reopenLead", () => {
  it("is limited to consultants and admins (ops is refused by requireRole)", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("Forbidden"));
    await expect(reopenLead(input())).rejects.toThrow("Forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
    expect(mocks.writes).toEqual([]);
  });

  it("writes in spec order: lead, reopened event, declines, carries, bring-backs", async () => {
    mocks.jobs = [job(1), job(2), job(3, { stage: "declined", declined_at: new Date("2026-12-05T02:00:00Z"), declined_reason: "Competitor" })];
    const result = await reopenLead(input({
      live_quotes: [
        { order_id: job(1).id, choice: "decline", reason: "Price / Budget" },
        { order_id: job(2).id, choice: "carry" },
      ],
      bring_back: [job(3).id],
    }));
    expect(result).toEqual({ ok: true, consequence: "Moves to Decision Pending — follows DW-2026-0103." });
    expect(mocks.writes.map((write) => `${write.kind} ${write.table}`)).toEqual([
      "update leads",
      "insert lead_stage_events",
      "insert order_status_events", "update orders", // decline job 1
      "insert order_status_events", "update orders", // carry job 2
      "insert order_status_events", "update orders", // bring back job 3
    ]);
    expect(mocks.writes[0].values).toMatchObject({
      cycle: 2, funnel_stage: "Qualify Lead", closure_reason: null, last_outcome: null,
      source: "Referral", owner_id: OWNER, assigned_consultant_id: OWNER,
    });
    expect(mocks.writes[1].values).toMatchObject({
      lead_id: LEAD, cycle: 2, kind: "reopened", from_stage: "Lost", to_stage: "Lost", changed_by: ACTOR,
      // PM 3: the prior closure reason, source and owner survive in the note.
      note: "Source: Referral. Customer called back. Previous enquiry: final stage Lost (Competitor), source Facebook, owner Fixture Owner.",
    });
    expect(mocks.writes[2].values.note).toBe("[QUOTE DECLINED] Price / Budget — Declined when the lead was reopened");
    expect(mocks.writes[3].values).toMatchObject({ declined_reason: "Price / Budget", declined_by: ACTOR });
    expect(mocks.writes[3].values).not.toHaveProperty("lead_cycle");
    expect(mocks.writes[4].values.note).toContain("[QUOTE CARRIED]");
    expect(mocks.writes[5].values).toMatchObject({ lead_cycle: 2 });
    expect(mocks.writes[7].values).toMatchObject({ declined_at: null, declined_reason: null, lead_cycle: 2 });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/orders");
  });

  it("E-S5: locks the lead's jobs before the lead", async () => {
    mocks.jobs = [job(1)];
    await reopenLead(input({ live_quotes: [{ order_id: job(1).id, choice: "carry" }] }));
    expect(mocks.locks.slice(0, 2)).toEqual(["orders", "leads"]);
  });

  it("refuses an Unresponsive lead (it is open) without writing", async () => {
    mocks.lead = { ...mocks.lead, funnel_stage: "Decision Pending", lead_status: "Unresponsive" };
    expect(await reopenLead(input())).toEqual({ ok: false, error: REOPEN_NOT_CLOSED_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });

  it("refuses when a live quote has no Carry / Decline choice", async () => {
    mocks.jobs = [job(1)];
    expect(await reopenLead(input())).toEqual({ ok: false, error: REOPEN_CHOICE_MISSING_MESSAGE, missing: [job(1).id] });
    expect(mocks.writes).toEqual([]);
  });

  it("refuses a stale dialog", async () => {
    expect(await reopenLead(input({ expected_updated_at: "2026-12-01T00:00:00Z" }))).toEqual({ ok: false, error: REOPEN_STALE_MESSAGE });
    expect(mocks.writes).toEqual([]);
  });

  it("lets a consultant decline only their own quotes", async () => {
    mocks.jobs = [job(1, { consultant_id: "00000000-0000-4000-8000-0000000000ff" })];
    const result = await reopenLead(input({ live_quotes: [{ order_id: job(1).id, choice: "decline", reason: "Competitor" }] }));
    expect(result).toMatchObject({ ok: false });
    expect(mocks.writes).toEqual([]);
  });

  it("refuses an inactive owner", async () => {
    mocks.owner = undefined;
    expect(await reopenLead(input())).toEqual({ ok: false, error: "Select an active owner." });
  });
});
