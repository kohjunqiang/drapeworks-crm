import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CalcAssumptions } from "@/lib/pricing/calculator";
import { CURTAIN_RATE_KEYS, type CurtainRates } from "@/lib/pricing/curtain-package-rules";
import { finalQuoteMetrics, quickQuote, type QuickQuoteData } from "@/lib/pricing/quick-quote";
import { calculatorDefaults, newCalculatorWindow, type CalculatorValues } from "@/lib/validation/pricing-calculator";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  loadQuickQuoteData: vi.fn(),
  transaction: vi.fn(),
  selectFrom: vi.fn(),
  insertInto: vi.fn(),
  updateTable: vi.fn(),
  appointment: undefined as Record<string, unknown> | undefined,
  newest: undefined as { id: string } | undefined,
  existing: undefined as Record<string, unknown> | undefined,
  listRows: undefined as Record<string, unknown>[] | undefined,
  appointmentSelects: 0,
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  updates: [] as { table: string; values: Record<string, unknown> }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/quick-quote", () => ({ loadQuickQuoteData: mocks.loadQuickQuoteData }));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    transaction: mocks.transaction,
    selectFrom: mocks.selectFrom,
    insertInto: mocks.insertInto,
    updateTable: mocks.updateTable,
  },
}));

import { attachEstimate, listAttachableAppointments, removeEstimate } from "./appointment-estimates";

const OWNER = "00000000-0000-4000-8000-000000000002";
const LEAD = "00000000-0000-4000-8000-000000000003";
const APPOINTMENT = "00000000-0000-4000-8000-000000000004";
const OTHER_APPOINTMENT = "00000000-0000-4000-8000-000000000005";

const assumptions: CalcAssumptions = {
  fxSgdToRmb: 53000,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
  bundleDiscountBps: 2000,
  styleMultiplier: 20000,
  handymanSingleSgdCents: 6000,
  handymanDoubleSgdCents: 10000,
  handymanBlindsSgdCents: 8000,
  seaFreightRmbCentsPerM3: 40000,
  airFreightRateBps: 6000,
  airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 140000,
  meshAirFreightCapRmbCents: 400000,
  trackCostRmbCentsPerM: 2500,
};
const rates = Object.fromEntries(CURTAIN_RATE_KEYS.map((key) => [key, 5000])) as CurtainRates;
const pricingData: QuickQuoteData = {
  options: [
    { id: "day", name: "Essential", category: "Day", productLine: "curtain", costRmbCents: 2500, saleSgdCents: 6000 },
    { id: "night", name: "Performance", category: "Night", productLine: "curtain", costRmbCents: 4500, saleSgdCents: 12000 },
  ],
  config: {
    assumptions,
    curtainRates: rates,
    minMarginBps: 3500,
    minMarginCarousellBps: 3000,
    addonCatalogue: [],
  },
  packages: [],
  combos: [],
};

function worksheet(): CalculatorValues {
  return {
    ...calculatorDefaults,
    rooms: [{
      id: "living",
      label: "Living Room",
      windows: [{
        ...newCalculatorWindow("window"),
        active: true,
        width: "300",
        dayId: "day",
        nightId: "night",
      }],
    }],
  };
}

function payloadFor(values: CalculatorValues, override: string | null = null, expectedRevision: number | null = null) {
  const result = quickQuote(values, pricingData);
  return {
    appointmentId: APPOINTMENT,
    values,
    override,
    expectedCalculatedCents: result.quote.discountedSaleSgdCents,
    expectedNetCostCents: result.quote.netCostSgdCents,
    expectedRevision,
  };
}

