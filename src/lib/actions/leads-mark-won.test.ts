import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(), transaction: vi.fn(),
  selectFrom: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({
  db: { transaction: mocks.transaction, selectFrom: mocks.selectFrom },
}));
vi.mock("@/lib/customers/confirm-link", () => ({
  executeConfirmedCustomerLink: vi.fn(),
  canActorLinkCustomers: vi.fn(async () => true),
  linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })),
}));

import { getMarkAsWonContext, markLeadAsWon } from "./leads";

// Phase 18 (C2): manual Won survives only for a deal closed outside the CRM.
// It never links or touches an order, and it is refused while the lead's
// current enquiry has a live job (the lead becomes Won when an admin records
// that quote's deposit).

const LEAD = "00000000-0000-4000-8000-0000000000a1";
const ACTOR = "00000000-0000-4000-8000-0000000000d1";
const JOB = "00000000-0000-4000-8000-0000000000c1";
const VERSION = "2026-11-10T10:00:00.123Z";

type Row = Record<string, unknown>;

function harness(state: { lead?: Row | null; jobs?: Row[] }) {
  const updates: { table: string; values: Row }[] = [];
  const inserts: { table: string; values: Row }[] = [];
  const builder = (table: string) => {
    const rows = table === "leads" ? (state.lead ? [state.lead] : []) : table === "orders" ? state.jobs ?? [] : [];
    const chain = {
      select: () => chain,
      selectAll: () => chain,
      where: () => chain,
      forUpdate: () => chain,
      innerJoin: () => chain,
      execute: async () => rows,
      executeTakeFirst: async () => rows[0],
    };
    return chain;
  };
  const trx = {
    selectFrom: (table: string) => builder(table),
    updateTable: (table: string) => {
      const chain = {
        set: (values: Row) => { updates.push({ table, values }); return chain; },
        where: () => chain,
        execute: async () => [],
      };
      return chain;
    },
    insertInto: (table: string) => ({
      values: (values: Row) => { inserts.push({ table, values }); return { execute: async () => [] }; },
    }),
  };
  mocks.selectFrom.mockImplementation((table: string) => builder(table));
  mocks.transaction.mockReturnValue({ execute: (callback: (tx: typeof trx) => unknown) => callback(trx) });
  return { updates, inserts };
}

const lead = (over: Row = {}) => ({
  id: LEAD, name: "Customer", lead_ref: "L-0001", funnel_stage: "Decision Pending",
  customer_id: null, is_archived: false, merged_into_lead_id: null,
  updated_at: new Date(VERSION), ...over,
});
const job = (stage: string, current_status: string) => ({
  id: JOB, display_id: "DW-2026-0101", stage, current_status, created_at: new Date("2026-11-01T00:00:00Z"),
});
const input = (over: Row = {}) => ({ lead_id: LEAD, expected_updated_at: VERSION, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: ACTOR }, profile: { role: "consultant" } });
});

describe("markLeadAsWon", () => {
  it("marks a job-less lead Won by hand and writes no order", async () => {
    const { updates, inserts } = harness({ lead: lead() });
    await expect(markLeadAsWon(input())).resolves.toEqual({ ok: true });
    expect(updates.map((entry) => entry.table)).toEqual(["leads"]);
    expect(updates[0].values).toMatchObject({ funnel_stage: "Won", last_outcome: "Customer Confirmed", closure_reason: null });
    expect(inserts.map((entry) => entry.table)).toEqual(["lead_stage_events", "lead_interactions"]);
    expect(inserts[0].values).toMatchObject({ lead_id: LEAD, from_stage: "Decision Pending", to_stage: "Won", changed_by: ACTOR, source: "user" });
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${LEAD}`);
  });

  it("refuses while a quote is live in the current enquiry, before writing", async () => {
    const { updates, inserts } = harness({ lead: lead(), jobs: [job("quote", "quotation_sent")] });
    await expect(markLeadAsWon(input())).resolves.toEqual({
      ok: false,
      error: "This lead follows quote DW-2026-0101. It becomes Won when an admin records the deposit.",
      job: { id: JOB, displayId: "DW-2026-0101", kind: "quote" },
    });
    expect(updates).toEqual([]);
    expect(inserts).toEqual([]);
  });

  it("allows manual Won when every current-cycle job is declined", async () => {
    const { updates } = harness({ lead: lead({ funnel_stage: "Lost" }), jobs: [job("declined", "quotation_sent")] });
    await expect(markLeadAsWon(input())).resolves.toEqual({ ok: true });
    expect(updates[0].values).toMatchObject({ funnel_stage: "Won" });
  });

  it("is idempotent: a lead already Won writes nothing", async () => {
    const { updates, inserts } = harness({ lead: lead({ funnel_stage: "Won" }) });
    await expect(markLeadAsWon(input())).resolves.toEqual({ ok: true });
    expect(updates).toEqual([]);
    expect(inserts).toEqual([]);
  });

  it.each([
    ["archived", { is_archived: true }],
    ["merged away", { merged_into_lead_id: "00000000-0000-4000-8000-0000000000a9" }],
  ])("refuses an %s lead", async (_label, over) => {
    const { updates } = harness({ lead: lead(over) });
    await expect(markLeadAsWon(input())).resolves.toEqual({ ok: false, error: "This lead is no longer available." });
    expect(updates).toEqual([]);
  });

  it("returns a reopen message for a stale version with no writes", async () => {
    const { updates } = harness({ lead: lead() });
    await expect(markLeadAsWon(input({ expected_updated_at: "2026-11-09T10:00:00.000Z" }))).resolves.toMatchObject({
      ok: false, error: expect.stringContaining("changed since you opened"),
    });
    expect(updates).toEqual([]);
  });

  it("no longer accepts an order to link", () => {
    harness({ lead: lead() });
    // Extra keys are stripped by the schema: the action never reads them.
    return expect(markLeadAsWon(input({ order_id: JOB }))).resolves.toEqual({ ok: true });
  });

  it("rejects ops and unauthenticated callers through the role guard", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("Forbidden"));
    await expect(markLeadAsWon(input())).rejects.toThrow("Forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
  });
});

describe("getMarkAsWonContext", () => {
  it("reports the refusal and the followed quote while a quote is live", async () => {
    harness({ lead: lead(), jobs: [job("quote", "quotation_sent")] });
    await expect(getMarkAsWonContext(LEAD)).resolves.toMatchObject({
      ok: true,
      refusal: "This lead follows quote DW-2026-0101. It becomes Won when an admin records the deposit.",
      followedJob: { id: JOB, displayId: "DW-2026-0101", kind: "quote" },
    });
  });

  it("offers manual Won with no live job", async () => {
    harness({ lead: lead() });
    await expect(getMarkAsWonContext(LEAD)).resolves.toMatchObject({ ok: true, refusal: null, followedJob: null });
  });
});
