import { describe, expect, it } from "vitest";

import type {
  ReminderWorkDateTarget,
  ReminderWorkLoadedTask,
  ReminderWorkMilestone,
  ReminderWorkMilestoneDefinition,
  ReminderWorkShipmentDepartureDateTarget,
} from "@/lib/reminders/work-types";

import { previewWorkDateCorrection } from "./work-date-preview";

const DEPOSIT_MILESTONES: ReminderWorkMilestone[] = [
  "deposit_po_handover",
  "vendor_send",
  "vendor_check",
  "shipping_arrangement",
  "shipping_handover",
];

function milestoneDef(
  milestone: ReminderWorkMilestone,
  replacementEnabled = true,
): ReminderWorkMilestoneDefinition {
  return {
    milestone,
    stage: "post_sales",
    responsibility: null,
    label: milestone,
    description: "",
    offsetDays: null,
    replacementEnabled,
    legacyRuleKey: null,
    sortPosition: 0,
  };
}

function depositTarget(
  actualReceivedOn: string | null,
  historicalAtLaunch = false,
): ReminderWorkDateTarget {
  return {
    kind: "deposit",
    targetKey: "deposit|order-1|episode-1",
    orderId: "order-1",
    reference: "DW-001",
    episodeKey: "episode-1",
    orderPaymentId: null,
    recordId: null,
    updatedAt: null,
    actualReceivedOn,
    historicalAtLaunch,
  };
}

function shipmentTarget(
  category: "curtains" | "blinds" | "mesh",
  actualDepartedOn: string | null,
  historicalAtLaunch = false,
  metadata: Partial<
    Pick<
      ReminderWorkShipmentDepartureDateTarget,
      "orderStatus" | "hasActiveInstallationBooking"
    >
  > = {},
): ReminderWorkShipmentDepartureDateTarget {
  return {
    kind: "shipment_departure",
    targetKey: `shipment_departure|order-1|${category}`,
    orderId: "order-1",
    reference: "DW-001",
    category,
    recordId: null,
    updatedAt: null,
    actualDepartedOn,
    historicalAtLaunch,
    orderStatus: "fulfilment",
    hasActiveInstallationBooking: false,
    ...metadata,
  };
}

function savedTask(
  milestone: ReminderWorkMilestone,
  dueOn: string,
  completed = false,
): ReminderWorkLoadedTask {
  return {
    entityKind: "order",
    entityId: "order-1",
    milestone,
    dueOn,
    action: milestone,
    completion: completed
      ? { status: "completed", source: "manual", at: null, actorProfileId: null }
      : { status: "open" },
  } as ReminderWorkLoadedTask;
}

