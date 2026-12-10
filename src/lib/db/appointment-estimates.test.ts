import { beforeEach, describe, expect, it, vi } from "vitest";

import { calculatorDefaults, newCalculatorWindow } from "@/lib/validation/pricing-calculator";

const mocks = vi.hoisted(() => ({
  selectFrom: vi.fn(),
  row: undefined as Record<string, unknown> | undefined,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: { selectFrom: mocks.selectFrom } }));

import { loadEstimate } from "./appointment-estimates";

const APPOINTMENT = "00000000-0000-4000-8000-000000000004";
const LEAD = "00000000-0000-4000-8000-000000000003";

function validRow() {
  return {
    appointment_id: APPOINTMENT,
    worksheet: {
      version: 1,
      values: {
        ...calculatorDefaults,
        rooms: [{
          id: "living",
          label: "Living Room",
          windows: [{ ...newCalculatorWindow("window"), active: true, width: "300" }],
        }],
      },
      override: "2200",
    },
    calculated_price_cents: 240000,
    final_price_cents: 220000,
    net_cost_cents: 120000,
    margin_bps: 4545,
    revision: 2,
    archived_at: null,
    updated_at: new Date("2026-12-10T02:00:00Z"),
    scheduled_at: new Date("2026-12-12T06:00:00Z"),
    status: "scheduled",
    lead_id: LEAD,
    lead_name: "Bren",
    updated_by_name: "Alicia",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.row = validRow();
  mocks.selectFrom.mockImplementation(() => {
    const builder: Record<string, unknown> = {};
    for (const method of ["innerJoin", "leftJoin", "select", "where"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.executeTakeFirst = vi.fn(async () => mocks.row);
    return builder;
  });
});

describe("loadEstimate", () => {
  it("loads the worksheet and metadata for an active estimate", async () => {
    await expect(loadEstimate(APPOINTMENT)).resolves.toMatchObject({
      appointmentId: APPOINTMENT,
      leadId: LEAD,
      leadName: "Bren",
      appointmentStatus: "scheduled",
      override: "2200",
      calculatedPriceCents: 240000,
      finalPriceCents: 220000,
      netCostCents: 120000,
      marginBps: 4545,
      updatedByName: "Alicia",
      revision: 2,
    });
  });

  it.each([undefined, null, "", "not-a-uuid"] as const)("returns null without querying for %s", async (appointmentId) => {
    await expect(loadEstimate(appointmentId)).resolves.toBeNull();
    expect(mocks.selectFrom).not.toHaveBeenCalled();
  });

  it("returns null when the row is missing", async () => {
    mocks.row = undefined;
    await expect(loadEstimate(APPOINTMENT)).resolves.toBeNull();
  });

  it("returns null when the row is archived", async () => {
    mocks.row = { ...validRow(), archived_at: new Date("2026-12-10T03:00:00Z") };
    await expect(loadEstimate(APPOINTMENT)).resolves.toBeNull();
  });

  it.each([
    ["not an object" as unknown as Record<string, unknown>],
    [{ version: 2, values: calculatorDefaults, override: null }],
    [{ version: 1, values: { ...calculatorDefaults, rooms: "bad" }, override: null }],
  ])("returns null for an unparseable worksheet", async (worksheet) => {
    mocks.row = { ...validRow(), worksheet };
    await expect(loadEstimate(APPOINTMENT)).resolves.toBeNull();
  });
});
