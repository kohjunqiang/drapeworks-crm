import { describe, expect, it } from "vitest";

import {
  deriveReminderWorkAlert,
  evaluateReminderWorkAssignment,
  evaluateReminderWorkClaim,
  filterReminderWorkTasks,
  generateReminderWork,
  reminderWorkStateKeyOf,
} from "./work-engine";
import type {
  ReminderWorkGenerationInput,
  ReminderWorkLeadInput,
  ReminderWorkMilestone,
  ReminderWorkOrderInput,
  ReminderWorkShipmentInput,
  ReminderWorkTask,
  ReminderWorkTaskStateInput,
} from "./work-types";

const TODAY = "2026-11-30";
const ALL_MILESTONES: readonly ReminderWorkMilestone[] = [
  "lead_scheduled_action",
  "appointment_prepare",
  "appointment_followup",
  "deposit_po_handover",
  "vendor_send",
  "vendor_check",
  "shipping_arrangement",
  "shipping_handover",
  "arrival_inspection",
  "installation_booking",
  "final_collection",
];

function input(
  overrides: Partial<ReminderWorkGenerationInput> = {},
): ReminderWorkGenerationInput {
  return {
    today: TODAY,
    pilotEnabled: true,
    enabledMilestones: ALL_MILESTONES,
    coverage: [],
    leads: [],
    orders: [],
    ...overrides,
  };
}

function leadFixture(
  overrides: Partial<ReminderWorkLeadInput> = {},
): ReminderWorkLeadInput {
  return {
    id: "lead-1",
    cycle: 1,
    customerName: "QA Lead",
    reference: "L-001",
    funnelStage: "Activate Lead – Short Term",
    lastOutcome: "No Response",
    nextActionDate: TODAY,
    appointments: [],
    followupCompletions: [],
    ...overrides,
  };
}

function orderFixture(
  overrides: Partial<ReminderWorkOrderInput> = {},
): ReminderWorkOrderInput {
  return {
    id: "order-1",
    customerName: "QA Customer",
    reference: "DW-001",
    stage: "order",
    isDraft: false,
    currentStatus: "installation_completed",
    deposit: { episodeKey: "deposit-episode-1", actualReceivedOn: "2026-11-01" },
    currentPoFilesComplete: true,
    evidence: {},
    shipments: [],
    activeInstallationBookingAt: null,
    installationCompletedAt: null,
    outstandingCents: 5000,
    ...overrides,
  };
}

function shipmentFixture(
  overrides: Partial<ReminderWorkShipmentInput> = {},
): ReminderWorkShipmentInput {
  return {
    category: "curtains",
    required: true,
    hasRequiredDetails: true,
    actualDepartedOn: "2026-11-01",
    arrivedCheckedAt: null,
    ...overrides,
  };
}

function byMilestone(tasks: ReminderWorkTask[]) {
  return new Map(tasks.map((task) => [task.milestone, task]));
}

describe("generateReminderWork lead actions", () => {
  it("returns no replacement work while the pilot or milestone is disabled", () => {
    const lead = leadFixture();
    expect(generateReminderWork(input({ pilotEnabled: false, leads: [lead] })).tasks).toEqual([]);
    expect(
      generateReminderWork(
        input({ enabledMilestones: ["appointment_prepare"], leads: [lead] }),
      ).tasks,
    ).toEqual([]);
  });

  it("retains a live dated lead action with a stable due-independent identity", () => {
    const first = generateReminderWork(input({ leads: [leadFixture()] })).tasks.find(
      (task) => task.milestone === "lead_scheduled_action",
    );
    expect(first).toBeDefined();
    expect(first!.action).toBe("Follow-Up");
    expect(first!.responsibility).toBe("lead_intake");
    expect(first!.group).toBe("today");

    const moved = generateReminderWork(
      input({ leads: [leadFixture({ nextActionDate: "2026-12-04" })] }),
    ).tasks.find((task) => task.milestone === "lead_scheduled_action");
    expect(moved!.stateKey).toBe(first!.stateKey);
    expect(moved!.dueOn).toBe("2026-12-04");
    expect(moved!.group).toBe("upcoming");
  });

  it("uses intake before booking and consultation sales from booking", () => {
    const intake = generateReminderWork(input({ leads: [leadFixture()] })).tasks[0];
    expect(intake.responsibility).toBe("lead_intake");

    const booked = generateReminderWork(
      input({
        leads: [
          leadFixture({
            funnelStage: "Book Appointment",
            lastOutcome: "Appointment Booked",
          }),
        ],
      }),
    ).tasks.find((task) => task.milestone === "lead_scheduled_action");
    expect(booked!.responsibility).toBe("consultation_sales");
  });

  it("suppresses closed, archived and deposited lead work", () => {
    for (const overrides of [
      { funnelStage: "Won" as const },
      { funnelStage: "Lost" as const },
      { funnelStage: "Not Qualified" as const },
      { lastOutcome: "Customer Declined" as const },
      { isArchived: true },
      { hasDepositOrder: true },
    ]) {
      expect(
        generateReminderWork(input({ leads: [leadFixture(overrides)] })).tasks,
      ).toEqual([]);
      expect(
        generateReminderWork(
          input({
            leads: [
              leadFixture({
                ...overrides,
                appointments: [
                  {
                    id: "closed-appt",
                    cycle: 1,
                    status: "scheduled",
                    scheduledAt: "2026-11-30T02:00:00Z",
                  },
                ],
              }),
            ],
          }),
        ).tasks,
      ).toEqual([]);
    }
  });
});

