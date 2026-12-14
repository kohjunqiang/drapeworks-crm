import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(), transaction: vi.fn(), unsyncAppointment: vi.fn(),
  deriveRecommendations: vi.fn(),
  lead: undefined as Record<string, unknown> | undefined,
  jobs: [] as Record<string, unknown>[],
  anyJob: undefined as { id: string } | undefined,
  mergedLoser: undefined as { id: string } | undefined,
  writes: [] as { kind: "insert" | "update"; table: string; values: Record<string, unknown> }[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn(), unsyncAppointment: mocks.unsyncAppointment }));
vi.mock("@/lib/customers/confirm-link", () => ({
  executeConfirmedCustomerLink: vi.fn(),
  canActorLinkCustomers: vi.fn(async () => true),
  linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })),
}));
vi.mock("@/lib/leads/funnel-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/leads/funnel-engine")>();
  mocks.deriveRecommendations.mockImplementation(actual.deriveRecommendations);
  return { ...actual, deriveRecommendations: mocks.deriveRecommendations };
});
// Phase 18 §E: the engine's quote inputs come from the quote store (raw SQL
// this fake cannot run); these guards are about the lead's live jobs.
vi.mock("@/lib/leads/current-quotes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/leads/current-quotes")>()),
  loadQuoteValidDaysDefault: async () => 7,
  leadCurrentQuotes: async () => [],
}));
vi.mock("@/lib/db/kysely", () => {
  const selectFrom = (table: string) => {
    const wheres: string[] = [];
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "selectAll", "innerJoin", "forUpdate", "orderBy", "limit"]) chain[method] = () => chain;
    chain.where = (column: unknown) => { if (typeof column === "string") wheres.push(column); return chain; };
    const first = () => {
      if (table === "leads") return wheres.includes("merged_into_lead_id") ? mocks.mergedLoser : mocks.lead;
      if (table === "orders") return mocks.anyJob;
      return undefined;
    };
    chain.executeTakeFirst = async () => first();
    chain.executeTakeFirstOrThrow = async () => {
      const row = first();
      if (!row) throw new Error("no result");
      return row;
    };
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

import { ASK_ADMIN_FOR_DEPOSIT, DELETE_LEAD_HAS_JOBS, DELETE_LEAD_HAS_MERGED, DELETE_LEAD_MERGED_AWAY } from "@/lib/leads/job-band";

import { acceptRecommendation, deleteLead } from "./leads";

// Phase 18 §D / E9: what a lead's live job changes about Accept and Delete.

const LEAD = "00000000-0000-4000-8000-0000000000a1";
const ACTOR = "00000000-0000-4000-8000-0000000000d1";
const quote = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000010${n}`, display_id: `DW-2026-010${n}`,
  stage: "quote", current_status: "quotation_sent", created_at: new Date(`2026-12-0${n}T02:00:00Z`), ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: ACTOR }, profile: { role: "admin" } });
  mocks.lead = {
    id: LEAD, funnel_stage: "Decision Pending", last_outcome: "Customer Declined", next_action_date: null,
    move_in_date: null, quotation_sent_at: null, quote_valid_days: 7, unanswered_followups: 0,
    assigned_consultant_id: ACTOR, owner_id: ACTOR, dismissed_recommendations: [],
  };
  mocks.jobs = [];
  mocks.anyJob = undefined;
  mocks.mergedLoser = undefined;
  mocks.writes = [];
});

describe("acceptRecommendation while a job is live", () => {
  it("sends a customer-declined Accept to the one live quote's Decline dialog", async () => {
    mocks.jobs = [quote(1)];
    await expect(acceptRecommendation({ lead_id: LEAD, code: "customer-declined", closure_reason: "Price / Budget" })).resolves.toEqual({
      ok: false,
      error: "This lead follows quote DW-2026-0101. Decline the quote to mark it lost.",
      declineQuotes: [{ id: quote(1).id, displayId: "DW-2026-0101" }],
    });
    expect(mocks.writes).toEqual([]);
  });

  it("asks which quote the customer declined when several are live", async () => {
    mocks.jobs = [quote(1), quote(2, { current_status: "order_recorded" }), quote(3, { stage: "declined" })];
    const result = await acceptRecommendation({ lead_id: LEAD, code: "customer-declined" });
    expect(result).toMatchObject({
      ok: false,
      error: "This lead follows several quotes. Choose which quote the customer declined.",
      declineQuotes: [{ displayId: "DW-2026-0101" }, { displayId: "DW-2026-0102" }],
    });
    expect(mocks.writes).toEqual([]);
  });

  it("keeps a lead that follows an order Won instead of offering a decline", async () => {
    mocks.jobs = [quote(1), quote(2, { stage: "order", current_status: "deposit_received" })];
    await expect(acceptRecommendation({ lead_id: LEAD, code: "customer-declined", closure_reason: "Price / Budget" })).resolves.toMatchObject({
      ok: false, error: "This lead follows order DW-2026-0102 and stays Won.",
    });
    expect(mocks.writes).toEqual([]);
  });

  it("answers a customer-confirmed Accept with the admin deposit step", async () => {
    mocks.jobs = [quote(1)];
    mocks.deriveRecommendations.mockReturnValueOnce([
      { code: "customer-confirmed", message: "Move this lead to Won", suggestedStage: "Won", clearsOutcome: false },
    ]);
    await expect(acceptRecommendation({ lead_id: LEAD, code: "customer-confirmed" })).resolves.toEqual({ ok: false, error: ASK_ADMIN_FOR_DEPOSIT });
    expect(mocks.writes).toEqual([]);
  });

  it("still accepts a declined customer with no live job", async () => {
    mocks.jobs = [quote(1, { stage: "declined" })];
    await expect(acceptRecommendation({ lead_id: LEAD, code: "customer-declined", closure_reason: "Price / Budget" })).resolves.toEqual({ ok: true });
    expect(mocks.writes.find((write) => write.table === "leads")?.values).toMatchObject({ funnel_stage: "Lost", closure_reason: "Price / Budget" });
    expect(mocks.writes.some((write) => write.table === "lead_stage_events")).toBe(true);
  });
});

describe("deleteLead refusals (E9)", () => {
  beforeEach(() => {
    mocks.lead = { id: LEAD };
  });

  it("refuses a lead with any quote or order, before archiving it", async () => {
    mocks.anyJob = { id: quote(1).id };
    await expect(deleteLead(LEAD)).resolves.toEqual({ ok: false, error: DELETE_LEAD_HAS_JOBS });
    expect(mocks.writes).toEqual([]);
    expect(mocks.unsyncAppointment).not.toHaveBeenCalled();
  });

  it("refuses a survivor that holds merged leads' history", async () => {
    mocks.mergedLoser = { id: "00000000-0000-4000-8000-0000000000a9" };
    await expect(deleteLead(LEAD)).resolves.toEqual({ ok: false, error: DELETE_LEAD_HAS_MERGED });
    expect(mocks.writes).toEqual([]);
  });

  it("E-N2: refuses a lead merged into another (the survivor's earlier-enquiry history)", async () => {
    mocks.lead = { id: LEAD, merged_into_lead_id: "00000000-0000-4000-8000-0000000000b9" };
    await expect(deleteLead(LEAD)).resolves.toEqual({ ok: false, error: DELETE_LEAD_MERGED_AWAY });
    expect(mocks.writes).toEqual([]);
    expect(mocks.unsyncAppointment).not.toHaveBeenCalled();
  });

  it("stays admin-only", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("Forbidden"));
    await expect(deleteLead(LEAD)).rejects.toThrow("Forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
  });
});
