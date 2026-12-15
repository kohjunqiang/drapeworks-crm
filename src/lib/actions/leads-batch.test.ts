import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(), transaction: vi.fn(),
  selectFrom: vi.fn(), updateTable: vi.fn(), insertInto: vi.fn(),
  updateWhere: vi.fn(), set: vi.fn(),
  rows: {} as Record<string, Record<string, unknown>>,
  updates: [] as Record<string, unknown>[],
  updateResult: { id: "x" } as { id: string } | undefined,
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  setCustomerContact: vi.fn(), findCollision: vi.fn(),
  // The leads select builder of the current test, for join/select/lock assertions.
  leadQuery: {} as Record<string, ReturnType<typeof vi.fn>>,
  // Current-cycle non-draft jobs, each with its lead_id (Phase 18 §D).
  jobs: [] as Record<string, unknown>[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction, selectFrom: mocks.selectFrom } }));
vi.mock("@/lib/customers/identity", () => ({
  setCustomerContact: mocks.setCustomerContact,
  findCollision: mocks.findCollision,
  identityWriteError: (error: unknown) => error,
  CustomerIdentityError: class CustomerIdentityError extends Error {},
  mobileEditCollision: mocks.findCollision,
}));
vi.mock("@/lib/zoho/salutation-sync", () => ({ queueZohoSalutationSync: vi.fn(), syncZohoSalutation: vi.fn() }));

import { UserFacingError } from "@/lib/user-facing-error";
import { getLeadBatchEditData, saveLeadBatch } from "./leads-batch";

const idA = "00000000-0000-4000-8000-00000000000a";
const idB = "00000000-0000-4000-8000-00000000000b";
const idC = "00000000-0000-4000-8000-00000000000c";
const owner = "00000000-0000-4000-8000-000000000002";
const version = "2026-08-31T10:00:00.123Z";

// A joined lead + customer row: `name` and `mobile` are the customer's
// (selected as customers.name / customers.mobile); the lead has none.
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, updated_at: new Date(version), is_archived: false,
  funnel_stage: "Qualify Lead", closure_reason: null,
  last_outcome: null, next_action_date_text: null, move_in_date_text: null,
  action_detail: null, development: null, inbound_outbound: null,
  contact_channel: "Other", source: null, primary_product: null, keys_collected: null,
  interaction_summary: null, historical_summary: null,
  renovation_buying_stage: null, engagement_quality: null,
  estimated_value_cents: null, assigned_consultant_id: owner, owner_id: owner,
  customer_id: `customer-${id.slice(-1)}`,
  name: "Customer", mobile: null,
  ...over,
});
const item = (id: string, patch: Record<string, unknown>, expected = version) =>
  ({ id, expected_updated_at: expected, patch });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows = { [idA]: row(idA), [idB]: row(idB, { name: "Other" }) };
  mocks.updates = [];
  mocks.updateResult = undefined;
  mocks.inserts = [];
  mocks.jobs = [];
  mocks.requireRole.mockResolvedValue({ user: { id: owner }, profile: { role: "consultant" } });
  mocks.setCustomerContact.mockResolvedValue({ collision: null, customerId: "customer-a", changed: false, nameOrSalutationChanged: false });
  mocks.findCollision.mockResolvedValue(null);
  let requestedIds: string[] | null = null;
  const select = {
    innerJoin: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    where: vi.fn((...args: unknown[]) => { if (args[0] === "leads.id" && args[1] === "in") requestedIds = args[2] as string[]; return select; }),
    orderBy: vi.fn().mockReturnThis(), forUpdate: vi.fn().mockReturnThis(),
    execute: vi.fn(async () => Object.values(mocks.rows).filter(row => !requestedIds || requestedIds.includes(row.id as string))),
    executeTakeFirstOrThrow: vi.fn(async () => mocks.rows[idA]),
  };
  mocks.leadQuery = select;
  const jobsSelect: Record<string, unknown> = {};
  jobsSelect.innerJoin = vi.fn(() => jobsSelect);
  jobsSelect.select = vi.fn(() => jobsSelect);
  jobsSelect.where = vi.fn(() => jobsSelect);
  jobsSelect.execute = vi.fn(async () => mocks.jobs);
  mocks.selectFrom.mockImplementation((table: string) => (table === "orders" ? jobsSelect : select));
  mocks.updateTable.mockImplementation(() => {
    const builder: Record<string, unknown> = {};
    const chain = {
      set: (set: Record<string, unknown>) => { builder.set = set; mocks.set(set); return chain; },
      where: (...args: unknown[]) => { mocks.updateWhere(...args); return chain; },
      returning: () => chain,
      executeTakeFirst: async () => mocks.updateResult ?? { id: builder.id as string },
    };
    mocks.updates.push(builder);
    return chain;
  });
  mocks.insertInto.mockImplementation((table: string) => ({
    values: (values: Record<string, unknown>) => {
      mocks.inserts.push({ table, values });
      return { execute: vi.fn().mockResolvedValue([]) };
    },
  }));
  mocks.transaction.mockReturnValue({ execute: (callback: (trx: unknown) => Promise<unknown>) =>
    callback({ selectFrom: mocks.selectFrom, updateTable: mocks.updateTable, insertInto: mocks.insertInto }),
  });
});