describe("appointment preparation", () => {
  const appointment = {
    id: "appt-1",
    cycle: 1,
    status: "scheduled" as const,
    scheduledAt: "2026-11-30T02:00:00Z",
  };

  it("is a confirm alert on day -1 and an attend alert on day 0 with one stable task", () => {
    const lead = leadFixture({
      funnelStage: "Attend Appointment",
      lastOutcome: "Appointment Booked",
      nextActionDate: null,
      appointments: [appointment],
    });
    const confirm = generateReminderWork(
      input({
        today: "2026-11-29",
        enabledMilestones: ["appointment_prepare"],
        leads: [lead],
      }),
    ).tasks[0];
    expect(confirm.action).toBe("Confirm appointment");
    expect(confirm.dueOn).toBe("2026-11-29");
    expect(confirm.schedule.checkpointDates).toEqual(["2026-11-29", "2026-11-30"]);

    const attend = generateReminderWork(
      input({
        today: "2026-11-30",
        enabledMilestones: ["appointment_prepare"],
        leads: [lead],
      }),
    ).tasks[0];
    expect(attend.action).toBe("Attend appointment");
    expect(attend.dueOn).toBe("2026-11-30");
    expect(attend.stateKey).toBe(confirm.stateKey);
  });

  it("moves on reschedule and disappears on cancellation or no-show", () => {
    const baseLead = leadFixture({
      nextActionDate: null,
      appointments: [appointment],
    });
    const original = generateReminderWork(
      input({ enabledMilestones: ["appointment_prepare"], leads: [baseLead] }),
    ).tasks[0];
    const rescheduled = generateReminderWork(
      input({
        enabledMilestones: ["appointment_prepare"],
        leads: [
          leadFixture({
            nextActionDate: null,
            appointments: [{ ...appointment, scheduledAt: "2026-12-02T02:00:00Z" }],
          }),
        ],
      }),
    ).tasks[0];
    expect(rescheduled.stateKey).toBe(original.stateKey);
    expect(rescheduled.schedule.checkpointDates).toEqual(["2026-12-01", "2026-12-02"]);

    for (const status of ["cancelled", "no_show"] as const) {
      expect(
        generateReminderWork(
          input({
            enabledMilestones: ["appointment_prepare"],
            leads: [
              leadFixture({
                nextActionDate: null,
                appointments: [{ ...appointment, status }],
              }),
            ],
          }),
        ).tasks,
      ).toEqual([]);
    }
  });

  it("derives a completed preparation task from a completed appointment", () => {
    const task = generateReminderWork(
      input({
        enabledMilestones: ["appointment_prepare"],
        leads: [
          leadFixture({
            nextActionDate: null,
            appointments: [
              {
                ...appointment,
                status: "completed",
                completedAt: "2026-11-30T03:00:00Z",
              },
            ],
          }),
        ],
      }),
    ).tasks[0];
    expect(task.completion).toMatchObject({
      status: "completed",
      source: "source_evidence",
      at: "2026-11-30T03:00:00Z",
    });
    expect(filterReminderWorkTasks([task])).toEqual([]);
    expect(filterReminderWorkTasks([task], { includeCompleted: true })).toHaveLength(1);
  });

  it("suppresses only the lead action that matches the scheduled appointment", () => {
    const lead = leadFixture({
      funnelStage: "Attend Appointment",
      lastOutcome: "Appointment Booked",
      nextActionDate: "2026-11-30",
      appointments: [appointment],
    });
    const tasks = generateReminderWork(input({ leads: [lead] })).tasks;
    expect(tasks.some((task) => task.milestone === "appointment_prepare")).toBe(true);
    expect(tasks.some((task) => task.milestone === "lead_scheduled_action")).toBe(false);

    const unrelated = generateReminderWork(
      input({ leads: [leadFixture({ ...lead, nextActionDate: "2026-11-27" })] }),
    ).tasks;
    expect(unrelated.some((task) => task.milestone === "lead_scheduled_action")).toBe(true);
  });
});

