import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(), transaction: vi.fn(),
  selectFrom: vi.fn(), updateTable: vi.fn(), insertInto: vi.fn(),
  forUpdate: vi.fn(), updateWhere: vi.fn(), set: vi.fn(),
  before: {} as Record<string, unknown>,
  existingLead: undefined as Record<string, unknown> | undefined,
  updated: undefined as { id: string } | undefined,
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  findOrCreateCustomer: vi.fn(), setCustomerContact: vi.fn(),
  mobileEditCollision: vi.fn(), executeConfirmedCustomerLink: vi.fn(),
  // Customer rows by id: Phase 18D reads name/mobile from the customer.
  customers: {} as Record<string, Record<string, unknown>>,
  // Every select list, per table, in call order.
  selects: [] as { table: string; columns: unknown }[],
  // Current-cycle non-draft jobs (Phase 18 §D band pre-check).
  jobs: [] as Record<string, unknown>[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction, selectFrom: mocks.selectFrom, updateTable: mocks.updateTable, insertInto: mocks.insertInto } }));
vi.mock("@/lib/customers/identity", () => ({
  findOrCreateCustomer: mocks.findOrCreateCustomer,
  setCustomerContact: mocks.setCustomerContact,
  findCollision: vi.fn(async () => null),
  lockIdentityKeys: vi.fn(async () => {}),
  lockLiveCustomer: vi.fn(async (_trx: unknown, id: string) => ({ id })),
  identityWriteError: (error: unknown) => error,
  CustomerIdentityError: class CustomerIdentityError extends Error {},
  mobileEditCollision: mocks.mobileEditCollision,
}));
vi.mock("@/lib/customers/confirm-link", () => ({ executeConfirmedCustomerLink: mocks.executeConfirmedCustomerLink, canActorLinkCustomers: vi.fn(async () => true), linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })) }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn() }));
vi.mock("@/lib/zoho/salutation-sync", () => ({ queueZohoSalutationSync: vi.fn(), syncZohoSalutation: vi.fn() }));

import { createLead, editLeadDetails, logLeadUpdate, quickEditLead } from "./leads";

const id = "00000000-0000-4000-8000-000000000001";
const owner = "00000000-0000-4000-8000-000000000002";
const version = "2026-08-31T10:00:00.123Z";
const edit = () => ({ id, owner_id: owner, expected_updated_at: version,
  name: "Customer", funnel_stage: "Qualify Lead", contact_channel: "Other",
  source: "", primary_product: "Both", estimated_value_sgd: "", move_in_date: "",
});
const log = () => ({ lead_id: id, expected_updated_at: version,
  funnel_stage: "Qualify Lead", last_outcome: "Customer Replied",
  direction: "Outbound", interaction_type: "Note", quote_valid_days: 7,
});
const savedInteraction = { table: "lead_interactions", values: {
  lead_id: id, occurred_at: expect.any(Date), direction: null,
  interaction_type: "Note", note: "Lead details saved", created_by: owner,
} };