describe("previewWorkDateCorrection", () => {
  it("previews Singapore calendar deposit offsets 0, 1, 7, 8 and 10", () => {
    const rows = previewWorkDateCorrection({
      target: depositTarget("2026-01-28"),
      nextDate: "2026-01-30",
      tasks: [],
      dateTargets: [],
      milestones: DEPOSIT_MILESTONES.map((milestone) => milestoneDef(milestone)),
    });

    expect(rows.map((row) => row.milestone)).toEqual(DEPOSIT_MILESTONES);
    expect(rows.map((row) => row.nextDueOn)).toEqual([
      "2026-01-30",
      "2026-01-31",
      "2026-02-06",
      "2026-02-07",
      "2026-02-09",
    ]);
    expect(rows.every((row) => row.missingCurrent.length === 0)).toBe(true);
  });

  it("distinguishes a missing current deposit date", () => {
    const rows = previewWorkDateCorrection({
      target: depositTarget(null),
      nextDate: "2026-03-01",
      tasks: [],
      dateTargets: [],
      milestones: [milestoneDef("vendor_check")],
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: "unscheduled",
      currentDueOn: null,
      nextDueOn: "2026-03-08",
      missingCurrent: ["deposit receipt date"],
    });
  });

  it("uses saved open and completed tasks and omits disabled milestones", () => {
    const rows = previewWorkDateCorrection({
      target: depositTarget("2026-01-01"),
      nextDate: "2026-01-03",
      tasks: [
        savedTask("deposit_po_handover", "2026-01-01", true),
        savedTask("vendor_send", "2026-01-02"),
      ],
      dateTargets: [],
      milestones: [
        milestoneDef("deposit_po_handover"),
        milestoneDef("vendor_send"),
        milestoneDef("vendor_check", false),
      ],
    });

    expect(rows.map((row) => row.milestone)).toEqual([
      "deposit_po_handover",
      "vendor_send",
    ]);
    expect(rows[0]).toMatchObject({ state: "completed", currentDueOn: "2026-01-01" });
    expect(rows[1]).toMatchObject({ state: "open", currentDueOn: "2026-01-02", changed: true });
  });

  it("uses the earliest shipment departure for arrival but waits for all before installation", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01"),
      shipmentTarget("blinds", null),
      shipmentTarget("mesh", null),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [],
      dateTargets,
      milestones: [milestoneDef("arrival_inspection"), milestoneDef("installation_booking")],
    });

    expect(rows[0]).toMatchObject({
      milestone: "arrival_inspection",
      currentDueOn: "2026-02-01",
      nextDueOn: "2026-02-01",
      changed: false,
    });
    expect(rows[1]).toMatchObject({
      milestone: "installation_booking",
      currentDueOn: null,
      nextDueOn: null,
      missingCurrent: ["Blinds", "Mesh"],
      missingNext: ["Mesh"],
    });
  });

  it("uses the latest required departure plus four days once every shipment has departed", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01"),
      shipmentTarget("blinds", null),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [],
      dateTargets,
      milestones: [milestoneDef("installation_booking")],
    });

    expect(rows[0]).toMatchObject({
      currentDueOn: null,
      nextDueOn: "2026-02-09",
      missingCurrent: ["Blinds"],
      missingNext: [],
    });
  });

  it("does not recreate or move deposit steps for a historical receipt correction", () => {
    const rows = previewWorkDateCorrection({
      target: depositTarget("2026-10-15", true),
      nextDate: "2026-12-20",
      tasks: [
        savedTask("deposit_po_handover", "2026-11-30", true),
        savedTask("vendor_send", "2026-11-30"),
      ],
      dateTargets: [],
      milestones: DEPOSIT_MILESTONES.map((milestone) => milestoneDef(milestone)),
    });

    expect(rows.map((row) => row.milestone)).toEqual([
      "deposit_po_handover",
      "vendor_send",
    ]);
    expect(rows).toEqual([
      expect.objectContaining({
        milestone: "deposit_po_handover",
        currentDueOn: "2026-11-30",
        nextDueOn: "2026-11-30",
        changed: false,
      }),
      expect.objectContaining({
        milestone: "vendor_send",
        currentDueOn: "2026-11-30",
        nextDueOn: "2026-11-30",
        changed: false,
      }),
    ]);
  });

  it("keeps completed deposit deadlines fixed while open post-launch deadlines move", () => {
    const rows = previewWorkDateCorrection({
      target: depositTarget("2026-01-01"),
      nextDate: "2026-01-03",
      tasks: [
        savedTask("deposit_po_handover", "2026-01-01", true),
        savedTask("vendor_send", "2026-01-02"),
      ],
      dateTargets: [],
      milestones: [
        milestoneDef("deposit_po_handover"),
        milestoneDef("vendor_send"),
      ],
    });

    expect(rows[0]).toMatchObject({
      state: "completed",
      currentDueOn: "2026-01-01",
      nextDueOn: "2026-01-01",
      changed: false,
    });
    expect(rows[1]).toMatchObject({
      state: "open",
      currentDueOn: "2026-01-02",
      nextDueOn: "2026-01-04",
      changed: true,
    });
  });

  it("does not create a historical arrival step that is not part of the current stage", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01", true),
      shipmentTarget("blinds", null, true),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [],
      dateTargets,
      milestones: [milestoneDef("arrival_inspection")],
    });

    expect(rows).toEqual([]);
  });

  it("keeps historical arrival at its current-stage deadline and preserves installation T+4", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01", true),
      shipmentTarget("blinds", "2026-02-03", true),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [
        savedTask("arrival_inspection", "2026-11-30"),
        savedTask("installation_booking", "2026-02-07"),
      ],
      dateTargets,
      milestones: [milestoneDef("arrival_inspection"), milestoneDef("installation_booking")],
    });

    expect(rows[0]).toMatchObject({
      milestone: "arrival_inspection",
      currentDueOn: "2026-11-30",
      nextDueOn: "2026-11-30",
      changed: false,
    });
    expect(rows[1]).toMatchObject({
      milestone: "installation_booking",
      currentDueOn: "2026-02-07",
      nextDueOn: "2026-02-09",
      changed: true,
    });
  });

  it("can create installation T+4 when a historical correction completes the departures", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01", true),
      shipmentTarget("blinds", null, true),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [],
      dateTargets,
      milestones: [milestoneDef("installation_booking")],
    });

    expect(rows).toEqual([
      expect.objectContaining({
        milestone: "installation_booking",
        state: "unscheduled",
        nextDueOn: "2026-02-09",
      }),
    ]);
  });

  it("does not predict installation for an already installed order and preserves open arrival", () => {
    const metadata = {
      orderStatus: "installation_completed",
      hasActiveInstallationBooking: false,
    };
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01", false, metadata),
      shipmentTarget("blinds", null, false, metadata),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [],
      dateTargets,
      milestones: [milestoneDef("arrival_inspection"), milestoneDef("installation_booking")],
    });

    expect(rows.map((row) => row.milestone)).toEqual(["arrival_inspection"]);
    expect(rows[0]).toMatchObject({
      state: "unscheduled",
      currentDueOn: "2026-02-01",
      nextDueOn: "2026-02-01",
    });
  });

  it("does not predict installation when an active booking already exists", () => {
    const metadata = {
      orderStatus: "fulfilment",
      hasActiveInstallationBooking: true,
    };
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01", false, metadata),
      shipmentTarget("blinds", null, false, metadata),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [],
      dateTargets,
      milestones: [milestoneDef("installation_booking")],
    });

    expect(rows).toEqual([]);
  });

  it("does not recreate installation after historical installation completion reaches collection", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01", true),
      shipmentTarget("blinds", "2026-02-03", true),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [savedTask("final_collection", "2026-02-20")],
      dateTargets,
      milestones: [milestoneDef("installation_booking")],
    });

    expect(rows).toEqual([]);
  });

  it("keeps completed shipment reminders fixed while open installation moves with T+4", () => {
    const dateTargets = [
      shipmentTarget("curtains", "2026-02-01"),
      shipmentTarget("blinds", "2026-02-03"),
    ];
    const rows = previewWorkDateCorrection({
      target: dateTargets[1],
      nextDate: "2026-02-05",
      tasks: [
        savedTask("arrival_inspection", "2026-02-01", true),
        savedTask("installation_booking", "2026-02-07"),
      ],
      dateTargets,
      milestones: [milestoneDef("arrival_inspection"), milestoneDef("installation_booking")],
    });

    expect(rows[0]).toMatchObject({
      state: "completed",
      currentDueOn: "2026-02-01",
      nextDueOn: "2026-02-01",
      changed: false,
    });
    expect(rows[1]).toMatchObject({
      state: "open",
      currentDueOn: "2026-02-07",
      nextDueOn: "2026-02-09",
      changed: true,
    });
  });
});
