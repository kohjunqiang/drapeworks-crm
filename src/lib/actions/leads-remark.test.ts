import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(), transaction: vi.fn(),
  selectFrom: vi.fn(), updateTable: vi.fn(), insertInto: vi.fn(),
  row: undefined as Record<string, unknown> | undefined,
  savedRow: undefined as Record<string, unknown> | undefined,
  updateResult: { id: "x" } as { id: string } | undefined,
  sets: [] as Record<string, unknown>[],
  updateWhere: [] as unknown[][],
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  events: [] as string[],
  selectForUpdate: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));

import { saveLeadRemark } from "./leads-remark";

const leadId = "00000000-0000-4000-8000-00000000000a";
const actorId = "00000000-0000-4000-8000-000000000002";
const version = "2026-12-15 10:00:00.123456+00";
const nextVersion = "2026-12-15 10:00:01.654321+00";

const input = (over: Record<string, unknown> = {}) => ({
  lead_id: leadId,
  expected_updated_at: version,
  action_detail: "Follow up Saturday",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.row = {
    id: leadId,
    action_detail: "Before",
    is_archived: false,
    merged_into_lead_id: null,
    updated_at_text: version,
  };
  mocks.savedRow = { action_detail: "Follow up Saturday", updated_at_text: nextVersion };
  mocks.updateResult = { id: leadId };
  mocks.sets = [];
  mocks.updateWhere = [];
  mocks.inserts = [];
  mocks.events = [];
  mocks.requireRole.mockResolvedValue({ user: { id: actorId }, profile: { role: "consultant" } });

  mocks.selectFrom.mockImplementation(() => {
    mocks.events.push("select");
    return {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      forUpdate: mocks.selectForUpdate.mockReturnThis(),
      executeTakeFirst: vi.fn(async () => mocks.row),
      executeTakeFirstOrThrow: vi.fn(async () => {
        if (!mocks.savedRow) throw new Error("missing saved row");
        return mocks.savedRow;
      }),
    };
  });
  mocks.updateTable.mockImplementation(() => {
    mocks.events.push("update");
    const chain = {
      set: vi.fn((set: Record<string, unknown>) => { mocks.sets.push(set); return chain; }),
      where: vi.fn((...args: unknown[]) => { mocks.updateWhere.push(args); return chain; }),
      returning: vi.fn(() => chain),
      executeTakeFirst: vi.fn(async () => mocks.updateResult),
    };
    return chain;
  });
  mocks.insertInto.mockImplementation((table: string) => {
    mocks.events.push(`insert:${table}`);
    return {
      values: vi.fn((values: Record<string, unknown>) => {
        mocks.inserts.push({ table, values });
        return { execute: vi.fn().mockResolvedValue([]) };
      }),
    };
  });
  mocks.transaction.mockReturnValue({
    execute: (callback: (trx: unknown) => Promise<unknown>) => callback({
      selectFrom: mocks.selectFrom,
      updateTable: mocks.updateTable,
      insertInto: mocks.insertInto,
    }),
  });
});