function selectBuilder(result: unknown) {
  const builder: Record<string, unknown> = {};
  for (const method of ["innerJoin", "leftJoin", "select", "where", "orderBy", "limit", "forUpdate"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.executeTakeFirst = vi.fn(async () => result);
  builder.execute = vi.fn(async () => Array.isArray(result) ? result : []);
  return builder;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.appointment = {
    id: APPOINTMENT,
    lead_id: LEAD,
    status: "scheduled",
    is_archived: false,
  };
  mocks.newest = { id: APPOINTMENT };
  mocks.existing = undefined;
  mocks.listRows = undefined;
  mocks.appointmentSelects = 0;
  mocks.inserts = [];
  mocks.updates = [];
  mocks.requireRole.mockResolvedValue({ user: { id: OWNER }, profile: { id: OWNER, role: "consultant" } });
  mocks.loadQuickQuoteData.mockResolvedValue(pricingData);
  mocks.selectFrom.mockImplementation((table: string) => {
    if (table === "appointments") {
      if (mocks.listRows) return selectBuilder(mocks.listRows);
      mocks.appointmentSelects += 1;
      return selectBuilder(mocks.appointmentSelects === 1 ? mocks.appointment : mocks.newest);
    }
    if (table === "appointment_estimates") return selectBuilder(mocks.existing);
    return selectBuilder(undefined);
  });
  mocks.insertInto.mockImplementation((table: string) => ({
    values: (values: Record<string, unknown>) => {
      mocks.inserts.push({ table, values });
      return { execute: vi.fn().mockResolvedValue([]) };
    },
  }));
  mocks.updateTable.mockImplementation((table: string) => ({
    set: (values: Record<string, unknown>) => {
      mocks.updates.push({ table, values });
      return {
        where: vi.fn(() => ({ execute: vi.fn().mockResolvedValue([]) })),
      };
    },
  }));
  mocks.transaction.mockReturnValue({
    execute: (callback: (trx: unknown) => Promise<unknown>) => callback({
      selectFrom: mocks.selectFrom,
      insertInto: mocks.insertInto,
      updateTable: mocks.updateTable,
    }),
  });
});

describe("attachEstimate", () => {
  it("stores only server-recomputed cents for a complete worksheet", async () => {
    const values = worksheet();
    const result = quickQuote(values, pricingData);
    const metrics = finalQuoteMetrics(
      result.quote.discountedSaleSgdCents,
      result.quote.netCostSgdCents,
      "2200",
      result.complete,
    );
    const response = await attachEstimate({
      ...payloadFor(values, "2200"),
      calculatedPriceCents: 1,
      finalPriceCents: 1,
      netCostCents: 1,
      marginBps: 0,
    });

    expect(response).toEqual({ ok: true, appointmentId: APPOINTMENT, revision: 1 });
    expect(mocks.inserts).toHaveLength(1);
    expect(mocks.inserts[0]).toMatchObject({
      table: "appointment_estimates",
      values: {
        appointment_id: APPOINTMENT,
        calculated_price_cents: result.quote.discountedSaleSgdCents,
        final_price_cents: metrics.cents,
        net_cost_cents: result.quote.netCostSgdCents,
        margin_bps: metrics.margin,
        revision: 1,
        archived_at: null,
        created_by: OWNER,
        updated_by: OWNER,
      },
    });
    expect(mocks.inserts[0].values.worksheet).toMatchObject({
      version: 1,
      override: "2200",
      values: expect.objectContaining({ rooms: expect.any(Array) }),
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/queue");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/leads");
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/leads/${LEAD}`);
  });

  it("returns prices_changed for tampered expected cents and writes nothing", async () => {
    const payload = payloadFor(worksheet());
    const response = await attachEstimate({
      ...payload,
      expectedCalculatedCents: payload.expectedCalculatedCents + 1,
    });

    expect(response).toEqual({ ok: false, code: "prices_changed" });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it("rejects an incomplete worksheet and invalid overrides without writing", async () => {
    const incomplete = worksheet();
    incomplete.rooms[0].windows[0].width = "";
    await expect(attachEstimate(payloadFor(incomplete))).resolves.toEqual(
      expect.objectContaining({ ok: false, code: "incomplete" }),
    );

    for (const override of ["0", "1.234"]) {
      await expect(attachEstimate(payloadFor(worksheet(), override))).resolves.toEqual(
        expect.objectContaining({ ok: false, code: "incomplete" }),
      );
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it("returns cap-specific invalid_input messages instead of throwing", async () => {
    const cases: Array<[string, (input: CalculatorValues) => void]> = [
      ["Estimates can hold at most 40 rooms", (input) => {
        input.rooms = Array.from({ length: 41 }, (_, index) => ({
          id: `room-${index}`,
          label: "Room",
          windows: [newCalculatorWindow(`window-${index}`)],
        }));
      }],
      ["Estimates can hold at most 10 coverings per room", (input) => {
        input.rooms[0].windows = Array.from({ length: 11 }, (_, index) => newCalculatorWindow(`window-${index}`));
      }],
      ["Estimates can hold at most 20 add-ons per covering", (input) => {
        input.rooms[0].windows[0].addonIds = Array.from({ length: 21 }, (_, index) => `addon-${index}`);
      }],
    ];

    for (const [message, mutate] of cases) {
      const input = worksheet();
      mutate(input);
      await expect(attachEstimate(payloadFor(input))).resolves.toEqual({ ok: false, code: "invalid_input", message });
    }
    expect(mocks.loadQuickQuoteData).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("returns generic invalid_input for malformed attach input instead of throwing", async () => {
    await expect(attachEstimate({})).resolves.toEqual({
      ok: false,
      code: "invalid_input",
      message: "That worksheet could not be read.",
    });
    expect(mocks.loadQuickQuoteData).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "no_show"] as const)("rejects a %s appointment", async (status) => {
    mocks.appointment = { ...mocks.appointment!, status };
    await expect(attachEstimate(payloadFor(worksheet()))).resolves.toEqual(
      expect.objectContaining({ ok: false, code: "appointment_unavailable" }),
    );
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it("rejects an archived lead", async () => {
    mocks.appointment = { ...mocks.appointment!, is_archived: true };
    await expect(attachEstimate(payloadFor(worksheet()))).resolves.toEqual(
      expect.objectContaining({ ok: false, code: "appointment_unavailable" }),
    );
    expect(mocks.inserts).toEqual([]);
  });

  it("rejects an appointment that is not the lead's newest", async () => {
    mocks.newest = { id: OTHER_APPOINTMENT };
    await expect(attachEstimate(payloadFor(worksheet()))).resolves.toEqual(
      expect.objectContaining({ ok: false, code: "appointment_unavailable" }),
    );
    expect(mocks.inserts).toEqual([]);
  });

  it("returns estimate_changed with current values on a revision mismatch", async () => {
    mocks.existing = {
      id: "estimate-row",
      final_price_cents: 210000,
      updated_at: new Date("2026-12-10T02:00:00Z"),
      updated_by_name: "Alicia",
      revision: 2,
      archived_at: null,
    };
    const response = await attachEstimate(payloadFor(worksheet(), null, 1));

    expect(response).toEqual({
      ok: false,
      code: "estimate_changed",
      current: {
        finalPriceCents: 210000,
        updatedAt: new Date("2026-12-10T02:00:00Z"),
        updatedByName: "Alicia",
        revision: 2,
      },
    });
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it("requires null expected revision when no estimate row exists", async () => {
    const response = await attachEstimate(payloadFor(worksheet(), null, 1));

    expect(response).toEqual({ ok: false, code: "estimate_changed", current: null });
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it("updates with revision + 1 when the expected revision matches", async () => {
    mocks.existing = {
      id: "estimate-row",
      final_price_cents: 210000,
      updated_at: new Date("2026-12-10T02:00:00Z"),
      updated_by_name: "Alicia",
      revision: 2,
      archived_at: null,
    };
    const response = await attachEstimate(payloadFor(worksheet(), null, 2));

    expect(response).toEqual({ ok: true, appointmentId: APPOINTMENT, revision: 3 });
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toHaveLength(1);
    expect(mocks.updates[0]).toMatchObject({
      table: "appointment_estimates",
      values: { revision: 3, archived_at: null, updated_by: OWNER },
    });
  });

  it("writes only to appointment_estimates, never lead, appointment or event tables", async () => {
    await expect(attachEstimate(payloadFor(worksheet()))).resolves.toMatchObject({ ok: true });

    expect(mocks.inserts.map((entry) => entry.table)).toEqual(["appointment_estimates"]);
    expect(mocks.updates.map((entry) => entry.table)).toEqual([]);
    for (const forbidden of ["leads", "lead_interactions", "lead_stage_events", "appointment_events", "appointments"]) {
      expect(mocks.inserts.some((entry) => entry.table === forbidden)).toBe(false);
      expect(mocks.updates.some((entry) => entry.table === forbidden)).toBe(false);
    }
  });
});

describe("removeEstimate", () => {
  const existingEstimate = () => ({
    id: "estimate-row",
    final_price_cents: 210000,
    updated_at: new Date("2026-12-10T02:00:00Z"),
    updated_by_name: "Alicia",
    revision: 2,
    archived_at: null,
    lead_id: LEAD,
  });

  it("increments revision when archiving, and re-attach with null increments it again", async () => {
    mocks.existing = existingEstimate();
    const removed = await removeEstimate({ appointmentId: APPOINTMENT, expectedRevision: 2 });

    expect(removed).toEqual({ ok: true, appointmentId: APPOINTMENT, revision: 3 });
    expect(mocks.updates[0]).toMatchObject({
      table: "appointment_estimates",
      values: { archived_at: expect.any(Date), updated_by: OWNER, revision: 3 },
    });

    mocks.updates = [];
    mocks.existing = {
      ...existingEstimate(),
      revision: 3,
      archived_at: new Date("2026-12-10T03:00:00Z"),
    };
    const attached = await attachEstimate(payloadFor(worksheet(), null, null));

    expect(attached).toEqual({ ok: true, appointmentId: APPOINTMENT, revision: 4 });
    expect(mocks.updates[0]).toMatchObject({
      table: "appointment_estimates",
      values: { revision: 4, archived_at: null, updated_by: OWNER },
    });
  });

  it("returns estimate_changed with null current for a stale update after removal", async () => {
    mocks.existing = {
      ...existingEstimate(),
      revision: 3,
      archived_at: new Date("2026-12-10T03:00:00Z"),
    };
    const response = await attachEstimate(payloadFor(worksheet(), null, 2));

    expect(response).toEqual({ ok: false, code: "estimate_changed", current: null });
    expect(mocks.inserts).toEqual([]);
    expect(mocks.updates).toEqual([]);
  });

  it("rejects removing an already archived row", async () => {
    mocks.existing = existingEstimate();
    await expect(removeEstimate({ appointmentId: APPOINTMENT, expectedRevision: 2 }))
      .resolves.toEqual({ ok: true, appointmentId: APPOINTMENT, revision: 3 });

    mocks.existing = {
      ...existingEstimate(),
      revision: 3,
      archived_at: new Date("2026-12-10T03:00:00Z"),
    };
    await expect(removeEstimate({ appointmentId: APPOINTMENT, expectedRevision: 3 }))
      .resolves.toEqual({ ok: false, code: "estimate_changed", current: null });
    expect(mocks.updates).toHaveLength(1);
  });

  it("uses the same revision guard", async () => {
    mocks.existing = existingEstimate();
    await expect(removeEstimate({ appointmentId: APPOINTMENT, expectedRevision: 1 })).resolves.toEqual({
      ok: false,
      code: "estimate_changed",
      current: {
        finalPriceCents: 210000,
        updatedAt: new Date("2026-12-10T02:00:00Z"),
        updatedByName: "Alicia",
        revision: 2,
      },
    });
    expect(mocks.updates).toEqual([]);
  });

  it("returns estimate_changed with null current for a missing row", async () => {
    mocks.existing = undefined;
    await expect(removeEstimate({ appointmentId: APPOINTMENT, expectedRevision: 1 })).resolves.toEqual({
      ok: false,
      code: "estimate_changed",
      current: null,
    });
    expect(mocks.updates).toEqual([]);
  });

  it("returns invalid_input for malformed remove input instead of throwing", async () => {
    await expect(removeEstimate({ appointmentId: "not-a-uuid", expectedRevision: 1 })).resolves.toEqual({
      ok: false,
      code: "invalid_input",
      message: "That worksheet could not be read.",
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe("listAttachableAppointments", () => {
  it("treats invalid picker input as no query instead of throwing", async () => {
    mocks.listRows = [];
    await expect(listAttachableAppointments({ query: "x".repeat(81) })).resolves.toEqual({
      ok: true,
      appointments: [],
    });
  });

  it("maps attachable rows, ownership and the active estimate summary", async () => {
    mocks.listRows = [
      {
        appointment_id: APPOINTMENT,
        lead_id: LEAD,
        lead_name: "Bren",
        scheduled_at: new Date("2026-12-12T06:00:00Z"),
        development: "Seaside Residences",
        status: "scheduled",
        assigned_consultant_id: OWNER,
        estimate_final_price_cents: 220000,
        estimate_updated_at: new Date("2026-12-10T02:00:00Z"),
        estimate_revision: 4,
        estimate_updated_by_name: "Alicia",
      },
      {
        appointment_id: OTHER_APPOINTMENT,
        lead_id: "00000000-0000-4000-8000-000000000006",
        lead_name: "Robin",
        scheduled_at: new Date("2026-12-11T06:00:00Z"),
        development: null,
        status: "completed",
        assigned_consultant_id: "00000000-0000-4000-8000-000000000007",
        estimate_final_price_cents: null,
        estimate_updated_at: null,
        estimate_revision: null,
        estimate_updated_by_name: null,
      },
    ];

    const response = await listAttachableAppointments({ query: "Bre" });

    expect(response).toEqual({
      ok: true,
      appointments: [
        {
          appointmentId: APPOINTMENT,
          leadId: LEAD,
          leadName: "Bren",
          scheduledAt: new Date("2026-12-12T06:00:00Z"),
          development: "Seaside Residences",
          status: "scheduled",
          isMine: true,
          existingEstimate: {
            finalPriceCents: 220000,
            updatedAt: new Date("2026-12-10T02:00:00Z"),
            updatedByName: "Alicia",
            revision: 4,
          },
        },
        {
          appointmentId: OTHER_APPOINTMENT,
          leadId: "00000000-0000-4000-8000-000000000006",
          leadName: "Robin",
          scheduledAt: new Date("2026-12-11T06:00:00Z"),
          development: null,
          status: "completed",
          isMine: false,
          existingEstimate: null,
        },
      ],
    });
  });
});

describe("role guards", () => {
  it("propagates requireRole refusal for list, attach and remove before any work", async () => {
    mocks.requireRole.mockRejectedValue(new Error("forbidden"));

    await expect(listAttachableAppointments({})).rejects.toThrow("forbidden");
    await expect(attachEstimate(payloadFor(worksheet()))).rejects.toThrow("forbidden");
    await expect(removeEstimate({ appointmentId: APPOINTMENT, expectedRevision: 1 })).rejects.toThrow("forbidden");
    expect(mocks.loadQuickQuoteData).not.toHaveBeenCalled();
    expect(mocks.selectFrom).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});