describe("post-consultation follow-up checkpoints", () => {
  const completedAppointment = {
    id: "appt-done",
    cycle: 1,
    status: "completed" as const,
    scheduledAt: "2026-11-01T02:00:00Z",
    completedAt: "2026-11-01T04:00:00Z",
  };
  const followupLead = leadFixture({
    funnelStage: "Send Quotation",
    lastOutcome: "Awaiting Customer",
    nextActionDate: null,
    appointments: [completedAppointment],
  });

  it("keeps only the earliest outstanding checkpoint and ages it from the original visit", () => {
    const result = generateReminderWork(
      input({
        today: "2026-11-20",
        enabledMilestones: ["appointment_followup"],
        leads: [followupLead],
      }),
    );
    expect(result.tasks).toHaveLength(1);
    const task = result.tasks[0];
    expect(task.dueOn).toBe("2026-11-02");
    expect(task.elapsedDays).toBe(19);
    expect(task.overdueDays).toBe(18);
    expect(task.group).toBe("overdue");
    expect(task.escalated).toBe(true);
    expect(task.schedule.checkpointDates).toEqual([
      "2026-11-02",
      "2026-11-05",
      "2026-11-08",
      "2026-11-16",
      "2026-12-01",
    ]);
  });

  it("uses the latest current-cycle visit and its actual Singapore completion date", () => {
    const result = generateReminderWork(
      input({
        today: "2026-11-03",
        enabledMilestones: ["appointment_followup"],
        leads: [
          leadFixture({
            nextActionDate: null,
            appointments: [
              {
                id: "wrong-cycle",
                cycle: 0,
                status: "completed",
                scheduledAt: "2026-12-01T02:00:00Z",
                completedAt: "2026-12-01T02:00:00Z",
              },
              {
                id: "current-cycle",
                cycle: 1,
                status: "completed",
                scheduledAt: "2026-11-01T10:00:00Z",
                completedAt: "2026-11-01T17:30:00Z",
              },
            ],
          }),
        ],
      }),
    );
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0].entityId).toBe("current-cycle");
    expect(result.tasks[0].anchorDate).toBe("2026-11-02");
    expect(result.tasks[0].dueOn).toBe("2026-11-03");
    expect(result.tasks[0].group).toBe("today");
  });

  it("logging clears checkpoints through today and creates the next distinct checkpoint", () => {
    const result = generateReminderWork(
      input({
        today: "2026-11-20",
        enabledMilestones: ["appointment_followup"],
        leads: [
          {
            ...followupLead,
            followupCompletions: [
              { at: "2026-11-20T02:00:00Z", actorProfileId: "agent-1" },
            ],
          },
        ],
      }),
    );
    const open = result.tasks.filter((task) => task.completion.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0].dueOn).toBe("2026-12-01");
    expect(open[0].group).toBe("upcoming");

    const completed = result.tasks.filter(
      (task) => task.completion.status === "completed",
    );
    expect(completed.map((task) => task.dueOn)).toEqual([
      "2026-11-02",
      "2026-11-05",
      "2026-11-08",
      "2026-11-16",
    ]);
    expect(new Set(result.tasks.map((task) => task.stateKey)).size).toBe(
      result.tasks.length,
    );
  });

  it("manual completion of one checkpoint advances to the next distinct checkpoint", () => {
    const checkpoint = "2026-11-02";
    const key = {
      entityKind: "appointment" as const,
      entityId: completedAppointment.id,
      episodeKey: `cycle:1:followup:${checkpoint}`,
      milestone: "appointment_followup" as const,
    };
    const state: ReminderWorkTaskStateInput = {
      ...key,
      responsibility: "consultation_sales",
      assignmentMode: "auto",
      assigneeProfileId: null,
      ownershipVersion: 0,
      manualCompletion: {
        at: "2026-11-03T02:00:00Z",
        byProfileId: "agent-1",
        note: null,
      },
    };
    expect(reminderWorkStateKeyOf(state)).toBe(reminderWorkStateKeyOf(key));
    const result = generateReminderWork(
      input({
        today: "2026-11-20",
        enabledMilestones: ["appointment_followup"],
        leads: [followupLead],
        taskStates: [state],
      }),
    );
    const first = result.tasks.find((task) => task.dueOn === checkpoint);
    const open = result.tasks.filter((task) => task.completion.status === "open");
    expect(first!.completion).toMatchObject({ status: "completed", source: "manual" });
    expect(open).toHaveLength(1);
    expect(open[0].dueOn).toBe("2026-11-05");
    expect(open[0].stateKey).not.toBe(first!.stateKey);
  });

  it("shares one appointment cycle stream across preparation and follow-up task keys", () => {
    const result = generateReminderWork(
      input({
        today: "2026-11-20",
        enabledMilestones: ["appointment_prepare", "appointment_followup"],
        leads: [
          {
            ...followupLead,
            followupCompletions: [
              { at: "2026-11-20T02:00:00Z", actorProfileId: "agent-1" },
            ],
          },
        ],
        coverage: [
          { profileId: "u1", responsibility: "consultation_sales" },
          { profileId: "u2", responsibility: "consultation_sales" },
        ],
        streamStates: [
          {
            entityKind: "appointment",
            entityId: completedAppointment.id,
            episodeKey: "cycle:1",
            responsibility: "consultation_sales",
            assignmentMode: "manual",
            assigneeProfileId: "u2",
            ownershipVersion: 4,
          },
        ],
      }),
    );
    const prepare = result.tasks.find((task) => task.milestone === "appointment_prepare");
    const open = result.tasks.find(
      (task) => task.milestone === "appointment_followup" && task.completion.status === "open",
    );
    expect(prepare?.episodeKey).toBe("cycle:1");
    expect(open?.episodeKey).toBe("cycle:1:followup:2026-12-01");
    expect(open?.stateKey).not.toBe(prepare?.stateKey);
    for (const task of [prepare, open]) {
      expect(task?.assignment).toMatchObject({
        assigneeProfileId: "u2",
        source: "stream",
        streamOwnershipVersion: 4,
      });
    }
  });

  it("stops follow-up work at deposit or closure", () => {
    for (const overrides of [
      { hasDepositOrder: true },
      { funnelStage: "Won" as const },
      { funnelStage: "Lost" as const },
      { lastOutcome: "Customer Declined" as const },
    ]) {
      const tasks = generateReminderWork(
        input({
          today: "2026-11-20",
          enabledMilestones: ["appointment_followup"],
          leads: [{ ...followupLead, ...overrides }],
        }),
      ).tasks;
      expect(tasks.filter((task) => task.completion.status === "open")).toEqual([]);
    }
  });

  it("does not duplicate a matching dated lead follow-up", () => {
    const tasks = generateReminderWork(
      input({
        today: "2026-11-20",
        leads: [
          {
            ...followupLead,
            nextActionDate: "2026-11-02",
          },
        ],
      }),
    ).tasks;
    expect(tasks.some((task) => task.milestone === "appointment_followup")).toBe(true);
    expect(tasks.some((task) => task.milestone === "lead_scheduled_action")).toBe(false);
  });

  it("matches a completed Singapore checkpoint even after the next checkpoint opens", () => {
    const completedD1 = {
      ...followupLead,
      nextActionDate: "2026-11-02" as const,
      followupCompletions: [
        { at: "2026-11-01T16:30:00Z", actorProfileId: "agent-1" },
      ],
    };
    const tasks = generateReminderWork(
      input({
        today: "2026-11-20",
        leads: [completedD1],
      }),
    ).tasks;
    const followupTasks = tasks.filter((task) => task.milestone === "appointment_followup");
    expect(followupTasks.find((task) => task.dueOn === "2026-11-02")?.completion.status).toBe(
      "completed",
    );
    expect(followupTasks.find((task) => task.completion.status === "open")?.dueOn).toBe(
      "2026-11-05",
    );
    expect(tasks.some((task) => task.milestone === "lead_scheduled_action")).toBe(false);

    const unrelatedManualDate = generateReminderWork(
      input({
        today: "2026-11-20",
        leads: [{ ...completedD1, nextActionDate: "2026-11-03" }],
      }),
    ).tasks;
    expect(
      unrelatedManualDate.some((task) => task.milestone === "lead_scheduled_action"),
    ).toBe(true);
  });
});