beforeEach(() => {
  vi.clearAllMocks();
  // Phase 18D: the lead row carries no name/mobile/Telegram; the customer does.
  mocks.before = { id, funnel_stage: "Qualify Lead", move_in_date: null,
    last_outcome: null, customer_id: "customer-1", updated_at: new Date(version) };
  mocks.customers = { "customer-1": { name: "Customer", mobile: null, salutation: null } };
  mocks.selects = [];
  mocks.updated = { id };
  mocks.existingLead = undefined;
  mocks.inserts = [];
  mocks.jobs = [];
  mocks.requireRole.mockResolvedValue({ user: { id: owner }, profile: { role: "consultant" } });
  mocks.findOrCreateCustomer.mockResolvedValue({ customerId: "customer-1", matchedBy: null, savedName: "Customer" });
  mocks.setCustomerContact.mockResolvedValue({ collision: null, customerId: "customer-1", changed: false, nameOrSalutationChanged: false });
  mocks.mobileEditCollision.mockResolvedValue(null);
  const makeSelect = (table?: string) => {
    let selected: unknown = undefined;
    let whereId: unknown = undefined;
    const builder: Record<string, unknown> = {};
    const result = () => table === "customers"
      ? mocks.customers[String(whereId)]
      : Array.isArray(selected) && selected.includes("lead_status") && !selected.includes("updated_at")
        ? mocks.existingLead
        : mocks.before;
    builder.select = vi.fn((value: unknown) => { selected = value; mocks.selects.push({ table: table ?? "", columns: value }); return builder; });
    builder.where = vi.fn((column: unknown, _op?: unknown, value?: unknown) => { if (column === "id") whereId = value; return builder; });
    builder.orderBy = vi.fn(() => builder);
    builder.limit = vi.fn(() => builder);
    builder.innerJoin = vi.fn(() => builder);
    builder.execute = vi.fn(async () => (table === "orders" ? mocks.jobs : []));
    builder.forUpdate = vi.fn(() => { mocks.forUpdate(); return builder; });
    builder.executeTakeFirst = vi.fn(async () => result());
    builder.executeTakeFirstOrThrow = vi.fn(async () => {
      const row = result();
      if (!row) throw new Error(`no ${table} row`);
      return row;
    });
    return builder;
  };
  const update = {
    set: mocks.set.mockReturnThis(), where: mocks.updateWhere.mockReturnThis(),
    returning: vi.fn().mockReturnThis(), executeTakeFirst: vi.fn(async () => mocks.updated),
  };
  mocks.selectFrom.mockImplementation((table: string) => makeSelect(table));
  mocks.updateTable.mockReturnValue(update);
  mocks.insertInto.mockImplementation((table: string) => ({
    values: (values: Record<string, unknown>) => {
      mocks.inserts.push({ table, values });
      return { execute: vi.fn().mockResolvedValue([]),
        returning: vi.fn().mockReturnThis(), executeTakeFirstOrThrow: vi.fn(async () => ({ id })) };
    },
  }));
  mocks.transaction.mockReturnValue({ execute: (callback: (trx: unknown) => Promise<void>) =>
    callback({ selectFrom: mocks.selectFrom, updateTable: mocks.updateTable, insertInto: mocks.insertInto }),
  });
});

