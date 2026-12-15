import { describe, expect, it } from "vitest";

import type {
  ReminderWorkDateTarget,
  ReminderWorkLoadedTask,
  ReminderWorkMilestone,
  ReminderWorkMilestoneDefinition,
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

function depositTarget(actualReceivedOn: string | null): ReminderWorkDateTarget {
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
  };
}

function shipmentTarget(
  category: "curtains" | "blinds" | "mesh",
  actualDepartedOn: string | null,
): ReminderWorkDateTarget {
  return {
    kind: "shipment_departure",
    targetKey: `shipment_departure|order-1|${category}`,
    orderId: "order-1",
    reference: "DW-001",
    category,
    recordId: null,
    updatedAt: null,
    actualDepartedOn,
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
});
