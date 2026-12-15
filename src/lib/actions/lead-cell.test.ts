import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RawBuilder } from "kysely";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  transaction: vi.fn(),
  selectFrom: vi.fn(),
  readFromDatabase: vi.fn(),
  selectWhere: vi.fn(),
  lockLead: vi.fn(),
  lockOwner: vi.fn(),
  updateTable: vi.fn(),
  updateWhere: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  insertInto: vi.fn(),
  event: vi.fn(),
  loadInvoiceFlags: vi.fn(),
  canOfferDecline: vi.fn(),
  lead: undefined as Record<string, unknown> | undefined,
  owner: undefined as Record<string, unknown> | undefined,
  jobs: [] as Record<string, unknown>[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction, selectFrom: mocks.readFromDatabase } }));
vi.mock("@/lib/orders/extend", () => ({ loadInvoiceFlags: mocks.loadInvoiceFlags, canOfferDecline: mocks.canOfferDecline }));

import { saveLeadCell } from "./lead-cell";
import { leadCellSaveSchema } from "@/lib/validation/lead-cell";

const id = "00000000-0000-4000-8000-00000000000a";
const actor = "00000000-0000-4000-8000-00000000000b";
const assignee = "00000000-0000-4000-8000-00000000000c";
const quoteId = "00000000-0000-4000-8000-00000000000d";
const version = "2026-12-15 09:01:02.123456+08";
const finalVersion = "2026-12-15 09:01:02.123478+08";
const input = (operation: unknown, expected_updated_at = version) => ({ lead_id: id, expected_updated_at, operation });

const quote = {
  id: quoteId, stage: "quote", current_status: "quotation_sent", created_at: new Date("2026-12-12T00:00:00Z"),
  display_id: "DW-2026-1001", consultant_id: actor, is_draft: false, declined_at: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.lead = {
    id, name: "Test lead", lead_ref: "L-01", funnel_stage: "Qualify Lead",
    closure_reason: null, next_action_date_text: null, last_outcome: "Awaiting Customer",
    action_detail: null, dismissed_recommendations: ["dismissed"], assigned_consultant_id: null, owner_id: actor,
    updated_at: version,
  };
  mocks.owner = { id: assignee };
  mocks.jobs = [];
  mocks.requireRole.mockResolvedValue({ user: { id: actor }, profile: { role: "consultant" } });
  mocks.transaction.mockReturnValue({ execute: (callback: (trx: unknown) => Promise<unknown>) =>
    callback({ selectFrom: mocks.selectFrom, updateTable: mocks.updateTable, insertInto: mocks.insertInto }),
  });
  mocks.selectFrom.mockImplementation((table: string) => {
    let versionOnly = false;
    const query = {
      innerJoin: vi.fn().mockReturnThis(),
      select: vi.fn((columns: unknown) => {
        if (table === "leads" && !Array.isArray(columns)) versionOnly = true;
        return query;
      }),
      where: (...args: unknown[]) => { mocks.selectWhere(table, ...args); return query; },
      forUpdate: (...args: unknown[]) => { mocks.lockLead(...args); return query; },
      forShare: () => { mocks.lockOwner(); return query; },
      execute: async () => mocks.jobs,
      executeTakeFirst: async () => table === "profiles" ? mocks.owner : versionOnly ? { updated_at: finalVersion } : mocks.lead,
    };
    return query;
  });
  mocks.readFromDatabase.mockImplementation((table: string) => ({
    innerJoin: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    execute: async () => mocks.jobs,
    executeTakeFirst: async () => table === "leads" ? mocks.lead : undefined,
  }));
  mocks.update.mockResolvedValue({ id });
  mocks.updateTable.mockImplementation(() => {
    const query = {
      set: (value: unknown) => { mocks.set(value); return query; },
      where: (...args: unknown[]) => { mocks.updateWhere(...args); return query; },
      returning: () => query,
      executeTakeFirst: mocks.update,
    };
    return query;
  });
  mocks.insertInto.mockImplementation(() => ({
    values: (event: unknown) => { mocks.event(event); return { execute: async () => [] }; },
  }));
  mocks.loadInvoiceFlags.mockResolvedValue(new Map());
  mocks.canOfferDecline.mockReturnValue(true);
});

