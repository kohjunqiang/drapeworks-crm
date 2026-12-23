import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(),
  syncAppointment: vi.fn(), unsyncAppointment: vi.fn(),
  transaction: vi.fn(), selectFrom: vi.fn(), updateTable: vi.fn(), insertInto: vi.fn(),
  set: vi.fn(),
  lead: undefined as Record<string, unknown> | undefined,
  // The lead's customer: since Phase 18D the lead's only identity.
  customer: undefined as Record<string, unknown> | undefined,
  selects: [] as { table: string; columns: unknown }[],
  existingAppointment: undefined as Record<string, unknown> | undefined,
  consultant: undefined as { id: string } | undefined,
  setCustomerContact: vi.fn(), findCollision: vi.fn(), lockLiveCustomer: vi.fn(), mobileEditCollision: vi.fn(),
  appointmentsWhere: [] as unknown[][],
  ordersWhere: [] as unknown[][],
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  updatedAppointment: undefined as Record<string, unknown> | undefined,
  // Current-cycle non-draft jobs (Phase 18 §D live-job check).
  jobs: [] as Record<string, unknown>[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: mocks.syncAppointment, unsyncAppointment: mocks.unsyncAppointment }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/customers/identity", () => ({
  setCustomerContact: mocks.setCustomerContact,
  findCollision: mocks.findCollision,
  lockLiveCustomer: mocks.lockLiveCustomer,
  mobileEditCollision: mocks.mobileEditCollision,
  identityWriteError: (error: unknown) => error,
}));
vi.mock("@/lib/customers/confirm-link", () => ({
  executeConfirmedCustomerLink: vi.fn(),
  canActorLinkCustomers: vi.fn(async () => true),
  linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })),
}));
vi.mock("@/lib/zoho/salutation-sync", () => ({ queueZohoSalutationSync: vi.fn(), syncZohoSalutation: vi.fn() }));

import { bookAppointment, rescheduleAppointment, setAppointmentStatus } from "./appointments";

const LEAD = "00000000-0000-4000-8000-000000000001";
const CONSULTANT = "00000000-0000-4000-8000-000000000002";
const OWNER = "00000000-0000-4000-8000-000000000003";
const APPOINTMENT = "00000000-0000-4000-8000-000000000004";

const booking = () => ({
  lead_id: LEAD, consultant_id: CONSULTANT,
  date: "2026-12-05", time: "14:00", duration_mins: 90,
  development: "Seaside Residences", address: "12 Lynwood Grove, Singapore 358172",
  customer: { mode: "new", name: "Bren", mobile: "9123 4567" },
});

const OPEN_STAGES = [
  "Qualify Lead", "Nurture Lead – Long Term", "Activate Lead – Short Term",
  "Book Appointment", "Attend Appointment", "Send Quotation",
  "Collect Deposit", "Decision Pending",
] as const;