describe("saveLeadBatch", () => {
  it("saves different fields on different leads in one transaction and preserves untouched fields", async () => {
    const result = await saveLeadBatch({ leads: [
      item(idA, { name: "Renamed A" }),
      item(idB, { mobile: "9123 4567", next_action_date: "2026-12-01" }),
    ] });
    expect(result).toEqual({ ok: true, saved: [idA, idB], skipped: [] });
    // Name and mobile go to each lead's customer, based on the customer's
    // values as the batch read them; the lead never carries them.
    expect(mocks.setCustomerContact).toHaveBeenCalledTimes(2);
    expect(mocks.setCustomerContact).toHaveBeenNthCalledWith(1, expect.anything(), "customer-a",
      { name: "Renamed A" }, { base: { name: "Customer", mobile: null } });
    expect(mocks.setCustomerContact).toHaveBeenNthCalledWith(2, expect.anything(), "customer-b",
      { mobile: "+6591234567" }, { base: { name: "Other", mobile: null } });
    expect(mocks.updates).toHaveLength(2);
    expect(mocks.updates[1].set).toMatchObject({ next_action_date: "2026-12-01" });
    for (const update of mocks.updates) {
      expect(update.set).toHaveProperty("updated_at");
      expect(update.set).not.toHaveProperty("name");
      expect(update.set).not.toHaveProperty("mobile");
      expect(update.set).not.toHaveProperty("customer_id");
      expect(update.set).not.toHaveProperty("funnel_stage");
      expect(update.set).not.toHaveProperty("closure_reason");
      expect(update.set).not.toHaveProperty("lead_status");
    }
    // One non-contact audit note per changed lead, no stage events.
    expect(mocks.inserts).toEqual([
      { table: "lead_interactions", values: expect.objectContaining({ lead_id: idA, direction: null, interaction_type: "Note" }) },
      { table: "lead_interactions", values: expect.objectContaining({ lead_id: idB, direction: null, interaction_type: "Note" }) },
    ]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/leads");
  });

  it("skips an unchanged selected lead without timestamp or audit writes", async () => {
    const result = await saveLeadBatch({ leads: [item(idA, { name: "Customer" })] });
    expect(result).toEqual({ ok: true, saved: [], skipped: [idA] });
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("updates the customer and bumps the lead version for a contact-only row instead of skipping it", async () => {
    const result = await saveLeadBatch({ leads: [item(idA, { name: "Renamed A", mobile: "9123 4567" })] });
    expect(result).toEqual({ ok: true, saved: [idA], skipped: [] });
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(expect.anything(), "customer-a",
      { name: "Renamed A", mobile: "+6591234567" }, { base: { name: "Customer", mobile: null } });
    // The lead update still runs — only its version moves — so another form
    // holding the old expected_updated_at is refused.
    expect(mocks.updates).toHaveLength(1);
    expect(Object.keys(mocks.updates[0].set as object)).toEqual(["updated_at"]);
    expect(mocks.updateWhere).toHaveBeenNthCalledWith(1, "id", "=", idA);
    expect(mocks.inserts).toEqual([
      { table: "lead_interactions", values: expect.objectContaining({ lead_id: idA, interaction_type: "Note" }) },
    ]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${idA}`);
  });

  it("treats a formatting-only mobile edit as no change", async () => {
    mocks.rows[idA] = row(idA, { mobile: "+6591234567" });
    const result = await saveLeadBatch({ leads: [item(idA, { mobile: "9123 4567" })] });
    expect(result).toEqual({ ok: true, saved: [], skipped: [idA] });
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("does not block an unchanged legacy closed lead that is missing its reason", async () => {
    mocks.rows[idA] = row(idA, { funnel_stage: "Lost", closure_reason: null });
    const result = await saveLeadBatch({ leads: [
      item(idA, { funnel_stage: "Lost", closure_reason: "" }),
      item(idB, { mobile: "9888 7777" }),
    ] });
    expect(result).toEqual({ ok: true, saved: [idB], skipped: [idA] });
    expect(mocks.updates).toHaveLength(1);
  });

  it("requires an effective closure reason when a changed lead is terminal", async () => {
    mocks.rows[idA] = row(idA, { funnel_stage: "Lost", closure_reason: null });
    const result = await saveLeadBatch({ leads: [
      item(idA, { mobile: "9999 0000" }),
      item(idB, { mobile: "9888 7777" }),
    ] });
    expect(result).toMatchObject({ ok: false, errors: [{ leadId: idA, field: "closure_reason", kind: "validation" }] });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("requires a closure reason when moving into a terminal stage and accepts a valid one", async () => {
    const rejected = await saveLeadBatch({ leads: [item(idA, { funnel_stage: "Lost" })] });
    expect(rejected).toMatchObject({ ok: false, errors: [{ leadId: idA, field: "closure_reason" }] });
    const accepted = await saveLeadBatch({ leads: [item(idA, { funnel_stage: "Not Qualified", closure_reason: "Ghosted" })] });
    expect(accepted).toEqual({ ok: true, saved: [idA], skipped: [] });
    expect(mocks.updates[0].set).toMatchObject({ funnel_stage: "Not Qualified", closure_reason: "Ghosted" });
  });

  it("clears text fields explicitly sent as empty", async () => {
    mocks.rows[idA] = row(idA, { action_detail: "Call Friday" });
    await saveLeadBatch({ leads: [item(idA, { action_detail: "" })] });
    expect(mocks.updates[0].set).toMatchObject({ action_detail: null });
  });

  it("writes exactly one stage event for a real transition and resets dismissed recommendations", async () => {
    await saveLeadBatch({ leads: [item(idA, { funnel_stage: "Book Appointment" })] });
    expect(mocks.updates[0].set).toHaveProperty("dismissed_recommendations");
    expect(mocks.inserts.filter(entry => entry.table === "lead_stage_events")).toEqual([
      { table: "lead_stage_events", values: expect.objectContaining({
        lead_id: idA, from_stage: "Qualify Lead", to_stage: "Book Appointment", source: "user", changed_by: owner,
      }) },
    ]);
  });

  it("saves a manual Won transition with an attributed stage event", async () => {
    const result = await saveLeadBatch({ leads: [item(idA, { funnel_stage: "Won" })] });
    expect(result).toEqual({ ok: true, saved: [idA], skipped: [] });
    expect(mocks.updates[0].set).toMatchObject({ funnel_stage: "Won" });
    expect(mocks.inserts.filter(entry => entry.table === "lead_stage_events")).toEqual([
      { table: "lead_stage_events", values: expect.objectContaining({
        lead_id: idA, from_stage: "Qualify Lead", to_stage: "Won", source: "user", changed_by: owner,
      }) },
    ]);
  });

  it("still writes nothing across the batch when a manual Won is mixed with a stale row", async () => {
    mocks.rows[idB] = row(idB, { updated_at: new Date("2026-09-01T09:00:00.000Z") });
    const result = await saveLeadBatch({ leads: [
      item(idA, { funnel_stage: "Won" }),
      item(idB, { mobile: "9888 7777" }),
    ] });
    expect(result).toMatchObject({ ok: false, errors: [{ leadId: idB, kind: "conflict" }] });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("keeps an already-Won lead Won while saving unrelated fields", async () => {
    mocks.rows[idA] = row(idA, { funnel_stage: "Won" });
    const result = await saveLeadBatch({ leads: [item(idA, { funnel_stage: "Won", mobile: "8111 2222" })] });
    expect(result).toEqual({ ok: true, saved: [idA], skipped: [] });
    expect(mocks.updates[0].set).not.toHaveProperty("funnel_stage");
    expect(mocks.inserts.every(entry => entry.table !== "lead_stage_events")).toBe(true);
  });

  it("returns a conflict with the latest snapshot and writes nothing when any row is stale", async () => {
    mocks.rows[idB] = row(idB, { updated_at: new Date("2026-09-01T09:00:00.000Z"), name: "Newer name" });
    const result = await saveLeadBatch({ leads: [
      item(idA, { name: "Renamed A" }),
      item(idB, { mobile: "9888 7777" }),
    ] });
    expect(result).toMatchObject({ ok: false, errors: [{ leadId: idB, kind: "conflict", latest: expect.objectContaining({ name: "Newer name" }) }] });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("rejects archived and missing leads without writing", async () => {
    mocks.rows[idA] = row(idA, { is_archived: true });
    const result = await saveLeadBatch({ leads: [
      item(idA, { name: "Renamed" }),
      item(idC, { name: "Ghost" }),
    ] });
    expect(result).toMatchObject({ ok: false, errors: [
      { leadId: idA, kind: "archived" },
      { leadId: idC, kind: "missing" },
    ] });
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("syncs the assigned consultant when the owner changes", async () => {
    await saveLeadBatch({ leads: [item(idA, { owner_id: idB })] });
    expect(mocks.updates[0].set).toMatchObject({ owner_id: idB, assigned_consultant_id: idB });
  });

  it("stores the quote in integer cents", async () => {
    await saveLeadBatch({ leads: [item(idA, { estimated_value_sgd: "1450.25" })] });
    expect(mocks.updates[0].set).toMatchObject({ estimated_value_cents: 145025 });
    expect(mocks.updates[0].set).not.toHaveProperty("estimated_value_sgd");
  });

  it("guards the versioned update with the millisecond-truncated timestamp predicate", async () => {
    await saveLeadBatch({ leads: [item(idA, { name: "Renamed" })] });
    expect(mocks.updateWhere).toHaveBeenNthCalledWith(1, "id", "=", idA);
    const predicate = mocks.updateWhere.mock.calls[1][0] as { toOperationNode(): { sqlFragments: string[]; parameters: { value: unknown }[] } };
    const node = predicate.toOperationNode();
    expect(node.sqlFragments.join("")).toContain("date_trunc('milliseconds', updated_at)");
    expect(node.parameters[0].value).toEqual(new Date(version));
  });

  it("rejects forged calculated keys before opening a transaction with a per-lead error", async () => {
    const result = await saveLeadBatch({ leads: [item(idA, { name: "Renamed", lead_status: "Closed – Won", priority_score: 99 })] });
    expect(result).toMatchObject({ ok: false, errors: [{ kind: "validation" }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0].leadId === "" || result.errors[0].leadId === idA).toBe(true);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("rejects duplicate lead ids and oversized batches before opening a transaction", async () => {
    const dupes = await saveLeadBatch({ leads: [item(idA, { name: "A" }), item(idA, { name: "B" })] });
    expect(dupes).toMatchObject({ ok: false, errors: [{ kind: "validation" }] });
    const oversized = await saveLeadBatch({ leads: Array.from({ length: 51 }, (_, index) => item(`00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`, { name: "X" })) });
    expect(oversized).toMatchObject({ ok: false, errors: [{ kind: "validation" }] });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("maps field validation failures to the offending lead and field without writing", async () => {
    const result = await saveLeadBatch({ leads: [
      item(idA, { name: "" }),
      item(idB, { next_action_date: "2026-13-40" }),
    ] });
    expect(result).toMatchObject({ ok: false, errors: [
      { leadId: idA, kind: "validation", field: "name" },
      { leadId: idB, kind: "validation", field: "next_action_date" },
    ] });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("reports an invalid date or out-of-range quote as a definitive no-write error", async () => {
    const result = await saveLeadBatch({ leads: [item(idA, { estimated_value_sgd: "abc" })] });
    expect(result).toMatchObject({ ok: false, errors: [{ leadId: idA, kind: "validation", field: "estimated_value_sgd" }] });
    const oversized = await saveLeadBatch({ leads: [item(idA, { estimated_value_sgd: "2000000" })] });
    expect(oversized).toMatchObject({ ok: false, errors: [{ leadId: idA, kind: "validation", field: "estimated_value_sgd" }] });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("roundtrips multiline action detail and clears it on explicit empty", async () => {
    const multiline = "First line\nSecond line\n\nFourth";
    await saveLeadBatch({ leads: [item(idA, { action_detail: multiline })] });
    expect(mocks.updates[0].set).toMatchObject({ action_detail: multiline });
  });

  it("maps a customer identity refusal to a definitive batch error", async () => {
    mocks.setCustomerContact.mockRejectedValue(new UserFacingError("Someone else is saving this customer — try again."));
    const result = await saveLeadBatch({ leads: [item(idA, { name: "Renamed" })] });
    expect(result).toEqual({ ok: false, errors: [{
      leadId: "", kind: "validation",
      message: "Someone else is saving this customer — try again.",
    }] });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses a mobile that belongs to another customer without writing", async () => {
    mocks.findCollision.mockResolvedValue({ customerId: "customer-z", name: "Zed", leadId: null, leadRef: null });
    const result = await saveLeadBatch({ leads: [item(idA, { mobile: "9123 4567" })] });
    expect(result).toEqual({ ok: false, errors: [{
      leadId: idA, kind: "validation", field: "mobile", message: "Matches Zed. Open the lead to link them.",
    }] });
    expect(mocks.findCollision).toHaveBeenCalledWith(expect.anything(), "customer-a", "+6591234567", null);
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
  });

  it("locks only the lead rows while reading the joined customer", async () => {
    await saveLeadBatch({ leads: [item(idA, { name: "Renamed" })] });
    expect(mocks.leadQuery.innerJoin).toHaveBeenCalledWith("customers", "customers.id", "leads.customer_id");
    expect(mocks.leadQuery.forUpdate).toHaveBeenCalledWith("leads");
  });

  it("propagates the role guard before opening a transaction", async () => {
    mocks.requireRole.mockRejectedValue(new Error("forbidden"));
    await expect(saveLeadBatch({ leads: [item(idA, { name: "Renamed" })] })).rejects.toThrow("forbidden");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("getLeadBatchEditData", () => {
  it("returns the latest editable values with a serialized version timestamp", async () => {
    const result = await getLeadBatchEditData({ lead_ids: [idA] });
    expect(result.leads).toEqual([expect.objectContaining({
      id: idA, updated_at: new Date(version).toISOString(), name: "Customer",
    })]);
    expect(mocks.requireRole).toHaveBeenCalledWith(["consultant", "admin"]);
  });

  it("reads name and mobile from the customer, never the lead mirrors", async () => {
    await getLeadBatchEditData({ lead_ids: [idA] });
    expect(mocks.leadQuery.innerJoin).toHaveBeenCalledWith("customers", "customers.id", "leads.customer_id");
    const columns = mocks.leadQuery.select.mock.calls[0][0] as unknown[];
    expect(columns).toEqual(expect.arrayContaining(["customers.name as name", "customers.mobile as mobile", "leads.id", "leads.updated_at"]));
    for (const retired of ["name", "mobile", "telegram_chat_id", "leads.name", "leads.mobile", "leads.telegram_chat_id", "id", "updated_at"]) {
      expect(columns).not.toContain(retired);
    }
  });
});

// Phase 18 §D (M3): batch save refuses a stage outside the job's band per
// row, before anything is written; rows without a live job still save.
describe("saveLeadBatch stage band", () => {
  const job = (leadId: string, stage: string, current_status: string) => ({
    lead_id: leadId, id: "00000000-0000-4000-8000-000000000077", display_id: "DW-2026-0077",
    stage, current_status, created_at: new Date("2026-12-01T00:00:00Z"),
  });

  it("returns a per-row refusal and writes nothing", async () => {
    mocks.rows[idA] = row(idA, { funnel_stage: "Decision Pending" });
    mocks.jobs = [job(idA, "quote", "quotation_sent")];
    const result = await saveLeadBatch({ leads: [
      item(idA, { funnel_stage: "Lost", closure_reason: "Price / Budget" }),
      item(idB, { name: "Renamed B" }),
    ] });
    expect(result).toEqual({ ok: false, errors: [{
      leadId: idA, kind: "validation", field: "funnel_stage",
      message: "This lead follows quote DW-2026-0077. Decline the quote to mark it lost.",
    }] });
    expect(mocks.updates).toHaveLength(0);
    expect(mocks.inserts).toHaveLength(0);
  });

  it("saves a stage inside the band", async () => {
    mocks.rows[idA] = row(idA, { funnel_stage: "Decision Pending" });
    mocks.jobs = [job(idA, "quote", "quotation_sent")];
    const result = await saveLeadBatch({ leads: [item(idA, { funnel_stage: "Collect Deposit" })] });
    expect(result).toEqual({ ok: true, saved: [idA], skipped: [] });
  });

  it("treats a merged-away lead like an archived one", async () => {
    mocks.rows[idA] = row(idA, { merged_into_lead_id: idB });
    const result = await saveLeadBatch({ leads: [item(idA, { name: "Renamed A" })] });
    expect(result).toMatchObject({ ok: false, errors: [{ leadId: idA, kind: "archived" }] });
    expect(mocks.updates).toHaveLength(0);
  });
});
