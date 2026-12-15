import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RawBuilder } from "kysely";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), requireRole: vi.fn(), revalidatePath: vi.fn(), selectWhere: vi.fn(),
  lock: vi.fn(), updateWhere: vi.fn(), set: vi.fn(), insert: vi.fn(), commit: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/orders/extend", () => ({}));

import { saveLeadLog } from "./lead-log";
import { leadLogSaveSchema } from "@/lib/validation/lead-log";

const leadId = "00000000-0000-4000-8000-00000000001a";
const actor = "00000000-0000-4000-8000-00000000001b";
const contactId = "00000000-0000-4000-8000-00000000001c";
const initialVersion = "2026-12-15 09:02:00.123456+08";
const updatedVersion = "2026-12-15 09:02:00.123457+08";
const finalVersion = "2026-12-15 09:02:00.123458+08";
const keep = { kind: "keep" };
const standard = { lead_id: leadId, expected_updated_at: initialVersion, last_outcome: "No Response", date: keep };
const start = {
  id: leadId, funnel_stage: "Book Appointment", updated_at: initialVersion,
  last_outcome: "No Response", next_action_date_text: null, action_detail: "Existing remark", interaction_summary: "Existing summary",
};

let lead: typeof start | undefined;
let contacts: Record<string, unknown>[];
let failInsert: boolean;
let failCompareAndSet: boolean;

beforeEach(() => {
  vi.resetAllMocks();
  lead = { ...start };
  contacts = [];
  failInsert = false;
  failCompareAndSet = false;
  mocks.requireRole.mockResolvedValue({ user: { id: actor }, profile: { role: "consultant" } });
  let held = Promise.resolve();
  mocks.transaction.mockImplementation(() => ({
    execute: async (action: (trx: unknown) => Promise<unknown>) => {
      let unlock: (() => void) | undefined;
      let work: typeof start | undefined;
      let pendingContact: Record<string, unknown> | undefined;
      const selectFrom = () => {
        let locked = false;
        const query = {
          innerJoin: () => query,
          select: () => query,
          where: (...args: unknown[]) => { mocks.selectWhere(...args); return query; },
          forUpdate: (...args: unknown[]) => { mocks.lock(...args); locked = true; return query; },
          executeTakeFirst: async () => {
            if (!locked) return work;
            const previous = held;
            held = new Promise<void>(resolve => { unlock = resolve; });
            await previous;
            work = lead ? { ...lead } : undefined;
            return work;
          },
        };
        return query;
      };
      const updateTable = () => {
        let update: Record<string, unknown> = {};
        const query = {
          set: (fields: Record<string, unknown>) => { update = fields; mocks.set(fields); return query; },
          where: (...args: unknown[]) => { mocks.updateWhere(...args); return query; },
          returning: () => query,
          executeTakeFirst: async () => {
            if (!work || failCompareAndSet) return undefined;
            work = { ...work, ...update, updated_at: updatedVersion };
            return { id: leadId };
          },
        };
        return query;
      };
      const insertInto = (table: string) => {
        const query = {
          values: (values: Record<string, unknown>) => { mocks.insert(table, values); pendingContact = values; return query; },
          returning: () => query,
          executeTakeFirstOrThrow: async () => {
            if (failInsert) throw new Error("interaction insert failed");
            if (work) work = { ...work, updated_at: finalVersion };
            return { id: contactId };
          },
        };
        return query;
      };
      try {
        const result = await action({ selectFrom, updateTable, insertInto });
        if (pendingContact) {
          lead = work;
          contacts.push(pendingContact);
          mocks.commit();
        }
        return result;
      } finally {
        unlock?.();
      }
    },
  }));
});