describe("deposit-anchored post-sales milestones", () => {
  const chainMilestones: readonly ReminderWorkMilestone[] = [
    "deposit_po_handover",
    "vendor_send",
    "vendor_check",
    "shipping_arrangement",
    "shipping_handover",
  ];

  it("uses fixed offsets from the same actual deposit date and never completes from intermediate statuses", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: chainMilestones,
        orders: [orderFixture()],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(result.tasks).toHaveLength(5);
    expect(tasks.get("deposit_po_handover")!.dueOn).toBe("2026-11-01");
    expect(tasks.get("vendor_send")!.dueOn).toBe("2026-11-02");
    expect(tasks.get("vendor_check")!.dueOn).toBe("2026-11-08");
    expect(tasks.get("shipping_arrangement")!.dueOn).toBe("2026-11-09");
    expect(tasks.get("shipping_handover")!.dueOn).toBe("2026-11-11");
    expect(result.tasks.every((task) => task.completion.status === "open")).toBe(true);
    expect(tasks.get("vendor_send")!.overdueDays).toBe(28);
  });

  it("keeps identity stable when a corrected actual deposit date moves fixed deadlines", () => {
    const before = generateReminderWork(
      input({ enabledMilestones: chainMilestones, orders: [orderFixture()] }),
    ).tasks.find((task) => task.milestone === "vendor_send")!;
    const after = generateReminderWork(
      input({
        enabledMilestones: chainMilestones,
        orders: [
          orderFixture({
            deposit: {
              episodeKey: "deposit-episode-1",
              actualReceivedOn: "2026-11-03",
            },
          }),
        ],
      }),
    ).tasks.find((task) => task.milestone === "vendor_send")!;
    expect(after.stateKey).toBe(before.stateKey);
    expect(after.dueOn).toBe("2026-11-04");
    expect(after.dueOn).not.toBe(before.dueOn);
  });

  it("completes only explicit evidence, not inferred order status", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: chainMilestones,
        orders: [
          orderFixture({
            currentStatus: "deposit_received",
            evidence: {
              manualVendorSendAt: "2026-11-02T03:00:00Z",
              vendorCheckAt: "2026-11-08T03:00:00Z",
            },
          }),
        ],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("vendor_send")!.completion).toMatchObject({
      status: "completed",
      source: "source_evidence",
    });
    expect(tasks.get("vendor_check")!.completion.status).toBe("completed");
    expect(tasks.get("shipping_arrangement")!.completion.status).toBe("open");
    expect(tasks.get("shipping_handover")!.completion.status).toBe("open");
  });

  it("requires both current PO files and an explicit handover", () => {
    const incompleteFiles = generateReminderWork(
      input({
        enabledMilestones: ["deposit_po_handover"],
        orders: [
          orderFixture({
            currentPoFilesComplete: false,
            evidence: { poHandoverAt: "2026-11-01T03:00:00Z" },
          }),
        ],
      }),
    ).tasks[0];
    expect(incompleteFiles.completion.status).toBe("open");

    const complete = generateReminderWork(
      input({
        enabledMilestones: ["deposit_po_handover"],
        orders: [
          orderFixture({ evidence: { poHandoverAt: "2026-11-01T03:00:00Z" } }),
        ],
      }),
    ).tasks[0];
    expect(complete.completion.status).toBe("completed");
  });

  it("requires freight details plus an explicit shipping handover", () => {
    const task = generateReminderWork(
      input({
        enabledMilestones: ["shipping_handover"],
        orders: [
          orderFixture({
            evidence: { shippingHandoverAt: "2026-11-11T03:00:00Z" },
            shipments: [shipmentFixture({ hasRequiredDetails: false })],
          }),
        ],
      }),
    ).tasks[0];
    expect(task.completion.status).toBe("open");
  });

  it("exposes server-derived PO and freight readiness without making source-owned tasks manual", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: [
          "deposit_po_handover",
          "vendor_send",
          "shipping_handover",
        ],
        orders: [
          orderFixture({
            currentPoFilesComplete: false,
            shipments: [shipmentFixture({ hasRequiredDetails: false })],
          }),
        ],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("deposit_po_handover")!.completionReadiness).toMatchObject({
      action: "record_po_handover",
      ready: false,
      handoverResponsibility: "vendor_management",
      requirements: [{ key: "current_po_files", met: false }],
    });
    expect(tasks.get("shipping_handover")!.completionReadiness).toMatchObject({
      action: "record_shipping_handover",
      ready: false,
      handoverResponsibility: "installation",
      requirements: [{ key: "shipment_details:curtains", met: false }],
    });
    expect(tasks.get("vendor_send")!.completionReadiness).toEqual({
      action: null,
      ready: false,
      requirements: [],
      handoverResponsibility: null,
    });
  });

  it("keeps late earlier steps visible and labels later steps with those blockers", () => {
    const milestones: readonly ReminderWorkMilestone[] = [
      "vendor_send",
      "vendor_check",
      "shipping_arrangement",
    ];
    const result = generateReminderWork(
      input({ enabledMilestones: milestones, orders: [orderFixture()] }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("vendor_check")!.blockedBy.map((blocker) => blocker.milestone)).toEqual([
      "vendor_send",
    ]);
    expect(
      tasks.get("shipping_arrangement")!.blockedBy.map((blocker) => blocker.milestone),
    ).toEqual(["vendor_send", "vendor_check"]);

    const unblocked = generateReminderWork(
      input({
        enabledMilestones: milestones,
        orders: [
          orderFixture({
            evidence: { manualVendorSendAt: "2026-11-02T03:00:00Z" },
          }),
        ],
      }),
    );
    expect(
      byMilestone(unblocked.tasks)
        .get("vendor_check")!
        .blockedBy.map((blocker) => blocker.milestone),
    ).toEqual([]);
  });

  it("flags an actual-deposit data-quality gap and does not invent fixed deadlines", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: chainMilestones,
        orders: [
          orderFixture({
            deposit: { episodeKey: "deposit-episode-1", actualReceivedOn: null },
          }),
        ],
      }),
    );
    expect(result.tasks).toEqual([]);
    expect(result.dataQuality).toEqual([
      expect.objectContaining({
        kind: "missing_actual_deposit_date",
        entityId: "order-1",
      }),
    ]);
  });
});

