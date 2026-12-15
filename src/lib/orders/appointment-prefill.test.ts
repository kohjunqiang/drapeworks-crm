import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  selectFrom: vi.fn(),
  loadCustomerPrefill: vi.fn(),
  row: undefined as Record<string, unknown> | undefined,
  whereArgs: [] as unknown[][],
  refArgs: [] as unknown[][],
  joinRefs: [] as unknown[][],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: { selectFrom: mocks.selectFrom } }));
vi.mock("@/lib/leads/live-lead", () => ({ liveLeadSql: () => ({ live: true }) }));
vi.mock("@/lib/orders/consultation-customers", () => ({
  consultationFirstJobGateSql: () => ({ gate: true }),
  loadCustomerPrefill: mocks.loadCustomerPrefill,
}));

import { loadAppointmentPrefill } from "./appointment-prefill";

const APPOINTMENT = "00000000-0000-4000-8000-000000000010";
const LEAD = "00000000-0000-4000-8000-000000000020";
const CUSTOMER = "00000000-0000-4000-8000-000000000030";
const REMEMBERED_CUSTOMER = "00000000-0000-4000-8000-000000000040";

function selectChain(row: Record<string, unknown> | undefined) {
  type Chain = Record<string, unknown>;
  const chain: Chain = {};
  type JoinChain = {
    onRef: (...args: unknown[]) => JoinChain;
    on: (...args: unknown[]) => JoinChain;
  };
  const join: JoinChain = {
    onRef: (...args) => { mocks.joinRefs.push(args); return join; },
    on: () => join,
  };
  chain.innerJoin = vi.fn((...args: unknown[]) => {
    const callback = args.find((arg) => typeof arg === "function") as ((input: typeof join) => unknown) | undefined;
    callback?.(join);
    return chain;
  });
  chain.select = vi.fn(() => chain);
  chain.where = vi.fn((...args: unknown[]) => { mocks.whereArgs.push(args); return chain; });
  chain.whereRef = vi.fn((...args: unknown[]) => { mocks.refArgs.push(args); return chain; });
  chain.orderBy = vi.fn(() => chain);
  chain.executeTakeFirst = vi.fn(async () => row);
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.row = undefined;
  mocks.whereArgs = [];
  mocks.refArgs = [];
  mocks.joinRefs = [];
  mocks.selectFrom.mockImplementation(() => selectChain(mocks.row));
  mocks.loadCustomerPrefill.mockResolvedValue({
    customerId: CUSTOMER,
    customer: { name: "Remembered Customer", mobile: "90000000" },
  });
});

describe("loadAppointmentPrefill stale booking links", () => {
  it("fails a malformed appointment link without touching the database or the remembered customer", async () => {
    await expect(loadAppointmentPrefill("not-a-uuid", undefined, CUSTOMER, "curtain"))
      .resolves.toEqual({ prefill: undefined, staleBookingLink: true });
    expect(mocks.selectFrom).not.toHaveBeenCalled();
    expect(mocks.loadCustomerPrefill).not.toHaveBeenCalled();
  });

  it("fails a missing/ineligible appointment without falling back to the remembered customer", async () => {
    await expect(loadAppointmentPrefill(APPOINTMENT, undefined, CUSTOMER, "mesh"))
      .resolves.toEqual({ prefill: undefined, staleBookingLink: true });
    expect(mocks.whereArgs).toContainEqual(["appointments.status", "=", "scheduled"]);
    expect(mocks.refArgs).toContainEqual(["appointments.cycle", "=", "leads.cycle"]);
    expect(mocks.loadCustomerPrefill).not.toHaveBeenCalled();
  });

  it("fails a missing/ineligible lead booking without falling back to the remembered customer", async () => {
    await expect(loadAppointmentPrefill(undefined, LEAD, CUSTOMER, "curtain"))
      .resolves.toEqual({ prefill: undefined, staleBookingLink: true });
    expect(mocks.joinRefs).toContainEqual(["appointments.cycle", "=", "leads.cycle"]);
    expect(mocks.loadCustomerPrefill).not.toHaveBeenCalled();
  });
});

describe("loadAppointmentPrefill booking identity", () => {
  it.each(["curtain", "mesh"] as const)("returns the booked customer on the %s path even when another customer is remembered", async (product) => {
    mocks.row = {
      appointment_id: APPOINTMENT,
      lead_id: LEAD,
      customer_id: CUSTOMER,
      customer_name: "Booked Customer",
      customer_salutation: "Mdm",
      customer_mobile: "91234567",
      customer_email: "booked@example.com",
      development: "Booked Development",
      address: "1 Booked Road",
    };
    const result = await loadAppointmentPrefill(APPOINTMENT, undefined, REMEMBERED_CUSTOMER, product);
    expect(result).toEqual({
      staleBookingLink: false,
      prefill: {
        id: APPOINTMENT,
        leadId: LEAD,
        customerId: CUSTOMER,
        customer: {
          name: "Booked Customer",
          salutation: "Mdm",
          mobile: "91234567",
          email: "booked@example.com",
        },
        development: "Booked Development",
        address: "1 Booked Road",
      },
    });
    expect(mocks.loadCustomerPrefill).not.toHaveBeenCalled();
  });

  it("recovers the current scheduled appointment when only the lead link is carried", async () => {
    mocks.row = {
      id: LEAD,
      development: "Lead Development",
      customer_id: CUSTOMER,
      customer_name: "Booked Customer",
      customer_salutation: null,
      customer_mobile: "91234567",
      customer_email: null,
      appointment_id: APPOINTMENT,
      appointment_address: "1 Booked Road",
      appointment_development: null,
    };
    const result = await loadAppointmentPrefill(undefined, LEAD, CUSTOMER, "mesh");
    expect(result.prefill).toMatchObject({
      id: APPOINTMENT,
      leadId: LEAD,
      customerId: CUSTOMER,
      development: "Lead Development",
      address: "1 Booked Road",
    });
  });
});