const resultFor = (table: string) =>
  table === "leads" ? mocks.lead
    : table === "customers" ? mocks.customer
    : table === "appointments" ? mocks.existingAppointment
    : table === "profiles" ? mocks.consultant
    : undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lead = { funnel_stage: "Qualify Lead", last_outcome: "Awaiting Customer", next_action_date: "2026-11-20", next_action_date_text: "2026-11-20", is_archived: false, customer_id: "customer-1", cycle: 1, updated_at: new Date("2026-12-01T00:00:00Z") };
  mocks.customer = { name: "Bren", mobile: null, telegram_chat_id: null };
  mocks.selects = [];
  mocks.setCustomerContact.mockResolvedValue({ collision: null, customerId: "customer-1", changed: false, nameOrSalutationChanged: false, wrote: { name: false, mobile: false } });
  mocks.findCollision.mockResolvedValue(null);
  mocks.mobileEditCollision.mockResolvedValue(null);
  mocks.lockLiveCustomer.mockResolvedValue({ id: "customer-1" });
  mocks.existingAppointment = undefined;
  mocks.consultant = { id: CONSULTANT };
  mocks.appointmentsWhere = [];
  mocks.ordersWhere = [];
  mocks.inserts = [];
  mocks.updatedAppointment = undefined;
  mocks.jobs = [];
  mocks.requireRole.mockResolvedValue({ user: { id: OWNER }, profile: { role: "consultant" } });
  mocks.syncAppointment.mockResolvedValue({ ok: true });
  mocks.selectFrom.mockImplementation((table: string) => {
    const builder: Record<string, unknown> = {};
    builder.select = vi.fn((columns: unknown) => { mocks.selects.push({ table, columns }); return builder; });
    builder.where = vi.fn((...args: unknown[]) => {
      if (table === "appointments") mocks.appointmentsWhere.push(args);
      if (table === "orders") mocks.ordersWhere.push(args);
      return builder;
    });
    builder.whereRef = vi.fn(() => builder);
    builder.forUpdate = vi.fn(() => builder);
    builder.innerJoin = vi.fn(() => builder);
    builder.orderBy = vi.fn(() => builder);
    builder.limit = vi.fn(() => builder);
    builder.execute = vi.fn(async () => (table === "orders" ? mocks.jobs : []));
    builder.executeTakeFirst = vi.fn(async () => {
      if (table === "appointments" && mocks.existingAppointment) {
        const cycleFilter = mocks.appointmentsWhere.find((args) => args[0] === "cycle");
        const statusFilter = mocks.appointmentsWhere.find((args) => args[0] === "status");
        if (
          cycleFilter
          && mocks.existingAppointment.cycle != null
          && mocks.existingAppointment.cycle !== cycleFilter[2]
        ) return undefined;
        if (
          statusFilter
          && mocks.existingAppointment.status != null
          && mocks.existingAppointment.status !== statusFilter[2]
        ) return undefined;
      }
      return resultFor(table);
    });
    builder.executeTakeFirstOrThrow = vi.fn(async () => resultFor(table));
    return builder;
  });
  mocks.updateTable.mockImplementation((table: string) => {
    const builder: Record<string, unknown> = {};
    builder.set = vi.fn((values: unknown) => { mocks.set(values); return builder; });
    builder.where = vi.fn(() => builder);
    builder.returning = vi.fn(() => builder);
    builder.execute = vi.fn().mockResolvedValue([]);
    builder.executeTakeFirst = vi.fn(async () => table === "appointments"
      ? mocks.updatedAppointment ?? {
          lead_id: LEAD,
          scheduled_at: new Date("2026-12-05T06:00:00Z"),
        }
      : { id: APPOINTMENT });
    return builder;
  });
  mocks.insertInto.mockImplementation((table: string) => ({
    values: (values: Record<string, unknown>) => {
      mocks.inserts.push({ table, values });
      return { execute: vi.fn().mockResolvedValue([]),
        returning: vi.fn().mockReturnThis(), executeTakeFirstOrThrow: vi.fn(async () => ({ id: APPOINTMENT })) };
    },
  }));
  mocks.transaction.mockReturnValue({ execute: (callback: (trx: unknown) => Promise<unknown>) =>
    callback({ selectFrom: mocks.selectFrom, updateTable: mocks.updateTable, insertInto: mocks.insertInto }),
  });
});