describe("shipment, installation and balance milestones", () => {
  it("starts arrival at the first actual departure and installation four days after the last", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: ["arrival_inspection", "installation_booking"],
        orders: [
          orderFixture({
            shipments: [
              shipmentFixture({ category: "curtains", actualDepartedOn: "2026-11-01" }),
              shipmentFixture({ category: "blinds", actualDepartedOn: "2026-11-03" }),
            ],
          }),
        ],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("arrival_inspection")!.dueOn).toBe("2026-11-01");
    expect(tasks.get("installation_booking")!.anchorDate).toBe("2026-11-03");
    expect(tasks.get("installation_booking")!.dueOn).toBe("2026-11-07");
    expect(tasks.get("arrival_inspection")!.completion.status).toBe("open");
    expect(tasks.get("installation_booking")!.completion.status).toBe("open");
  });

  it("completes arrival only when every required shipment is checked and installation only from an active booking", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: ["arrival_inspection", "installation_booking"],
        orders: [
          orderFixture({
            activeInstallationBookingAt: "2026-11-06T02:00:00Z",
            shipments: [
              shipmentFixture({
                category: "curtains",
                actualDepartedOn: "2026-11-01",
                arrivedCheckedAt: "2026-11-09T02:00:00Z",
              }),
              shipmentFixture({
                category: "blinds",
                actualDepartedOn: "2026-11-03",
                arrivedCheckedAt: "2026-11-10T02:00:00Z",
              }),
            ],
          }),
        ],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("arrival_inspection")!.completion).toMatchObject({
      status: "completed",
      source: "source_evidence",
      at: "2026-11-10T02:00:00Z",
    });
    expect(tasks.get("installation_booking")!.completion.status).toBe("completed");
  });

  it("keeps installation planning and final balance independent of earlier logistics blockers", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: [
          "shipping_arrangement",
          "shipping_handover",
          "arrival_inspection",
          "installation_booking",
          "final_collection",
        ],
        orders: [
          orderFixture({
            installationCompletedAt: "2026-11-20T02:00:00Z",
            outstandingCents: 5000,
            shipments: [
              shipmentFixture({
                category: "curtains",
                actualDepartedOn: "2026-11-03",
              }),
            ],
          }),
        ],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("shipping_arrangement")!.completion.status).toBe("open");
    expect(tasks.get("shipping_handover")!.completion.status).toBe("open");
    expect(tasks.get("arrival_inspection")!.completion.status).toBe("open");

    const installation = tasks.get("installation_booking")!;
    expect(installation.dueOn).toBe("2026-11-07");
    expect(installation.completion.status).toBe("open");
    expect(installation.blockedBy).toEqual([]);

    const finalCollection = tasks.get("final_collection")!;
    expect(finalCollection.completion.status).toBe("open");
    expect(finalCollection.blockedBy).toEqual([]);
  });

  it("waits for every required actual departure and flags the missing statutory date", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: ["arrival_inspection", "installation_booking"],
        orders: [
          orderFixture({
            shipments: [
              shipmentFixture({ category: "curtains", actualDepartedOn: "2026-11-01" }),
              shipmentFixture({ category: "blinds", actualDepartedOn: null }),
            ],
          }),
        ],
      }),
    );
    expect(result.tasks.some((task) => task.milestone === "installation_booking")).toBe(false);
    expect(result.dataQuality).toEqual([
      expect.objectContaining({
        kind: "missing_actual_departure_date",
        shipmentCategory: "blinds",
      }),
    ]);
  });

  it("flags a missing departure when the order is already shipping or later", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: ["arrival_inspection"],
        orders: [
          orderFixture({
            currentStatus: "shipping_sg",
            shipments: [
              shipmentFixture({ category: "curtains", actualDepartedOn: null }),
            ],
          }),
        ],
      }),
    );
    expect(result.dataQuality).toEqual([
      expect.objectContaining({
        kind: "missing_actual_departure_date",
        shipmentCategory: "curtains",
      }),
    ]);
  });

  it("ignores not-needed shipments for details, departures and data quality", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: ["shipping_handover", "installation_booking"],
        orders: [
          orderFixture({
            evidence: { shippingHandoverAt: "2026-11-11T03:00:00Z" },
            shipments: [
              shipmentFixture({ category: "curtains", actualDepartedOn: "2026-11-01" }),
              shipmentFixture({
                category: "blinds",
                required: false,
                hasRequiredDetails: false,
                actualDepartedOn: null,
              }),
            ],
          }),
        ],
      }),
    );
    const tasks = byMilestone(result.tasks);
    expect(tasks.get("shipping_handover")!.completion.status).toBe("completed");
    expect(tasks.get("installation_booking")).toBeDefined();
    expect(result.dataQuality).toEqual([]);
  });

  it("keeps final collection open after installation while money is outstanding", () => {
    const open = generateReminderWork(
      input({
        enabledMilestones: ["final_collection"],
        orders: [
          orderFixture({
            installationCompletedAt: "2026-11-20T02:00:00Z",
            outstandingCents: 5000,
          }),
        ],
      }),
    ).tasks[0];
    expect(open.completion.status).toBe("open");
    expect(open.dueOn).toBe("2026-11-20");
    expect(open.overdueDays).toBe(10);

    for (const outstandingCents of [0, null] as const) {
      const task = generateReminderWork(
        input({
          enabledMilestones: ["final_collection"],
          orders: [
            orderFixture({
              installationCompletedAt: "2026-11-20T02:00:00Z",
              outstandingCents,
            }),
          ],
        }),
      ).tasks[0];
      expect(task.completion.status).toBe(outstandingCents === 0 ? "completed" : "open");
      if (outstandingCents === 0) expect(task.completion).toMatchObject({ at: null });
    }
  });
});