describe("Versioned lead saves", () => {
  it("returns a structured stale-version failure from quick edit before writing history or refreshing UI", async () => {
    mocks.updated = undefined;
    await expect(quickEditLead(edit())).resolves.toMatchObject({ ok: false, error: expect.stringContaining("changed since you opened") });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("rejects a stale version before writing history or refreshing UI", async () => {
    mocks.updated = undefined;
    await expect(logLeadUpdate(log())).rejects.toThrow("changed since you opened");
    expect(mocks.forUpdate).toHaveBeenCalledOnce();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  // Phase 18A: a confirmed Link merges customers inside the same transaction,
  // and the merge bumps leads.updated_at. The version token is therefore
  // compared against the row locked FOR UPDATE before any write, instead of in
  // the final UPDATE predicate (which the merge would always invalidate).
  it("compares the fetched timestamp under the row lock before any write", async () => {
    mocks.before = { ...mocks.before, updated_at: new Date("2026-08-31T10:00:00.456Z") };
    await expect(quickEditLead(edit())).resolves.toMatchObject({ ok: false, error: expect.stringContaining("changed since you opened") });
    expect(mocks.forUpdate).toHaveBeenCalledOnce();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("updates the locked lead by id once the version matches", async () => {
    await quickEditLead(edit());
    expect(mocks.forUpdate).toHaveBeenCalled();
    expect(mocks.updateWhere).toHaveBeenNthCalledWith(1, "id", "=", id);
  });

  it("audits stage changes and resets dismissed recommendations", async () => {
    await quickEditLead({ ...edit(), funnel_stage: "Book Appointment" });
    expect(mocks.set.mock.calls[0][0]).toHaveProperty("dismissed_recommendations");
    expect(mocks.inserts).toEqual([savedInteraction, { table: "lead_stage_events", values: {
      lead_id: id, from_stage: "Qualify Lead", to_stage: "Book Appointment",
      changed_at: expect.any(Date), changed_by: owner, source: "user",
    } }]);
  });

  it("does not create a stage event or invalidate recommendations for unchanged workflow fields", async () => {
    await quickEditLead(edit());
    expect(mocks.inserts).toEqual([savedInteraction]);
    expect(mocks.set.mock.calls[0][0]).not.toHaveProperty("dismissed_recommendations");
  });

  it("invalidates move-in recommendations without recording a stage change", async () => {
    await quickEditLead({ ...edit(), move_in_date: "2026-10-01" });
    expect(mocks.set.mock.calls[0][0]).toHaveProperty("dismissed_recommendations");
    expect(mocks.inserts).toEqual([savedInteraction]);
  });

  it("preserves omitted optional fields and explicitly clears empty optional values", async () => {
    await quickEditLead(edit());
    for (const field of ["keys_collected", "interaction_summary", "historical_summary"]) {
      expect(mocks.set.mock.calls[0][0]).not.toHaveProperty(field);
    }
    await quickEditLead({ ...edit(), keys_collected: "", historical_summary: "" });
    expect(mocks.set.mock.calls[1][0]).toMatchObject({ keys_collected: null, historical_summary: null });
    // Phase 18 §E: no lead quote field is written, even when posted.
    await quickEditLead({ ...edit(), quotation_breakdown: "Curtains", latest_quote_note: "Note" });
    for (const field of ["quotation_breakdown", "latest_quote_note", "latest_quote_cents", "quotation_sent_at", "quote_valid_days"]) {
      expect(mocks.set.mock.calls[2][0]).not.toHaveProperty(field);
    }
  });

  it("preserves newlines and historical product values through validation and persistence", async () => {
    await quickEditLead({ ...edit(), action_detail: "First line\nSecond line" });
    expect(mocks.set.mock.calls[0][0]).toMatchObject({ action_detail: "First line\nSecond line", primary_product: "Both" });
  });

  it("automatically logs every full lead save as a non-contact note", async () => {
    await quickEditLead(edit());
    expect(mocks.inserts).toEqual([savedInteraction]);
  });

  it("normalizes a customer reply into an inbound interaction", async () => {
    await logLeadUpdate(log());
    expect(mocks.inserts).toEqual([{ table: "lead_interactions", values: {
      lead_id: id, occurred_at: expect.any(Date), direction: "Inbound",
      interaction_type: "Customer Message", note: null, created_by: owner,
    } }]);
  });

  it("requires a version before opening a transaction", async () => {
    await expect(quickEditLead({ ...edit(), expected_updated_at: undefined })).rejects.toThrow();
    await expect(logLeadUpdate({ ...log(), expected_updated_at: undefined })).rejects.toThrow();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([quickEditLead, logLeadUpdate])("saves a manual Won transition without a linked order and audits it as a user event", async action => {
    const payload = action === quickEditLead ? edit() : log();
    await expect(action({ ...payload, funnel_stage: "Won" })).resolves.toEqual({ ok: true });
    expect(mocks.set.mock.calls[0][0]).toMatchObject({ funnel_stage: "Won" });
    expect(mocks.inserts).toContainEqual({ table: "lead_stage_events", values: {
      lead_id: id, from_stage: "Qualify Lead", to_stage: "Won",
      changed_at: expect.any(Date), changed_by: owner, source: "user",
    } });
    expect(mocks.revalidatePath).toHaveBeenCalled();
  });

  it.each([quickEditLead, logLeadUpdate])("keeps an already-Won lead Won while saving unrelated fields", async action => {
    mocks.before.funnel_stage = "Won";
    const payload = action === quickEditLead ? edit() : log();
    await expect(action({ ...payload, funnel_stage: "Won" })).resolves.toEqual({ ok: true });
    expect(mocks.set.mock.calls[0][0]).toMatchObject({ funnel_stage: "Won" });
    expect(mocks.inserts.every(entry => entry.table !== "lead_stage_events")).toBe(true);
    expect(mocks.revalidatePath).toHaveBeenCalled();
  });

  it("persists a Won stage through the details editor with transactional attributed history", async () => {
    await expect(editLeadDetails({ id, owner_id: owner, expected_updated_at: version, funnel_stage: "Won" }))
      .resolves.toEqual({ ok: true });
    expect(mocks.set.mock.calls[0][0]).toMatchObject({ funnel_stage: "Won" });
    expect(mocks.inserts).toEqual([{ table: "lead_stage_events", values: {
      lead_id: id, from_stage: "Qualify Lead", to_stage: "Won",
      changed_at: expect.any(Date), changed_by: owner, source: "user",
    } }]);
    expect(mocks.revalidatePath).toHaveBeenCalled();
  });

  it("creates a lead already Won with an attributed stage event for analytics", async () => {
    await expect(createLead({ name: "Customer", contact_channel: "Other", first_initiated_date: "2026-09-01", funnel_stage: "Won" }))
      .resolves.toEqual({ ok: true, id });
    expect(mocks.inserts).toEqual([
      { table: "leads", values: expect.objectContaining({ funnel_stage: "Won" }) },
      { table: "lead_stage_events", values: {
        lead_id: id, from_stage: null, to_stage: "Won",
        changed_at: expect.any(Date), changed_by: owner, source: "user",
      } },
    ]);
    expect(mocks.revalidatePath).toHaveBeenCalled();
  });

  it("propagates the role guard before opening a transaction", async () => {
    mocks.requireRole.mockRejectedValue(new Error("forbidden"));
    await expect(quickEditLead(edit())).rejects.toThrow("forbidden");
    await expect(logLeadUpdate(log())).rejects.toThrow("forbidden");
    await expect(editLeadDetails(edit())).rejects.toThrow("forbidden");
    await expect(createLead({ name: "Customer", contact_channel: "Other", first_initiated_date: "2026-09-01" })).rejects.toThrow("forbidden");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});

describe("Lead creation", () => {
  const create = () => ({ name: "Customer", contact_channel: "Other", first_initiated_date: "2026-09-01" });

  it("persists the supplied category and next action date", async () => {
    await expect(createLead({ ...create(), funnel_stage: "Activate Lead – Short Term", next_action_date: "2026-11-05" }))
      .resolves.toEqual({ ok: true, id });
    expect(mocks.inserts[0]).toMatchObject({ table: "leads", values: {
      funnel_stage: "Activate Lead – Short Term", next_action_date: "2026-11-05",
    } });
    expect(mocks.revalidatePath).toHaveBeenCalled();
  });

  it("reports Saved as <stored name> only when the lead matched an existing customer (never renamed)", async () => {
    mocks.findOrCreateCustomer.mockResolvedValueOnce({ customerId: "customer-1", matchedBy: "mobile", savedName: "Stored Name" });
    await expect(createLead({ ...create(), mobile: "+65 8123 4567" })).resolves.toEqual({ ok: true, id, savedAs: "Stored Name" });
    const result = await createLead(create());
    expect(result).toEqual({ ok: true, id });
    expect(result).not.toHaveProperty("savedAs", "Customer");
  });

  it("defaults the category and derives a blank next action date from the initiated date", async () => {
    await expect(createLead({ ...create(), next_action_date: "" })).resolves.toEqual({ ok: true, id });
    expect(mocks.inserts[0].values).toMatchObject({ funnel_stage: "Qualify Lead", next_action_date: "2026-09-02" });
  });

  it.each([
    ["2026-12-02", "2026-12-03"],
    ["2026-12-31", "2027-01-01"],
    ["2028-02-28", "2028-02-29"],
    ["2028-02-29", "2028-03-01"],
  ])("defaults an omitted next action date to the day after %s", async (first_initiated_date, expected) => {
    await expect(createLead({ name: "Customer", contact_channel: "Other", first_initiated_date })).resolves.toEqual({ ok: true, id });
    expect(mocks.inserts[0].values).toMatchObject({ next_action_date: expected });
  });

  it("applies the initiated-date default in every valid create stage", async () => {
    await expect(createLead({ ...create(), funnel_stage: "Book Appointment" })).resolves.toEqual({ ok: true, id });
    expect(mocks.inserts[0].values).toMatchObject({ funnel_stage: "Book Appointment", next_action_date: "2026-09-02" });
  });

  // Validation refusals are returned (readable), never thrown: production
  // redacts thrown Server Action errors.
  it.each(["2026-02-30", "2026-13-01", "31/12/2026", "not-a-date"])("rejects the invalid next action date %s before writing", async next_action_date => {
    await expect(createLead({ ...create(), next_action_date })).resolves.toEqual({ ok: false, error: expect.any(String) });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("rejects an unknown category before writing", async () => {
    await expect(createLead({ ...create(), funnel_stage: "Cold Lead" })).resolves.toEqual({ ok: false, error: expect.any(String) });
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("returns a readable error for a non-numeric Telegram chat ID before writing", async () => {
    await expect(createLead({ ...create(), contact_channel: "Telegram", telegram_chat_id: "@handle" }))
      .resolves.toEqual({ ok: false, error: expect.stringMatching(/Telegram chat ID/i) });
    expect(mocks.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it.each(["Lost", "Not Qualified"])("requires a closure reason when creating a %s lead", async funnel_stage => {
    await expect(createLead({ ...create(), funnel_stage })).resolves.toEqual({ ok: false, error: expect.any(String) });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    await expect(createLead({ ...create(), funnel_stage, closure_reason: "Price / Budget" })).resolves.toEqual({ ok: true, id });
    expect(mocks.inserts[0].values).toMatchObject({ funnel_stage, closure_reason: "Price / Budget" });
  });
});

// Phase 18D: the customer is the lead's identity. Name and mobile edits go to
// the customer; the lead row never selects or writes name, mobile or Telegram.
describe("lead identity lives on the customer", () => {
  const identityColumns = ["name", "mobile", "telegram_chat_id"];
  const leadSelectColumns = () => mocks.selects.filter(entry => entry.table === "leads").flatMap(entry => entry.columns as unknown[]);
  const leadSet = () => mocks.set.mock.calls[0][0] as Record<string, unknown>;

  it("quick edit sends name and mobile to the customer and keeps them off the lead row", async () => {
    await expect(quickEditLead({ ...edit(), name: "Renamed Customer", mobile: "+6591234567" })).resolves.toEqual({ ok: true });
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), "customer-1",
      { name: "Renamed Customer", mobile: "+6591234567" },
      { base: { name: "Customer", mobile: null } },
    );
    for (const column of identityColumns) {
      expect(leadSet()).not.toHaveProperty(column);
      expect(leadSelectColumns()).not.toContain(column);
    }
    expect(leadSet()).toMatchObject({ funnel_stage: "Qualify Lead", updated_at: expect.any(Date) });
  });

  it("details edit sends name and mobile to the customer and keeps them off the lead row", async () => {
    await expect(editLeadDetails({ id, owner_id: owner, expected_updated_at: version, name: "Renamed Customer", mobile: "+6591234567", development: "New Estate" }))
      .resolves.toEqual({ ok: true });
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), "customer-1",
      { name: "Renamed Customer", mobile: "+6591234567" },
      { base: { name: "Customer", mobile: null } },
    );
    for (const column of identityColumns) {
      expect(leadSet()).not.toHaveProperty(column);
      expect(leadSelectColumns()).not.toContain(column);
    }
    expect(leadSet()).toMatchObject({ development: "New Estate", owner_id: owner, updated_at: expect.any(Date) });
  });

  it("a details edit without contact fields leaves the customer untouched", async () => {
    await expect(editLeadDetails({ id, owner_id: owner, expected_updated_at: version, development: "New Estate" })).resolves.toEqual({ ok: true });
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(expect.anything(), "customer-1", {}, { base: {} });
  });

  it("compares untouched fields with the customer's current values, never the lead's old copy", async () => {
    // The customer's name and mobile were changed elsewhere; the lead row's
    // retiring copy still holds the old ones. The form showed the customer.
    mocks.before = { ...mocks.before, name: "Old Lead Name", mobile: "+6580000000", telegram_chat_id: "123456" };
    mocks.customers["customer-1"] = { name: "Customer Now", mobile: "+6591234567", salutation: null };
    await expect(quickEditLead({ ...edit(), name: "Customer Now", mobile: "+6591234567" })).resolves.toEqual({ ok: true });
    // Untouched mobile: no new key to claim, and the base equals the posted
    // value, so setCustomerContact writes nothing (identity.ts base contract).
    expect(mocks.mobileEditCollision).toHaveBeenCalledWith(expect.anything(), "customer-1", "+6591234567", "+6591234567");
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), "customer-1",
      { name: "Customer Now", mobile: "+6591234567" },
      { base: { name: "Customer Now", mobile: "+6591234567" } },
    );
    for (const column of identityColumns) expect(leadSet()).not.toHaveProperty(column);
  });

  it("keeps the pre-Link customer's values as the base, so a Link never renames the survivor", async () => {
    const survivor = "00000000-0000-4000-8000-0000000000c2";
    mocks.customers[survivor] = { name: "Survivor Name", mobile: "+6591234567", salutation: null };
    mocks.mobileEditCollision.mockResolvedValueOnce({ customerId: survivor });
    mocks.executeConfirmedCustomerLink.mockResolvedValueOnce({ ok: true, survivorId: survivor, appointmentIds: [] });
    await expect(editLeadDetails({
      id, owner_id: owner, expected_updated_at: version, name: "Customer", mobile: "+6591234567",
      link_customer_id: survivor,
    })).resolves.toEqual({ ok: true });
    expect(mocks.mobileEditCollision).toHaveBeenCalledWith(expect.anything(), "customer-1", "+6591234567", null);
    // The untouched name equals the pre-Link base, so the survivor keeps "Survivor Name".
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), survivor,
      { name: "Customer", mobile: "+6591234567" },
      { base: { name: "Customer", mobile: null } },
    );
    expect(leadSet()).toMatchObject({ customer_id: survivor });
    for (const column of identityColumns) expect(leadSet()).not.toHaveProperty(column);
  });

  it("creates the customer from the form and keeps mobile, Telegram and quote fields off the new lead", async () => {
    await expect(createLead({ name: "Customer", mobile: "+6591234567", telegram_chat_id: "123456", contact_channel: "Telegram", first_initiated_date: "2026-09-01" }))
      .resolves.toEqual({ ok: true, id });
    expect(mocks.findOrCreateCustomer).toHaveBeenCalledWith(expect.anything(), {
      name: "Customer", mobile: "+6591234567", telegramChatId: "123456", createdBy: owner,
    });
    const leadInsert = mocks.inserts.find(entry => entry.table === "leads")!;
    expect(leadInsert.values).toMatchObject({ customer_id: "customer-1" });
    for (const column of ["mobile", "telegram_chat_id", "latest_quote_cents", "quotation_sent_at", "quotation_breakdown", "quote_valid_days", "latest_quote_note"]) {
      expect(leadInsert.values).not.toHaveProperty(column);
    }
  });

  // Engineering review B3: a contact-only edit no longer changes a lead
  // column of its own, but it still bumps the lead's updated_at, so a second
  // form opened before it is refused instead of saving over it.
  it.each([
    ["quick edit", () => quickEditLead({ ...edit(), mobile: "+6591234567" })],
    ["details edit", () => editLeadDetails({ id, owner_id: owner, expected_updated_at: version, mobile: "+6591234567" })],
  ])("refuses a stale quick edit after a contact-only %s", async (_label, contactEdit) => {
    await expect(contactEdit()).resolves.toEqual({ ok: true });
    const written = leadSet();
    for (const column of identityColumns) expect(written).not.toHaveProperty(column);
    expect(written.updated_at).toBeInstanceOf(Date);
    // The row now carries the bumped token; the other form still posts `version`.
    mocks.before = { ...mocks.before, updated_at: written.updated_at };
    mocks.setCustomerContact.mockClear(); mocks.updateTable.mockClear();
    mocks.insertInto.mockClear(); mocks.revalidatePath.mockClear();

    await expect(quickEditLead({ ...edit(), name: "Other Form" })).resolves.toEqual({
      ok: false, error: "This lead changed since you opened it. Reload the page before saving.",
    });
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});

describe("Priority inputs in versioned lead saves", () => {
  it("persists manual assessments with money in cents and leaves numeric scores to the database", async () => {
    await quickEditLead({...edit(), renovation_buying_stage:"Carpentry Completed", engagement_quality:"High",estimated_value_sgd:"1450.25",priority_score:100});
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({renovation_buying_stage:"Carpentry Completed",engagement_quality:"High",estimated_value_cents:145025}));
    expect(mocks.set.mock.calls[0][0]).not.toHaveProperty("priority_score");
  });
  it("allows explicitly clearing assessments without assuming low scores", async () => {
    await quickEditLead({...edit(),renovation_buying_stage:"",engagement_quality:"",estimated_value_sgd:""});
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({renovation_buying_stage:null,engagement_quality:null,estimated_value_cents:null}));
  });
  it("preserves assessments when older callers omit the new fields", async () => {
    await quickEditLead(edit());
    expect(mocks.set.mock.calls[0][0]).not.toHaveProperty("renovation_buying_stage");
    expect(mocks.set.mock.calls[0][0]).not.toHaveProperty("engagement_quality");
  });
});

// Phase 18 §D: while the current enquiry has a live job, a manual stage must
// stay inside the job's band — checked before any write, with the readable
// copy variants (PM S9 / UI B), and the database guard maps to the same copy.
describe("stage band pre-check", () => {
  const job = (stage: string, current_status: string, display_id = "DW-2026-0042") => ({
    id: "00000000-0000-4000-8000-000000000042", display_id, stage, current_status,
    created_at: new Date("2026-12-01T00:00:00Z"),
  });
  const followedQuote = { id: "00000000-0000-4000-8000-000000000042", displayId: "DW-2026-0042", kind: "quote" };

  it("refuses Lost from quick edit while a quote is live, before writing", async () => {
    mocks.before.funnel_stage = "Decision Pending";
    mocks.jobs = [job("quote", "quotation_sent")];
    await expect(quickEditLead({ ...edit(), funnel_stage: "Lost", closure_reason: "Price / Budget" })).resolves.toEqual({
      ok: false,
      error: "This lead follows quote DW-2026-0042. Decline the quote to mark it lost.",
      job: followedQuote,
    });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses Won without an order from a logged update", async () => {
    mocks.before.funnel_stage = "Decision Pending";
    mocks.jobs = [job("quote", "quotation_sent")];
    await expect(logLeadUpdate({ ...log(), funnel_stage: "Won" })).resolves.toMatchObject({
      ok: false,
      error: "This lead follows quote DW-2026-0042. It becomes Won when an admin records the deposit.",
    });
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("refuses a stage before Send Quotation while a draft quote is live", async () => {
    mocks.before.funnel_stage = "Send Quotation";
    mocks.jobs = [job("quote", "order_recorded")];
    await expect(editLeadDetails({ ...edit(), funnel_stage: "Book Appointment" })).resolves.toMatchObject({
      ok: false,
      error: "This lead follows quote DW-2026-0042 and can't move before Send Quotation.",
    });
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("keeps a lead that follows an order Won", async () => {
    mocks.before.funnel_stage = "Won";
    mocks.jobs = [job("order", "deposit_received", "DW-2026-0050"), job("quote", "quotation_sent")];
    await expect(quickEditLead({ ...edit(), funnel_stage: "Decision Pending" })).resolves.toMatchObject({
      ok: false,
      error: "This lead follows order DW-2026-0050 and stays Won.",
      job: { kind: "order", displayId: "DW-2026-0050" },
    });
  });

  it("allows a move inside the band", async () => {
    mocks.before.funnel_stage = "Decision Pending";
    mocks.jobs = [job("quote", "quotation_sent")];
    await expect(quickEditLead({ ...edit(), funnel_stage: "Collect Deposit" })).resolves.toMatchObject({ ok: true });
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ funnel_stage: "Collect Deposit" }));
  });

  it("does not lock a lead whose current-cycle jobs are all declined", async () => {
    mocks.before.funnel_stage = "Lost";
    mocks.jobs = [job("declined", "quotation_sent")];
    await expect(quickEditLead({ ...edit(), funnel_stage: "Qualify Lead" })).resolves.toMatchObject({ ok: true });
  });

  it("maps the database guard's error to the same readable result", async () => {
    mocks.before.funnel_stage = "Decision Pending";
    mocks.updateTable.mockImplementation(() => { throw Object.assign(new Error("lead_stage_owned_by_job: cannot move this lead to Lost while job DW-2026-0042 owns its stage"), { code: "P18BG" }); });
    await expect(quickEditLead({ ...edit(), funnel_stage: "Lost", closure_reason: "Price / Budget" })).resolves.toEqual({
      ok: false,
      error: "This lead follows quote DW-2026-0042. Decline the quote to mark it lost.",
    });
  });
});