describe("bookAppointment stage gating", () => {
  it.each(OPEN_STAGES)("books a %s lead in one visit without a prior stage save", async stage => {
    mocks.lead!.funnel_stage = stage;
    await bookAppointment(booking());
    const appointment = mocks.inserts.find(entry => entry.table === "appointments");
    expect(appointment?.values).toMatchObject({
      lead_id: LEAD, status: "scheduled", cycle: 1,
      lead_stage_before: stage === "Attend Appointment" ? null : stage,
      lead_outcome_before: stage === "Attend Appointment" ? null : "Awaiting Customer",
      lead_action_date_before: stage === "Attend Appointment" ? null : "2026-11-20",
    });
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({
      funnel_stage: "Attend Appointment", last_outcome: "Appointment Booked",
      next_action_date: "2026-12-05", assigned_consultant_id: CONSULTANT,
    }));
    expect(mocks.syncAppointment).toHaveBeenCalledWith(APPOINTMENT);
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${LEAD}`);
  });

  it("audits the move to Attend Appointment from the actual prior stage", async () => {
    mocks.lead!.funnel_stage = "Decision Pending";
    await bookAppointment(booking());
    expect(mocks.inserts.map(entry => entry.table)).toEqual(["appointments", "appointment_events", "lead_stage_events"]);
    expect(mocks.inserts[2].values).toMatchObject({
      lead_id: LEAD, from_stage: "Decision Pending", to_stage: "Attend Appointment", source: "system",
    });
  });

  it("skips the stage event when the lead is already at Attend Appointment", async () => {
    mocks.lead!.funnel_stage = "Attend Appointment";
    await bookAppointment(booking());
    expect(mocks.inserts.some(entry => entry.table === "lead_stage_events")).toBe(false);
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ funnel_stage: "Attend Appointment" }));
  });

  it.each(["Won", "Lost", "Not Qualified"] as const)("rejects a %s lead before writing anything", async stage => {
    mocks.lead!.funnel_stage = stage;
    await expect(bookAppointment(booking())).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/closed/) });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([undefined, { is_archived: true }])("rejects a missing or archived lead before writing", async archived => {
    mocks.lead = archived === undefined ? undefined : { ...mocks.lead, is_archived: true };
    await expect(bookAppointment(booking())).resolves.toMatchObject({ ok: false, error: expect.stringContaining("no longer available") });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
  });
});

describe("bookAppointment guards", () => {
  it("refuses a second booking while one is still scheduled", async () => {
    mocks.existingAppointment = { id: APPOINTMENT, cycle: 1, status: "scheduled" };
    await expect(bookAppointment(booking())).resolves.toMatchObject({ ok: false, error: expect.stringContaining("already has a scheduled appointment") });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
  });

  it("checks every scheduled appointment for the lead, not only the current cycle", async () => {
    await bookAppointment(booking());
    expect(mocks.appointmentsWhere).toContainEqual(["status", "=", "scheduled"]);
    expect(mocks.appointmentsWhere).not.toContainEqual(["cycle", "=", 1]);
    expect(mocks.inserts.some(entry => entry.table === "appointments")).toBe(true);
  });

  it("refuses a stale-page booking before insert when an earlier-enquiry visit is still scheduled", async () => {
    mocks.existingAppointment = { id: APPOINTMENT, cycle: 1, status: "scheduled" };
    mocks.lead = { ...mocks.lead, cycle: 2 };
    await expect(bookAppointment(booking())).resolves.toEqual({
      ok: false,
      error: "An earlier enquiry visit is still scheduled. Use its appointment card to cancel it or mark it no-show before booking this enquiry.",
    });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("re-checks immediately before insert when an earlier visit appears during customer resolution", async () => {
    mocks.lead = { ...mocks.lead, cycle: 2 };
    mocks.setCustomerContact.mockImplementation(async () => {
      mocks.existingAppointment = { id: APPOINTMENT, cycle: 1, status: "scheduled" };
      return { collision: null, customerId: "customer-1", changed: false, nameOrSalutationChanged: false, wrote: { name: false, mobile: false } };
    });
    await expect(bookAppointment(booking())).resolves.toEqual({
      ok: false,
      error: "An earlier enquiry visit is still scheduled. Use its appointment card to cancel it or mark it no-show before booking this enquiry.",
    });
    expect(mocks.setCustomerContact).toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("does not block on a cancelled appointment in the same cycle", async () => {
    mocks.existingAppointment = { id: APPOINTMENT, cycle: 1, status: "cancelled" };
    await expect(bookAppointment(booking())).resolves.toMatchObject({ ok: true, appointmentId: APPOINTMENT });
  });

  it("rejects an inactive or non-consultant assignee before writing", async () => {
    mocks.consultant = undefined;
    await expect(bookAppointment(booking())).resolves.toMatchObject({ ok: false, error: "Select an active consultant" });
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
  });

  it("rejects malformed input before opening a transaction", async () => {
    await expect(bookAppointment({ lead_id: "not-a-uuid" })).rejects.toThrow();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("maps a raced one-live-lead unique violation to the booking error shape", async () => {
    mocks.setCustomerContact.mockRejectedValue(Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "leads_one_live_per_customer_idx",
    }));
    await expect(bookAppointment(booking())).resolves.toEqual({
      ok: false,
      error: "This customer already has an open lead. Reload the page and open it instead.",
    });
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});

// Phase 18D: the lead's customer is its identity. Booking reads no lead
// name/mobile/Telegram and compares the contact edit against the customer.
describe("bookAppointment customer identity", () => {
  it("reads the lead without its retired identity columns", async () => {
    await bookAppointment(booking());
    const leadColumns = mocks.selects.filter(entry => entry.table === "leads").flatMap(entry => entry.columns as string[]);
    expect(leadColumns).toContain("customer_id");
    expect(leadColumns).not.toContain("name");
    expect(leadColumns).not.toContain("mobile");
    expect(leadColumns).not.toContain("telegram_chat_id");
  });

  it("checks the mobile collision and the contact edit against the customer's current values", async () => {
    mocks.customer = { name: "Brenda Customer", mobile: "81234567", telegram_chat_id: null };
    await expect(bookAppointment(booking())).resolves.toMatchObject({ ok: true });
    expect(mocks.mobileEditCollision).toHaveBeenCalledWith(expect.anything(), "customer-1", expect.any(String), "81234567");
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), "customer-1",
      expect.objectContaining({ name: "Bren" }),
      { base: { name: "Brenda Customer", mobile: "81234567" } },
    );
  });

  it("refuses a stale form before writing a contact change", async () => {
    mocks.customer = { name: "Brenda Customer", mobile: null, telegram_chat_id: null };
    const result = await bookAppointment({
      ...booking(),
      expected_updated_at: "2026-11-30T00:00:00.000Z",
    });
    expect(result).toEqual({ ok: false, error: "This lead changed since you opened it. Reload and try again." });
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.syncAppointment).not.toHaveBeenCalled();
  });

  it("saves a contact change when the form token is fresh", async () => {
    mocks.customer = { name: "Brenda Customer", mobile: null, telegram_chat_id: null };
    mocks.setCustomerContact.mockResolvedValue({ collision: null, customerId: "customer-1", changed: true, nameOrSalutationChanged: false, wrote: { name: true, mobile: true } });
    await expect(bookAppointment({
      ...booking(),
      expected_updated_at: "2026-12-01T00:00:00.000Z",
    })).resolves.toMatchObject({ ok: true, appointmentId: APPOINTMENT });
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), "customer-1",
      expect.objectContaining({ name: "Bren", mobile: expect.any(String) }),
      { base: { name: "Brenda Customer", mobile: null } },
    );
    expect(mocks.inserts.some(entry => entry.table === "appointments")).toBe(true);
  });

  it("refuses a mobile-less booking when the customer has neither a mobile nor a Telegram chat", async () => {
    const result = await bookAppointment({ ...booking(), customer: { mode: "new", name: "Bren" } });
    expect(result).toEqual({ ok: false, error: "Enter a mobile number for this customer before booking" });
    expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("books without a typed mobile when the customer already has a Telegram chat", async () => {
    mocks.customer = { name: "Bren", mobile: null, telegram_chat_id: "123456789" };
    await expect(bookAppointment({ ...booking(), customer: { mode: "new", name: "Bren" } })).resolves.toMatchObject({ ok: true });
    expect(mocks.setCustomerContact).toHaveBeenCalledWith(
      expect.anything(), "customer-1", { name: "Bren" }, { base: { name: "Bren", mobile: null } },
    );
  });

  describe("keeping the lead's own customer", () => {
    const OWN = "00000000-0000-4000-8000-000000000005";
    const OTHER = "00000000-0000-4000-8000-000000000006";
    const keep = (customer_id = OWN) => bookAppointment({ ...booking(), customer: { mode: "existing", customer_id } });

    beforeEach(() => {
      mocks.lead!.customer_id = OWN;
      mocks.lockLiveCustomer.mockResolvedValue({ id: OWN });
    });

    it("refuses to book when that customer has neither a mobile nor a Telegram chat", async () => {
      mocks.customer = { name: "Bren", mobile: null, telegram_chat_id: null };
      await expect(keep()).resolves.toEqual({ ok: false, error: "Enter a mobile number for this customer before booking" });
      expect(mocks.insertInto).not.toHaveBeenCalled();
      expect(mocks.updateTable).not.toHaveBeenCalled();
      expect(mocks.syncAppointment).not.toHaveBeenCalled();
    });

    it.each([
      ["a mobile", { mobile: "+6591234567", telegram_chat_id: null }],
      ["only a Telegram chat", { mobile: null, telegram_chat_id: "123456789" }],
    ])("books when that customer has %s on file", async (_label, contact) => {
      mocks.customer = { name: "Bren", ...contact };
      await expect(keep()).resolves.toMatchObject({ ok: true, appointmentId: APPOINTMENT });
      expect(mocks.lockLiveCustomer).toHaveBeenCalledWith(expect.anything(), OWN);
      expect(mocks.setCustomerContact).not.toHaveBeenCalled();
    });

    it("still answers a different customer with the Link match, not the contact refusal", async () => {
      mocks.customer = { id: OTHER, name: "Fenwick", mobile: null, telegram_chat_id: null, merged_into_id: null };
      await expect(keep(OTHER)).resolves.toMatchObject({ ok: false, collision: { customerId: OTHER } });
      expect(mocks.insertInto).not.toHaveBeenCalled();
    });
  });

  it("never writes customer_id or identity columns onto the lead", async () => {
    await bookAppointment(booking());
    const leadWrite = mocks.set.mock.calls.map(([values]) => values as Record<string, unknown>)
      .find(values => "assigned_consultant_id" in values);
    expect(leadWrite).toBeDefined();
    expect(leadWrite).not.toHaveProperty("customer_id");
    expect(leadWrite).not.toHaveProperty("name");
    expect(leadWrite).not.toHaveProperty("mobile");
    expect(leadWrite).not.toHaveProperty("telegram_chat_id");
  });
});

// Phase 18 §D: while the current enquiry has a live job the lead's stage
// follows the job — a follow-up booking records the appointment only.
describe("bookAppointment with a live current-cycle job", () => {
  const job = (stage: string, current_status: string) => ({
    id: "00000000-0000-4000-8000-000000000009", display_id: "DW-2026-0009",
    stage, current_status, created_at: new Date("2026-12-02T00:00:00Z"),
  });

  it("skips the stage write and the stage event while a quote is live", async () => {
    mocks.lead!.funnel_stage = "Decision Pending";
    mocks.jobs = [job("quote", "quotation_sent")];
    await bookAppointment(booking());
    const appointment = mocks.inserts.find(entry => entry.table === "appointments");
    expect(appointment?.values).toMatchObject({
      lead_stage_before: null,
      lead_outcome_before: null,
      lead_action_date_before: null,
    });
    const leadWrite = mocks.set.mock.calls.map(([values]) => values as Record<string, unknown>)
      .find(values => "assigned_consultant_id" in values);
    expect(leadWrite).toBeDefined();
    expect(leadWrite).not.toHaveProperty("funnel_stage");
    expect(leadWrite).not.toHaveProperty("last_outcome");
    expect(leadWrite).toMatchObject({ next_action_date: "2026-12-05", assigned_consultant_id: CONSULTANT });
    expect(mocks.inserts.some(entry => entry.table === "lead_stage_events")).toBe(false);
  });

  it("still writes the stage when every current-cycle job is declined", async () => {
    mocks.lead!.funnel_stage = "Book Appointment";
    mocks.jobs = [job("declined", "quotation_sent")];
    await bookAppointment(booking());
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({
      funnel_stage: "Attend Appointment", last_outcome: "Appointment Booked",
    }));
    expect(mocks.inserts.some(entry => entry.table === "lead_stage_events")).toBe(true);
  });
});

// Phase 18 §D and review #5: cancelling or a no-show restores a snapshot only
// when this booking moved the lead and the lead still carries that booking's
// own stage, outcome and date in the same enquiry cycle.
describe("setAppointmentStatus snapshot restoration", () => {
  const job = (stage: string) => ({
    id: "00000000-0000-4000-8000-000000000009", display_id: "DW-2026-0009",
    stage, current_status: "quotation_sent", created_at: new Date("2026-12-02T00:00:00Z"),
  });

  beforeEach(() => {
    mocks.existingAppointment = {
      id: APPOINTMENT,
      lead_id: LEAD,
      cycle: 1,
      status: "scheduled",
      lead_stage_before: "Decision Pending",
      lead_outcome_before: "Awaiting Customer",
      lead_action_date_before_text: "2026-11-20",
    };
    mocks.updatedAppointment = {
      lead_id: LEAD,
      scheduled_at: new Date("2026-12-05T06:00:00Z"),
    };
    mocks.lead = {
      ...mocks.lead,
      funnel_stage: "Attend Appointment",
      last_outcome: "Appointment Booked",
      next_action_date_text: "2026-12-05",
      cycle: 1,
    };
  });

  it("scopes the draft guard to this appointment, not any draft on the lead", async () => {
    await setAppointmentStatus({ id: APPOINTMENT, status: "cancelled" });
    expect(mocks.ordersWhere).toContainEqual(["appointment_id", "=", APPOINTMENT]);
  });

  it.each(["cancelled", "no_show"] as const)("records a %s without restoring while a live quote owns the stage", async (status) => {
    mocks.jobs = [job("quote")];
    await setAppointmentStatus({ id: APPOINTMENT, status });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
    expect(mocks.inserts.map((entry) => entry.table)).toEqual(["appointment_events"]);
    expect(mocks.unsyncAppointment).toHaveBeenCalledWith(APPOINTMENT);
  });

  it("restores the snapshot while it still applies in the same cycle", async () => {
    mocks.jobs = [job("declined")];
    await setAppointmentStatus({ id: APPOINTMENT, status: "cancelled" });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments", "leads"]);
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({
      funnel_stage: "Decision Pending",
      last_outcome: "Awaiting Customer",
      next_action_date: "2026-11-20",
    }));
    const stageEvent = mocks.inserts.find((entry) => entry.table === "lead_stage_events");
    expect(stageEvent?.values).toMatchObject({
      cycle: 1,
      from_stage: "Attend Appointment",
      to_stage: "Decision Pending",
    });
  });

  it.each(["cancelled", "no_show"] as const)("does not undo a decline after the last quote is declined (%s)", async (status) => {
    mocks.jobs = [job("declined")];
    mocks.lead = {
      ...mocks.lead,
      funnel_stage: "Lost",
      last_outcome: "Customer Declined",
      next_action_date_text: null,
    };
    await setAppointmentStatus({ id: APPOINTMENT, status });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
    expect(mocks.inserts.some((entry) => entry.table === "lead_stage_events")).toBe(false);
  });

  it.each(["cancelled", "no_show"] as const)("does not overwrite a reopened enquiry (%s)", async (status) => {
    mocks.lead = {
      ...mocks.lead,
      funnel_stage: "Qualify Lead",
      last_outcome: null,
      next_action_date_text: "2026-12-15",
      cycle: 2,
    };
    await setAppointmentStatus({ id: APPOINTMENT, status });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
    expect(mocks.inserts.some((entry) => entry.table === "lead_stage_events")).toBe(false);
    expect(mocks.inserts.find((entry) => entry.table === "appointment_events")?.values).toMatchObject({ cycle: 1 });
  });

  it("compares the locked cycle even when the new enquiry coincidentally matches the booking state", async () => {
    mocks.lead = { ...mocks.lead, cycle: 2 };
    await setAppointmentStatus({ id: APPOINTMENT, status: "cancelled" });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
    expect(mocks.inserts.some((entry) => entry.table === "lead_stage_events")).toBe(false);
  });

  it("does not restore when the lead's action date moved after the booking", async () => {
    mocks.lead = { ...mocks.lead, next_action_date_text: "2026-12-06" };
    await setAppointmentStatus({ id: APPOINTMENT, status: "cancelled" });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
  });

  it("does not restore a booking that never moved the lead", async () => {
    mocks.existingAppointment = {
      ...mocks.existingAppointment,
      lead_stage_before: null,
      lead_outcome_before: null,
      lead_action_date_before_text: null,
    };
    await setAppointmentStatus({ id: APPOINTMENT, status: "cancelled" });
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
  });
});

describe("rescheduleAppointment across enquiry cycles", () => {
  beforeEach(() => {
    mocks.existingAppointment = {
      id: APPOINTMENT,
      lead_id: LEAD,
      cycle: 1,
      status: "scheduled",
      scheduled_at: new Date("2026-12-05T06:00:00Z"),
    };
    mocks.updatedAppointment = { lead_id: LEAD };
  });

  const input = {
    id: APPOINTMENT,
    date: "2026-12-12",
    time: "10:00",
    duration_mins: 90,
  };

  it("reschedules an earlier-cycle visit without changing the new enquiry's due date", async () => {
    mocks.lead = { ...mocks.lead, cycle: 2 };
    await rescheduleAppointment(input);
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments"]);
    const interaction = mocks.inserts.find((entry) => entry.table === "lead_interactions");
    const event = mocks.inserts.find((entry) => entry.table === "appointment_events");
    expect(interaction?.values).toMatchObject({ cycle: 1, note: "Appointment rescheduled" });
    expect(event?.values).toMatchObject({ cycle: 1, event_type: "rescheduled" });
    expect(mocks.syncAppointment).toHaveBeenCalledWith(APPOINTMENT);
  });

  it("still moves the due date for a current-cycle visit", async () => {
    mocks.lead = { ...mocks.lead, cycle: 1 };
    await rescheduleAppointment(input);
    expect(mocks.updateTable.mock.calls.map(([table]) => table)).toEqual(["appointments", "leads"]);
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ next_action_date: "2026-12-12" }));
  });
});