describe("assignment and visibility", () => {
  const lead = leadFixture();

  it("routes to the sole active eligible profile, otherwise shared or staffing gap", () => {
    const sole = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage: [
          { profileId: "u1", responsibility: "lead_intake" },
          { profileId: "inactive", responsibility: "lead_intake", active: false },
        ],
      }),
    ).tasks[0];
    expect(sole.assignment).toMatchObject({
      assigneeProfileId: "u1",
      source: "auto_single_coverage",
      staffingGap: false,
    });

    const shared = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage: [
          { profileId: "u1", responsibility: "lead_intake" },
          { profileId: "u2", responsibility: "lead_intake" },
        ],
      }),
    ).tasks[0];
    expect(shared.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "shared_unclaimed",
    });

    const gap = generateReminderWork(
      input({ enabledMilestones: ["lead_scheduled_action"], leads: [lead] }),
    ).tasks[0];
    expect(gap.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "staffing_gap",
      staffingGap: true,
    });
  });

  it("marks only unclaimed same-order responsibility streams as claim-inheriting", () => {
    const order = orderFixture();
    const vendorCoverage = [
      { profileId: "u1", responsibility: "vendor_management" as const },
      { profileId: "u2", responsibility: "vendor_management" as const },
    ];
    const sharedOrderTask = generateReminderWork(
      input({
        enabledMilestones: ["vendor_send"],
        orders: [order],
        coverage: vendorCoverage,
      }),
    ).tasks[0];
    expect(sharedOrderTask.assignment.claimInheritsOrderStream).toBe(true);

    const sharedLeadTask = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage: [
          { profileId: "u1", responsibility: "lead_intake" },
          { profileId: "u2", responsibility: "lead_intake" },
        ],
      }),
    ).tasks[0];
    expect(sharedLeadTask.assignment.claimInheritsOrderStream).toBe(false);

    const sharedStreamTask = generateReminderWork(
      input({
        enabledMilestones: ["vendor_send"],
        orders: [order],
        coverage: vendorCoverage,
        streamStates: [
          {
            entityKind: "order",
            entityId: order.id,
            episodeKey: "deposit-episode-1",
            responsibility: "vendor_management",
            assignmentMode: "shared",
            assigneeProfileId: null,
            ownershipVersion: 1,
          },
        ],
      }),
    ).tasks[0];
    expect(sharedStreamTask.assignment).toMatchObject({
      source: "stream",
      streamOwnershipVersion: 1,
      claimInheritsOrderStream: true,
    });

    const taskKey = {
      entityKind: "order" as const,
      entityId: order.id,
      episodeKey: "deposit-episode-1",
      milestone: "vendor_send" as const,
    };
    const explicitSharedTask = generateReminderWork(
      input({
        enabledMilestones: ["vendor_send"],
        orders: [order],
        coverage: vendorCoverage,
        taskStates: [
          {
            ...taskKey,
            responsibility: "vendor_management",
            assignmentMode: "shared",
            assigneeProfileId: null,
            ownershipVersion: 2,
            manualCompletion: null,
          },
        ],
      }),
    ).tasks[0];
    expect(explicitSharedTask.assignment).toMatchObject({
      source: "task_override",
      claimInheritsOrderStream: false,
    });

    const parallelStreamTask = generateReminderWork(
      input({
        enabledMilestones: ["vendor_send"],
        orders: [order],
        coverage: vendorCoverage,
        streamStates: [
          {
            entityKind: "order",
            entityId: order.id,
            episodeKey: "deposit-episode-1",
            responsibility: "logistics",
            assignmentMode: "manual",
            assigneeProfileId: "logistics-owner",
            ownershipVersion: 3,
          },
        ],
      }),
    ).tasks[0];
    expect(parallelStreamTask.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "shared_unclaimed",
      streamOwnershipVersion: 0,
      claimInheritsOrderStream: true,
    });
  });

  it("routes sibling order tasks through the same stream without overriding task exceptions", () => {
    const order = orderFixture();
    const coverage = [
      { profileId: "u1", responsibility: "logistics" as const },
      { profileId: "u2", responsibility: "logistics" as const },
    ];
    const streamStates = [
      {
        entityKind: "order" as const,
        entityId: order.id,
        episodeKey: "deposit-episode-1",
        responsibility: "logistics" as const,
        assignmentMode: "manual" as const,
        assigneeProfileId: "u1",
        ownershipVersion: 2,
      },
    ];
    const enabledMilestones = ["shipping_arrangement", "shipping_handover"] as const;
    const streamed = byMilestone(
      generateReminderWork(
        input({
          enabledMilestones,
          orders: [order],
          coverage,
          streamStates,
        }),
      ).tasks,
    );
    for (const milestone of enabledMilestones) {
      expect(streamed.get(milestone)!.assignment).toMatchObject({
        assigneeProfileId: "u1",
        source: "stream",
        streamOwnershipVersion: 2,
      });
    }

    const taskState: ReminderWorkTaskStateInput = {
      entityKind: "order",
      entityId: order.id,
      episodeKey: "deposit-episode-1",
      milestone: "shipping_arrangement",
      responsibility: "logistics",
      assignmentMode: "shared",
      assigneeProfileId: null,
      ownershipVersion: 3,
      manualCompletion: null,
    };
    const exception = byMilestone(
      generateReminderWork(
        input({
          enabledMilestones,
          orders: [order],
          coverage,
          streamStates,
          taskStates: [taskState],
        }),
      ).tasks,
    );
    expect(exception.get("shipping_arrangement")!.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "task_override",
      claimInheritsOrderStream: false,
    });
    expect(exception.get("shipping_handover")!.assignment).toMatchObject({
      assigneeProfileId: "u1",
      source: "stream",
    });
  });

  it("applies task override over stream override over automatic routing", () => {
    const coverage = [
      { profileId: "u1", responsibility: "lead_intake" as const },
      { profileId: "u2", responsibility: "lead_intake" as const },
    ];
    const stream = {
      entityKind: "lead" as const,
      entityId: lead.id,
      episodeKey: "cycle:1",
      responsibility: "lead_intake" as const,
      assignmentMode: "manual" as const,
      assigneeProfileId: "u2",
      ownershipVersion: 4,
    };
    const streamed = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage,
        streamStates: [stream],
      }),
    ).tasks[0];
    expect(streamed.assignment).toMatchObject({
      assigneeProfileId: "u2",
      source: "stream",
      streamOwnershipVersion: 4,
    });

    const taskState: ReminderWorkTaskStateInput = {
      entityKind: "lead",
      entityId: lead.id,
      episodeKey: "cycle:1",
      milestone: "lead_scheduled_action",
      responsibility: "lead_intake",
      assignmentMode: "manual",
      assigneeProfileId: "u1",
      ownershipVersion: 2,
      manualCompletion: null,
    };
    const overridden = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage,
        streamStates: [stream],
        taskStates: [taskState],
      }),
    ).tasks[0];
    expect(overridden.assignment).toMatchObject({
      assigneeProfileId: "u1",
      source: "task_override",
      ownershipVersion: 2,
      streamOwnershipVersion: 4,
    });
  });

  it("returns stale manual task and stream owners to the team queue with tokens intact", () => {
    const coverage = [{ profileId: "u1", responsibility: "lead_intake" as const }];
    const stream = {
      entityKind: "lead" as const,
      entityId: lead.id,
      episodeKey: "cycle:1",
      responsibility: "lead_intake" as const,
      assignmentMode: "manual" as const,
      assigneeProfileId: "u2",
      ownershipVersion: 4,
    };
    const taskState: ReminderWorkTaskStateInput = {
      entityKind: "lead",
      entityId: lead.id,
      episodeKey: "cycle:1",
      milestone: "lead_scheduled_action",
      responsibility: "lead_intake",
      assignmentMode: "manual",
      assigneeProfileId: "u2",
      ownershipVersion: 2,
      manualCompletion: null,
    };

    const taskOverride = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage,
        streamStates: [stream],
        taskStates: [taskState],
      }),
    ).tasks[0];
    expect(taskOverride.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "task_override",
      ownershipVersion: 2,
      streamOwnershipVersion: 4,
      eligibleProfileIds: ["u1"],
    });
    expect(
      evaluateReminderWorkClaim({
        task: taskOverride,
        profileId: "u1",
        expectedVersion: 2,
      }),
    ).toEqual({ status: "claim", nextVersion: 3 });
    expect(
      filterReminderWorkTasks([taskOverride], { viewerProfileId: "u2" }),
    ).toEqual([]);

    const streamOverride = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage,
        streamStates: [stream],
      }),
    ).tasks[0];
    expect(streamOverride.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "stream",
      ownershipVersion: 0,
      streamOwnershipVersion: 4,
    });
  });

  it("ignores persisted ownership rows left behind by a different responsibility", () => {
    const taskState: ReminderWorkTaskStateInput = {
      entityKind: "lead",
      entityId: lead.id,
      episodeKey: "cycle:1",
      milestone: "lead_scheduled_action",
      responsibility: "consultation_sales",
      assignmentMode: "manual",
      assigneeProfileId: "u2",
      ownershipVersion: 2,
      manualCompletion: null,
    };
    const task = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage: [{ profileId: "u1", responsibility: "lead_intake" }],
        taskStates: [taskState],
      }),
    ).tasks[0];
    expect(task.assignment).toMatchObject({
      assigneeProfileId: "u1",
      source: "auto_single_coverage",
      ownershipVersion: 2,
    });
  });

  it("exposes the receiving stream token before the destination task exists", () => {
    const order = orderFixture();
    const result = generateReminderWork(
      input({
        enabledMilestones: ["deposit_po_handover"],
        orders: [order],
        streamStates: [
          {
            entityKind: "order",
            entityId: order.id,
            episodeKey: "deposit-episode-1",
            responsibility: "vendor_management",
            assignmentMode: "manual",
            assigneeProfileId: "vendor-1",
            ownershipVersion: 6,
          },
        ],
      }),
    );
    expect(result.tasks.map((task) => task.milestone)).toEqual([
      "deposit_po_handover",
    ]);
    expect(result.tasks[0].handoverDestination).toEqual({
      responsibility: "vendor_management",
      streamOwnershipVersion: 6,
    });
  });

  it("honours an explicit shared stream while auto rows remain derived", () => {
    const coverage = [{ profileId: "u1", responsibility: "lead_intake" as const }];
    const baseStream = {
      entityKind: "lead" as const,
      entityId: lead.id,
      episodeKey: "cycle:1",
      responsibility: "lead_intake" as const,
      assigneeProfileId: null,
      ownershipVersion: 1,
    };
    const shared = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage,
        streamStates: [{ ...baseStream, assignmentMode: "shared" }],
      }),
    ).tasks[0];
    expect(shared.assignment).toMatchObject({
      assigneeProfileId: null,
      source: "stream",
    });

    const automatic = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [lead],
        coverage,
        streamStates: [{ ...baseStream, assignmentMode: "auto" }],
      }),
    ).tasks[0];
    expect(automatic.assignment).toMatchObject({
      assigneeProfileId: "u1",
      source: "auto_single_coverage",
    });
  });

  it("does not expose shared lead work to an ops viewer without lead coverage", () => {
    const result = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action", "vendor_send"],
        leads: [lead],
        orders: [orderFixture()],
        coverage: [
          { profileId: "consultant-1", responsibility: "lead_intake" },
          { profileId: "ops-1", responsibility: "vendor_management" },
        ],
      }),
    );
    const opsTasks = filterReminderWorkTasks(result.tasks, {
      viewerProfileId: "ops-1",
      ownership: "all",
    });
    expect(opsTasks.length).toBeGreaterThan(0);
    expect(opsTasks.every((task) => task.entityKind === "order")).toBe(true);

    const consultantTasks = filterReminderWorkTasks(result.tasks, {
      viewerProfileId: "consultant-1",
      ownership: "all",
    });
    expect(consultantTasks.some((task) => task.entityKind === "lead")).toBe(true);
    expect(consultantTasks.every((task) => task.entityKind === "lead")).toBe(true);
  });
});