describe("lead cell input", () => {
  it("accepts an exact Postgres version and calendar date without coercion", () => {
    expect(leadCellSaveSchema.parse(input({ kind: "next_action_date", next_action_date: "2028-02-29" })).expected_updated_at).toBe(version);
  });

  it.each([
    "2026-12-15T09:01:02.123Z", "2026-02-30 09:01:02+08", "2026-12-15 24:01:02+08",
    "2026-12-15 09:01:02.1234567+08", "2026-12-15 09:01:02 +08", "not a date",
  ])("rejects invalid expected_updated_at %s before opening a transaction", async bad => {
    expect(await saveLeadCell(input({ kind: "outcome", last_outcome: null }, bad))).toMatchObject({ ok: false, code: "validation" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "stage", funnel_stage: "Won" },
    { kind: "stage", funnel_stage: "Lost" },
    { kind: "stage", funnel_stage: "Qualify Lead", closure_reason: "Competitor" },
    { kind: "outcome", last_outcome: "Customer Replied", next_action_date: "2026-12-15" },
    { kind: "next_action_date", next_action_date: "2026-04-31" },
    { kind: "owner", owner_id: null },
  ])("rejects disallowed operation %j", operation => {
    expect(leadCellSaveSchema.safeParse(input(operation)).success).toBe(false);
  });
});

describe("saveLeadCell", () => {
  it("denies ops before parsing or reading any lead", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("not found"));
    expect(await saveLeadCell({})).toMatchObject({ ok: false, code: "forbidden" });
    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("selects only a live lead and reports an absent, archived or merged lead as unavailable", async () => {
    mocks.lead = undefined;
    expect(await saveLeadCell(input({ kind: "outcome", last_outcome: "Customer Replied" }))).toMatchObject({ ok: false, code: "unavailable" });
    expect(mocks.lockLead).toHaveBeenCalledWith("leads");
    const liveFilter = mocks.selectWhere.mock.calls.find(([table, condition]) => table === "leads" && typeof condition === "object");
    const predicate = liveFilter?.[1] as RawBuilder<boolean>;
    expect(JSON.stringify(predicate.toOperationNode())).toContain("is_archived");
    expect(JSON.stringify(predicate.toOperationNode())).toContain("merged_into_lead_id");
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it.each(["Won", "Lost", "Not Qualified"])("protects a lead in the %s stage from inline writes", async funnel_stage => {
    mocks.lead = { ...mocks.lead, funnel_stage };
    expect(await saveLeadCell(input({ kind: "next_action_date", next_action_date: "2026-12-17" }))).toMatchObject({ ok: false, code: "closed" });
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("rejects a different microsecond of the same millisecond under lock", async () => {
    expect(await saveLeadCell(input({ kind: "outcome", last_outcome: "No Response" }, "2026-12-15 09:01:02.123457+08")))
      .toMatchObject({ ok: false, code: "conflict", updated_at: version });
    expect(mocks.lockLead).toHaveBeenCalledWith("leads");
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("corrects only the outcome and its recommendation dismissals without any contact", async () => {
    const result = await saveLeadCell(input({ kind: "outcome", last_outcome: "Customer Replied" }));
    expect(result).toEqual({ ok: true, status: "updated", lead_id: id, updated_at: finalVersion });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({
      last_outcome: "Customer Replied", dismissed_recommendations: [], updated_at: expect.anything(),
    });
    const guard = mocks.updateWhere.mock.calls[1][0] as RawBuilder<boolean>;
    expect(guard.toOperationNode()).toMatchObject({ sqlFragments: ["updated_at::text = ", ""], parameters: [{ value: version }] });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/leads");
  });

  it("does not write or revalidate an unchanged field", async () => {
    expect(await saveLeadCell(input({ kind: "outcome", last_outcome: "Awaiting Customer" })))
      .toEqual({ ok: true, status: "unchanged", lead_id: id, updated_at: version });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("clears the next action date independently of other fields", async () => {
    mocks.lead = { ...mocks.lead, next_action_date_text: "2026-12-16" };
    expect(await saveLeadCell(input({ kind: "next_action_date", next_action_date: null }))).toMatchObject({ ok: true, status: "updated" });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ next_action_date: null, updated_at: expect.anything() });
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("checks and locks the active assignee role, then writes both assignment columns", async () => {
    expect(await saveLeadCell(input({ kind: "owner", owner_id: assignee }))).toMatchObject({ ok: true });
    expect(mocks.selectWhere).toHaveBeenCalledWith("profiles", "is_active", "=", true);
    expect(mocks.selectWhere).toHaveBeenCalledWith("profiles", "role", "in", ["consultant", "admin"]);
    expect(mocks.lockOwner).toHaveBeenCalledOnce();
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ owner_id: assignee, assigned_consultant_id: assignee, updated_at: expect.anything() });
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("refuses an inactive, missing or nonassignable profile", async () => {
    mocks.owner = undefined;
    expect(await saveLeadCell(input({ kind: "owner", owner_id: assignee }))).toMatchObject({ ok: false, code: "owner" });
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("closes with an attributed stage event, clears the date, and preserves an existing remark", async () => {
    mocks.lead = { ...mocks.lead, next_action_date_text: "2026-12-16", action_detail: "Existing remark" };
    expect(await saveLeadCell(input({ kind: "stage", funnel_stage: "Lost", closure_reason: "Competitor", action_detail: "New remark" }))).toMatchObject({ ok: true });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({
      funnel_stage: "Lost", closure_reason: "Competitor", next_action_date: null, dismissed_recommendations: [], updated_at: expect.anything(),
    });
    expect(mocks.insertInto.mock.calls).toEqual([["lead_stage_events"]]);
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ from_stage: "Qualify Lead", to_stage: "Lost", changed_by: actor }));
  });

  it("fills an empty remark on closure when explicitly provided", async () => {
    expect(await saveLeadCell(input({ kind: "stage", funnel_stage: "Not Qualified", closure_reason: "Outside Scope", action_detail: "Outside coverage" }))).toMatchObject({ ok: true });
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ action_detail: "Outside coverage" }));
  });

  it("allows Collect Deposit with a live sent quote and reports quote recovery for Lost", async () => {
    mocks.lead = { ...mocks.lead, funnel_stage: "Decision Pending" };
    mocks.jobs = [quote];
    expect(await saveLeadCell(input({ kind: "stage", funnel_stage: "Collect Deposit" }))).toMatchObject({ ok: true });
    expect(await saveLeadCell(input({ kind: "stage", funnel_stage: "Lost", closure_reason: "Competitor" }))).toMatchObject({
      ok: false, code: "stage_locked", error: expect.stringContaining(quote.display_id),
      job: { id: quoteId, display_id: quote.display_id, kind: "quote", can_decline: true },
    });
    expect(mocks.canOfferDecline).toHaveBeenCalledWith("consultant", actor, quote, undefined);
    expect(mocks.updateTable).toHaveBeenCalledOnce();
  });

  it("maps a quote added during a stage update to a structured refusal and writes no stage event", async () => {
    mocks.update.mockImplementationOnce(async () => {
      mocks.jobs = [quote];
      throw Object.assign(new Error("lead_stage_owned_by_job"), { code: "P18BG" });
    });
    mocks.canOfferDecline.mockReturnValue(false);
    expect(await saveLeadCell(input({ kind: "stage", funnel_stage: "Lost", closure_reason: "Competitor" }))).toMatchObject({
      ok: false, code: "stage_locked", error: expect.stringContaining(quote.display_id),
      job: { id: quoteId, kind: "quote", can_decline: false },
    });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});