describe("saveLeadRemark", () => {
  it("trims and saves only the remark and timestamp, audits the note, and returns the post-save version", async () => {
    const result = await saveLeadRemark(input({ action_detail: "  Follow up Saturday  " }));

    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
    expect(mocks.selectForUpdate).toHaveBeenCalled();
    expect(result).toEqual({ ok: true, lead_id: leadId, action_detail: "Follow up Saturday", updated_at: nextVersion });
    expect(mocks.sets).toHaveLength(1);
    expect(mocks.sets[0].action_detail).toBe("Follow up Saturday");
    expect(Object.keys(mocks.sets[0]).sort()).toEqual(["action_detail", "updated_at"]);
    expect(mocks.sets[0]).not.toHaveProperty("lead_status");
    expect(mocks.sets[0]).not.toHaveProperty("funnel_stage");
    expect(mocks.updateWhere[0]).toEqual(["id", "=", leadId]);
    expect(mocks.updateWhere).toHaveLength(2);
    expect(mocks.inserts).toEqual([
      { table: "lead_interactions", values: expect.objectContaining({
        lead_id: leadId, direction: null, interaction_type: "Note", note: "Remark saved", created_by: actorId,
      }) },
    ]);
    expect(mocks.events).toEqual(["select", "update", "insert:lead_interactions", "select"]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/leads");
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${leadId}`);
  });

  it("stores an empty remark as null", async () => {
    mocks.savedRow = { action_detail: null, updated_at_text: nextVersion };
    const result = await saveLeadRemark(input({ action_detail: "   " }));

    expect(result).toMatchObject({ ok: true, action_detail: null });
    expect(mocks.sets[0].action_detail).toBeNull();
  });

  it("uses the supplied post-save version for an undo write through the same action", async () => {
    mocks.row = { ...mocks.row!, updated_at_text: nextVersion, action_detail: "Saved" };
    mocks.savedRow = { action_detail: null, updated_at_text: "2026-12-15 10:00:02.111111+00" };

    const result = await saveLeadRemark(input({ expected_updated_at: nextVersion, action_detail: null }));

    expect(result).toEqual({ ok: true, lead_id: leadId, action_detail: null, updated_at: "2026-12-15 10:00:02.111111+00" });
    expect(mocks.sets[0].action_detail).toBeNull();
  });

  it("reports a version conflict without writing and includes the latest exact version", async () => {
    mocks.row = { ...mocks.row!, updated_at_text: "2026-12-15 10:00:00.999999+00" };

    const result = await saveLeadRemark(input());

    expect(result).toEqual({
      ok: false,
      code: "conflict",
      lead_id: leadId,
      error: "Someone else saved this lead after you opened it.",
      latest_action_detail: "Before",
      latest_updated_at: "2026-12-15 10:00:00.999999+00",
    });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("reports a missing row without writing", async () => {
    mocks.row = undefined;
    const result = await saveLeadRemark(input());
    expect(result).toMatchObject({ ok: false, code: "missing", lead_id: leadId });
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it.each([
    ["archived", { is_archived: true, merged_into_lead_id: null }],
    ["merged", { is_archived: false, merged_into_lead_id: "00000000-0000-4000-8000-00000000000b" }],
  ])("refuses an %s lead without writing", async (_label, over) => {
    mocks.row = { ...mocks.row!, ...over };
    const result = await saveLeadRemark(input());
    expect(result).toMatchObject({ ok: false, code: "unavailable", lead_id: leadId });
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("reports a conflict if the exact-version update predicate matches no row", async () => {
    mocks.updateResult = undefined;
    const result = await saveLeadRemark(input());
    expect(result).toMatchObject({ ok: false, code: "conflict", lead_id: leadId, latest_updated_at: version });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["an invalid UUID", { lead_id: "not-a-lead" }],
    ["an invalid version", { expected_updated_at: "2026-12-15T10:00:00.123Z" }],
    ["an overlong remark", { action_detail: "x".repeat(2001) }],
    ["an extra key", { unexpected: true }],
  ])("rejects %s before touching the database", async (_label, over) => {
    const result = await saveLeadRemark(input(over));
    expect(result).toMatchObject({ ok: false, code: "validation" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("returns a sanitized save result when the database write fails", async () => {
    mocks.transaction.mockReturnValue({ execute: async () => { throw new Error("database internals"); } });
    const result = await saveLeadRemark(input());
    expect(result).toEqual({ ok: false, code: "save", error: "Could not save the remark. Try again." });
  });

  it("denies a caller who fails the role guard before input or database access", async () => {
    mocks.requireRole.mockRejectedValue(new Error("not found"));
    const result = await saveLeadRemark(input());
    expect(result).toEqual({ ok: false, code: "forbidden", error: "You do not have access to edit leads." });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