describe("daily reads, escalation, claiming and assignment evaluation", () => {
  function escalatedTask(today = TODAY) {
    return generateReminderWork(
      input({
        today,
        enabledMilestones: ["lead_scheduled_action"],
        leads: [leadFixture({ nextActionDate: "2026-11-27" })],
        coverage: [{ profileId: "agent-1", responsibility: "lead_intake" }],
      }),
    ).tasks[0];
  }

  it("carries one escalation forward until the recipient reads it", () => {
    const task = escalatedTask();
    expect(task.overdueDays).toBe(3);
    expect(task.escalatesOn).toBe(TODAY);
    expect(task.escalated).toBe(true);

    const dayThree = deriveReminderWorkAlert({
      task,
      today: TODAY,
      viewerProfileId: "manager-1",
      escalationRecipientProfileId: "manager-1",
    });
    expect(dayThree.escalationVisible).toBe(true);
    expect(dayThree.escalationRelevantToViewer).toBe(true);

    const tomorrowTask = escalatedTask("2026-12-01");
    const carriedForAbsentRecipient = deriveReminderWorkAlert({
      task: tomorrowTask,
      today: "2026-12-01",
      viewerProfileId: "manager-1",
      escalationRecipientProfileId: "manager-1",
    });
    expect(tomorrowTask.escalated).toBe(true);
    expect(carriedForAbsentRecipient.escalationVisible).toBe(true);
    expect(carriedForAbsentRecipient.escalationRelevantToViewer).toBe(true);

    const recipientRead = {
      stateKey: task.stateKey,
      userId: "manager-1",
      readOn: TODAY,
    };
    const suppressedAfterReceipt = deriveReminderWorkAlert({
      task: tomorrowTask,
      today: "2026-12-01",
      viewerProfileId: "manager-1",
      reads: [recipientRead],
      escalationRecipientProfileId: "manager-1",
    });
    expect(suppressedAfterReceipt.escalationVisible).toBe(false);
    expect(suppressedAfterReceipt.escalationRelevantToViewer).toBe(false);
  });

  it("does not treat a recipient's pre-escalation daily read as the escalation receipt", () => {
    const task = escalatedTask();
    const earlyRecipientRead = {
      stateKey: task.stateKey,
      userId: "manager-1",
      readOn: "2026-11-29",
    };
    const alert = deriveReminderWorkAlert({
      task,
      today: TODAY,
      viewerProfileId: "manager-1",
      reads: [earlyRecipientRead],
      escalationRecipientProfileId: "manager-1",
    });
    expect(alert.escalationVisible).toBe(true);
    expect(alert.escalationRelevantToViewer).toBe(true);
  });

  it("keeps assignee daily reads distinct from recipient escalation reads", () => {
    const task = escalatedTask();
    const recipientRead = {
      stateKey: task.stateKey,
      userId: "manager-1",
      readOn: TODAY,
    };
    const assigneeView = deriveReminderWorkAlert({
      task,
      today: TODAY,
      viewerProfileId: "agent-1",
      reads: [recipientRead],
      escalationRecipientProfileId: "manager-1",
    });
    expect(assigneeView.unreadDue).toBe(true);

    const assigneeRead = {
      stateKey: task.stateKey,
      userId: "agent-1",
      readOn: TODAY,
    };
    const recipientView = deriveReminderWorkAlert({
      task,
      today: TODAY,
      viewerProfileId: "manager-1",
      reads: [assigneeRead],
      escalationRecipientProfileId: "manager-1",
    });
    expect(recipientView.unreadDue).toBe(false);
    expect(recipientView.escalationRelevantToViewer).toBe(true);
  });

  it("daily alerts ownership: assignee only, or every eligible profile while shared", () => {
    const sharedTask = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [leadFixture()],
        coverage: [
          { profileId: "u1", responsibility: "lead_intake" },
          { profileId: "u2", responsibility: "lead_intake" },
        ],
      }),
    ).tasks[0];
    for (const viewer of ["u1", "u2"]) {
      expect(
        deriveReminderWorkAlert({
          task: sharedTask,
          today: TODAY,
          viewerProfileId: viewer,
        }).unreadDue,
      ).toBe(true);
    }

    const assignedTask: ReminderWorkTask = {
      ...sharedTask,
      assignment: { ...sharedTask.assignment, assigneeProfileId: "u1" },
    };
    expect(
      deriveReminderWorkAlert({
        task: assignedTask,
        today: TODAY,
        viewerProfileId: "u1",
      }).unreadDue,
    ).toBe(true);
    expect(
      deriveReminderWorkAlert({
        task: assignedTask,
        today: TODAY,
        viewerProfileId: "u2",
      }).unreadDue,
    ).toBe(false);
  });

  it("a read receipt clears only the same Singapore day", () => {
    const task = escalatedTask();
    const read = { stateKey: task.stateKey, userId: "agent-1", readOn: TODAY };
    const sameDay = deriveReminderWorkAlert({
      task,
      today: TODAY,
      viewerProfileId: "agent-1",
      reads: [read],
    });
    expect(sameDay.unreadDue).toBe(false);
    expect(sameDay.readOn).toBe(TODAY);

    const tomorrowTask = escalatedTask("2026-12-01");
    const nextDay = deriveReminderWorkAlert({
      task: tomorrowTask,
      today: "2026-12-01",
      viewerProfileId: "agent-1",
      reads: [read],
    });
    expect(nextDay.unreadDue).toBe(true);
    expect(nextDay.readOn).toBeNull();
  });

  it("evaluates claims with eligibility, ownership and optimistic concurrency", () => {
    const task = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [leadFixture()],
        coverage: [
          { profileId: "u1", responsibility: "lead_intake" },
          { profileId: "u2", responsibility: "lead_intake" },
        ],
      }),
    ).tasks[0];
    expect(evaluateReminderWorkClaim({ task, profileId: "u1", expectedVersion: 0 })).toEqual({
      status: "claim",
      nextVersion: 1,
    });
    expect(evaluateReminderWorkClaim({ task, profileId: "u3", expectedVersion: 0 }).status).toBe(
      "not_eligible",
    );
    expect(evaluateReminderWorkClaim({ task, profileId: "u1", expectedVersion: 9 }).status).toBe(
      "conflict",
    );

    const claimed: ReminderWorkTask = {
      ...task,
      assignment: { ...task.assignment, assigneeProfileId: "u1" },
    };
    expect(evaluateReminderWorkClaim({ task: claimed, profileId: "u1", expectedVersion: 0 })).toEqual({
      status: "already_claimed",
      nextVersion: 0,
    });
    expect(evaluateReminderWorkClaim({ task: claimed, profileId: "u2", expectedVersion: 0 }).status).toBe(
      "conflict",
    );
  });

  it("evaluates manual assignment, sharing and closed tasks", () => {
    const task = generateReminderWork(
      input({
        enabledMilestones: ["lead_scheduled_action"],
        leads: [leadFixture()],
        coverage: [
          { profileId: "u1", responsibility: "lead_intake" },
          { profileId: "u2", responsibility: "lead_intake" },
        ],
      }),
    ).tasks[0];
    expect(
      evaluateReminderWorkAssignment({ task, assigneeProfileId: "u2", expectedVersion: 0 }),
    ).toEqual({ status: "assign", nextVersion: 1 });
    expect(
      evaluateReminderWorkAssignment({ task, assigneeProfileId: null, expectedVersion: 0 }),
    ).toEqual({ status: "no_op", nextVersion: 0 });
    expect(
      evaluateReminderWorkAssignment({ task, assigneeProfileId: "u3", expectedVersion: 0 }).status,
    ).toBe("not_eligible");

    const assigned: ReminderWorkTask = {
      ...task,
      assignment: { ...task.assignment, assigneeProfileId: "u2" },
    };
    expect(
      evaluateReminderWorkAssignment({ task: assigned, assigneeProfileId: null, expectedVersion: 0 }),
    ).toEqual({ status: "share", nextVersion: 1 });

    const completed: ReminderWorkTask = {
      ...task,
      completion: {
        status: "completed",
        source: "manual",
        at: "2026-11-30T02:00:00Z",
        actorProfileId: "u1",
      },
    };
    expect(
      evaluateReminderWorkAssignment({ task: completed, assigneeProfileId: "u2", expectedVersion: 0 }).status,
    ).toBe("not_open");
  });
});