describe("quick Log input", () => {
  it("requires an explicit keep or set date policy and preserves the precise version", () => {
    expect(leadLogSaveSchema.parse(standard)).toEqual(standard);
    expect(leadLogSaveSchema.parse({ ...standard, date: { kind: "set", next_action_date: "2026-12-17" } }).date)
      .toEqual({ kind: "set", next_action_date: "2026-12-17" });
  });

  it.each([
    { date: undefined },
    { date: { kind: "set", next_action_date: null } },
    { date: { kind: "keep", next_action_date: "2026-12-17" } },
    { date: { kind: "set", next_action_date: "2026-02-29" } },
    { expected_updated_at: "2026-12-15T09:02:00.123Z" },
    { last_outcome: "Customer Declined" },
    { direction: "Inbound", occurred_at: "2026-12-15T09:02:00Z", created_by: leadId },
    { funnel_stage: "Won", interaction_summary: "Replacement", action_detail: "Replacement" },
    { note: "x".repeat(2001) },
  ])("rejects unsupported payload %j before opening a transaction", async change => {
    expect(await saveLeadLog({ ...standard, ...change })).toMatchObject({ ok: false, code: "validation" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("saveLeadLog", () => {
  it.each([
    ["No Response", "Outbound", "Follow-Up"],
    ["Customer Replied", "Inbound", "Customer Message"],
    ["Awaiting Customer", "Outbound", "Reply"],
  ])("records %s as one attributed %s %s and returns the post-trigger version", async (last_outcome, direction, interaction_type) => {
    const result = await saveLeadLog({ ...standard, last_outcome, note: " Discussed installation " });
    expect(result).toEqual({ ok: true, lead_id: leadId, interaction_id: contactId, updated_at: finalVersion });
    expect(mocks.lock).toHaveBeenCalledWith("leads");
    expect(mocks.insert).toHaveBeenCalledExactlyOnceWith("lead_interactions", {
      lead_id: leadId, direction, interaction_type, created_by: actor, note: "Discussed installation", occurred_at: expect.anything(),
    });
    expect(lead).toMatchObject({ funnel_stage: "Book Appointment", action_detail: "Existing remark", interaction_summary: "Existing summary" });
    expect(contacts).toHaveLength(1);
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${leadId}`);
  });

  it("keeps a null date and the same outcome while still creating a real contact", async () => {
    expect(await saveLeadLog(standard)).toMatchObject({ ok: true });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ updated_at: expect.anything() });
    expect(lead?.next_action_date_text).toBeNull();
    expect(contacts).toHaveLength(1);
    expect(contacts[0].note).toBeNull();
  });

  it("sets only the specified date, outcome and associated recommendation state", async () => {
    await saveLeadLog({ ...standard, last_outcome: "Customer Replied", date: { kind: "set", next_action_date: "2026-12-17" } });
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({
      last_outcome: "Customer Replied", dismissed_recommendations: [], next_action_date: "2026-12-17", updated_at: expect.anything(),
    });
    const guard = mocks.updateWhere.mock.calls[1][0] as RawBuilder<boolean>;
    expect(guard.toOperationNode()).toMatchObject({ sqlFragments: ["updated_at::text = ", ""], parameters: [{ value: initialVersion }] });
  });

  it("denies unauthorized roles before any database access", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("denied"));
    expect(await saveLeadLog(standard)).toMatchObject({ ok: false, code: "forbidden" });
    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(["Won", "Lost", "Not Qualified"])("refuses a lead in stage %s", async funnel_stage => {
    lead = { ...start, funnel_stage };
    expect(await saveLeadLog(standard)).toMatchObject({ ok: false, code: "closed" });
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("reports unavailable leads and does not attempt a write", async () => {
    lead = undefined;
    expect(await saveLeadLog(standard)).toMatchObject({ ok: false, code: "unavailable" });
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("does not insert when the guarded update loses its version match", async () => {
    failCompareAndSet = true;
    expect(await saveLeadLog(standard)).toMatchObject({ ok: false, code: "conflict" });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("propagates an insert failure out of the transaction so the lead changes roll back", async () => {
    failInsert = true;
    const result = await saveLeadLog({ ...standard, last_outcome: "Customer Replied", date: { kind: "set", next_action_date: "2026-12-17" } });
    expect(result).toMatchObject({ ok: false, code: "save", error: expect.stringContaining("Check the lead timeline") });
    expect(lead).toEqual(start);
    expect(contacts).toEqual([]);
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("allows exactly one contact when two requests submit the same version concurrently", async () => {
    const results = await Promise.all([saveLeadLog(standard), saveLeadLog(standard)]);
    expect(results).toEqual([
      { ok: true, lead_id: leadId, interaction_id: contactId, updated_at: finalVersion },
      { ok: false, code: "conflict", lead_id: leadId, updated_at: finalVersion, error: expect.any(String) },
    ]);
    expect(mocks.lock).toHaveBeenCalledTimes(2);
    expect(mocks.commit).toHaveBeenCalledOnce();
    expect(contacts).toHaveLength(1);
  });
});
