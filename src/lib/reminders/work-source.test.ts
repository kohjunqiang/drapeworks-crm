import { describe, expect, it, vi } from "vitest";

const sourceMocks = vi.hoisted(() => ({
  loadReminderWorkSource: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("./work-source", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./work-source")>();
  return {
    ...actual,
    loadReminderWorkSource: sourceMocks.loadReminderWorkSource,
  };
});

import { generateReminderWork } from "./work-engine";
import { loadReminderWorkReadModel } from "./work-load";
import {
  activeDepositEpisodeAnchor,
  currentPoFilesComplete,
  deriveLegacyReminderReplacements,
  explicitFollowupCompletionsForLatestVisit,
  latestGenuineStatusEntryAt,
  latestPoReadyTransitionAt,
  poHandoverEvidenceBoundary,
  shipmentHasRequiredDetails,
  shippingHandoverEvidenceBoundary,
  type ReminderWorkSourceData,
} from "./work-source";
import type {
  ReminderWorkLeadInput,
  ReminderWorkOrderInput,
} from "./work-types";

const TODAY = "2026-11-30";
const LAUNCH = {
  firstActivationAt: "2026-11-30T02:00:00.000Z",
  firstActivationOn: "2026-11-30",
  historicalConsultationCutoffOn: "2026-10-31",
  basis: "recorded_activation" as const,
};

function event(
  id: string,
  status: import("@/lib/db/schema").FulfilmentStatus,
  at: string,
) {
  return { id, status, created_at: new Date(at) };
}

function leadFixture(
  overrides: Partial<ReminderWorkLeadInput> = {},
): ReminderWorkLeadInput {
  return {
    id: "lead-1",
    cycle: 1,
    customerName: "QA Lead",
    reference: "L-001",
    funnelStage: "Attend Appointment",
    lastOutcome: "Appointment Booked",
    nextActionDate: TODAY,
    appointments: [
      {
        id: "appt-1",
        cycle: 1,
        status: "scheduled",
        scheduledAt: "2026-11-30T02:00:00Z",
      },
    ],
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
    currentStatus: "po_ready",
    deposit: { episodeKey: "deposit-evt-1", actualReceivedOn: "2026-11-01" },
    currentPoFilesComplete: true,
    evidence: {},
    shipments: [],
    outstandingCents: 0,
    ...overrides,
  };
}

describe("activeDepositEpisodeAnchor", () => {
  it("keeps the first deposit event through notes and a PO revert", () => {
    const anchor = activeDepositEpisodeAnchor([
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-po", "po_ready", "2026-11-02T02:00:00Z"),
      event("evt-3-po-revert", "deposit_received", "2026-11-03T02:00:00Z"),
      event("evt-4-note", "deposit_received", "2026-11-03T03:00:00Z"),
      event("evt-5-po-again", "po_ready", "2026-11-04T02:00:00Z"),
    ]);
    expect(anchor?.eventId).toBe("evt-1-deposit");
  });

  it("starts a new episode only after dropping below deposit and re-entering", () => {
    const anchor = activeDepositEpisodeAnchor([
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-po", "po_ready", "2026-11-02T02:00:00Z"),
      event("evt-3-revert-below", "quotation_sent", "2026-11-03T02:00:00Z"),
      event("evt-4-new-deposit", "deposit_received", "2026-11-04T02:00:00Z"),
    ]);
    expect(anchor?.eventId).toBe("evt-4-new-deposit");
  });

  it("orders a tied forward-advance batch by status flow rather than event id", () => {
    const at = "2026-11-01T02:00:00Z";
    const anchor = activeDepositEpisodeAnchor([
      event("z-deposit", "deposit_received", at),
      event("a-order", "order_recorded", at),
      event("m-quote", "quotation_sent", at),
    ]);
    expect(anchor?.eventId).toBe("z-deposit");
  });
});

describe("latestGenuineStatusEntryAt", () => {
  it("does not move current-stage timing for same-status notes or refreshes", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-po", "po_ready", "2026-11-02T02:00:00Z"),
      event("evt-3-sent", "sent_to_vendor", "2026-11-03T02:00:00Z"),
      event("evt-4-note", "sent_to_vendor", "2026-11-04T02:00:00Z"),
      event("evt-5-refresh", "sent_to_vendor", "2026-11-05T02:00:00Z"),
    ];
    expect(
      latestGenuineStatusEntryAt(events, "sent_to_vendor")?.toISOString(),
    ).toBe("2026-11-03T02:00:00.000Z");
  });

  it("uses a genuine re-entry after the order leaves and returns to the status", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-sent", "sent_to_vendor", "2026-11-03T02:00:00Z"),
      event("evt-3-po-revert", "po_ready", "2026-11-04T02:00:00Z"),
      event("evt-4-sent-again", "sent_to_vendor", "2026-11-05T02:00:00Z"),
      event("evt-5-note", "sent_to_vendor", "2026-11-06T02:00:00Z"),
    ];
    expect(
      latestGenuineStatusEntryAt(events, "sent_to_vendor")?.toISOString(),
    ).toBe("2026-11-05T02:00:00.000Z");
  });

  it("keeps a pre-activation shipping entry when later same-status notes exist", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-shipping", "shipping_sg", "2026-11-24T02:00:00Z"),
      event("evt-3-note", "shipping_sg", "2026-12-01T02:00:00Z"),
      event("evt-4-refresh", "shipping_sg", "2026-12-02T02:00:00Z"),
    ];
    expect(
      latestGenuineStatusEntryAt(events, "shipping_sg")?.toISOString(),
    ).toBe("2026-11-24T02:00:00.000Z");
  });

  it("preserves the installation completion date through same-status notes", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-installed", "installation_completed", "2026-11-20T04:00:00Z"),
      event("evt-3-note", "installation_completed", "2026-11-21T04:00:00Z"),
      event("evt-4-refresh", "installation_completed", "2026-11-22T04:00:00Z"),
    ];
    expect(
      latestGenuineStatusEntryAt(events, "installation_completed")?.toISOString(),
    ).toBe("2026-11-20T04:00:00.000Z");
  });

  it("resets installation completion only after a real revert and re-entry", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-installed", "installation_completed", "2026-11-20T04:00:00Z"),
      event("evt-3-note", "installation_completed", "2026-11-21T04:00:00Z"),
      event("evt-4-revert", "fulfilment", "2026-11-22T04:00:00Z"),
      event("evt-5-installed-again", "installation_completed", "2026-11-23T04:00:00Z"),
      event("evt-6-note-after-reentry", "installation_completed", "2026-11-24T04:00:00Z"),
    ];
    expect(
      latestGenuineStatusEntryAt(events, "installation_completed")?.toISOString(),
    ).toBe("2026-11-23T04:00:00.000Z");
  });
});

describe("current PO handoff boundary", () => {
  it("anchors to a revert into PO Ready but ignores same-status notes", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-po", "po_ready", "2026-11-02T02:00:00Z"),
      event("evt-3-sent", "sent_to_vendor", "2026-11-03T02:00:00Z"),
      event("evt-4-po-revert", "po_ready", "2026-11-04T02:00:00Z"),
      event("evt-5-po-note", "po_ready", "2026-11-05T02:00:00Z"),
    ];
    expect(latestPoReadyTransitionAt(events)?.toISOString()).toBe(
      "2026-11-04T02:00:00.000Z",
    );
  });

  it("uses only the latest genuine re-entry in the active deposit episode", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-po", "po_ready", "2026-11-02T02:00:00Z"),
      event("evt-3-deposit-revert", "deposit_received", "2026-11-03T02:00:00Z"),
      event("evt-4-below-deposit", "quotation_sent", "2026-11-04T02:00:00Z"),
      event("evt-5-new-deposit", "deposit_received", "2026-11-05T02:00:00Z"),
      event("evt-6-new-po", "po_ready", "2026-11-06T02:00:00Z"),
    ];
    const anchor = activeDepositEpisodeAnchor(events);
    expect(anchor?.eventId).toBe("evt-5-new-deposit");
    expect(latestPoReadyTransitionAt(events, anchor?.at)?.toISOString()).toBe(
      "2026-11-06T02:00:00.000Z",
    );
  });

  it("uses the current PO generation when it is newer without moving the deposit anchor", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
      event("evt-2-po", "po_ready", "2026-11-02T02:00:00Z"),
      event("evt-3-sent", "sent_to_vendor", "2026-11-03T02:00:00Z"),
      event("evt-4-po-revert", "po_ready", "2026-11-04T02:00:00Z"),
      event("evt-5-po-note", "po_ready", "2026-11-07T02:00:00Z"),
    ];
    const boundary = poHandoverEvidenceBoundary({
      events,
      currentPos: [{ generated_at: "2026-11-06T02:00:00Z" }],
    });
    expect(boundary).toBe("2026-11-06T02:00:00Z");
    expect(activeDepositEpisodeAnchor(events)?.eventId).toBe("evt-1-deposit");
  });

  it("falls back to the unchanged deposit episode when manual mesh work has no PO file", () => {
    const events = [
      event("evt-1-deposit", "deposit_received", "2026-11-01T02:00:00Z"),
    ];
    expect(poHandoverEvidenceBoundary({ events, currentPos: [] })).toEqual(
      new Date("2026-11-01T02:00:00Z"),
    );
  });
});

describe("shipping handover evidence boundary", () => {
  it("moves past the newest required regenerated shipment manifest", () => {
    const oldHandoverAt = "2026-11-11T03:00:00Z";
    const regeneratedAt = "2026-11-12T02:00:00Z";
    const boundary = shippingHandoverEvidenceBoundary({
      handoverBoundary: "2026-11-02T02:00:00Z",
      shipments: [
        { not_needed: false, created_at: "2026-11-08T02:00:00Z" },
        { not_needed: false, created_at: regeneratedAt },
        { not_needed: true, created_at: "2026-11-13T02:00:00Z" },
      ],
    });
    expect(boundary).toBe(regeneratedAt);
    expect(Date.parse(oldHandoverAt)).toBeLessThan(Date.parse(regeneratedAt));
  });

  it("keeps a newer current-PO boundary as the earliest valid handover moment", () => {
    expect(
      shippingHandoverEvidenceBoundary({
        handoverBoundary: "2026-11-14T02:00:00Z",
        shipments: [
          { not_needed: false, created_at: "2026-11-12T02:00:00Z" },
        ],
      }),
    ).toBe("2026-11-14T02:00:00Z");
  });
});

describe("source fact adapters", () => {
  it("applies current PO requirements including both mesh cases", () => {
    expect(
      currentPoFilesComplete({
        productLine: "curtain",
        meshPoEnabled: false,
        currentPos: [{ category: "day" }, { category: "night" }],
      }),
    ).toBe(true);
    expect(
      currentPoFilesComplete({
        productLine: "curtain",
        meshPoEnabled: false,
        currentPos: [{ category: null }],
      }),
    ).toBe(false);
    expect(
      currentPoFilesComplete({
        productLine: "mesh",
        meshPoEnabled: true,
        currentPos: [{ category: "mesh" }],
      }),
    ).toBe(true);
    expect(
      currentPoFilesComplete({
        productLine: "mesh",
        meshPoEnabled: true,
        currentPos: [{ category: "blinds" }],
      }),
    ).toBe(false);
    expect(
      currentPoFilesComplete({
        productLine: "mesh",
        meshPoEnabled: false,
        currentPos: [],
      }),
    ).toBe(true);
  });

  it("evaluates exact shipment details without accepting placeholders", () => {
    const base = {
      category: "curtains" as const,
      notNeeded: false,
      localDeliveryNumber: "LD-1",
      overseasFreightNumber: "FR-1",
      source: "derived" as const,
    };
    expect(shipmentHasRequiredDetails(base)).toBe(true);
    expect(
      shipmentHasRequiredDetails({ ...base, overseasFreightNumber: "N/A" }),
    ).toBe(false);
    expect(
      shipmentHasRequiredDetails({ ...base, localDeliveryNumber: " " }),
    ).toBe(false);
    expect(
      shipmentHasRequiredDetails({ ...base, source: "legacy_combined" }),
    ).toBe(false);
    expect(
      shipmentHasRequiredDetails({
        ...base,
        category: "standard_tracks",
        localDeliveryNumber: null,
      }),
    ).toBe(true);
    expect(
      shipmentHasRequiredDetails({
        ...base,
        notNeeded: true,
        localDeliveryNumber: null,
        overseasFreightNumber: null,
        source: "legacy_combined",
      }),
    ).toBe(true);
  });
});

describe("explicitFollowupCompletionsForLatestVisit", () => {
  const appointment = {
    id: "appt-done",
    cycle: 1,
    status: "completed" as const,
    scheduledAt: "2026-11-01T02:00:00Z",
  };

  it("uses only explicit outbound follow-ups at or after the latest visit", () => {
    const goodAt = "2026-11-01T16:30:00Z";
    const rows = [
      {
        lead_id: "lead-1",
        cycle: null,
        direction: "Outbound" as const,
        interaction_type: "Follow-Up" as const,
        occurred_at: goodAt,
        created_by: "agent-1",
      },
      {
        lead_id: "lead-1",
        cycle: 1,
        direction: "Outbound" as const,
        interaction_type: "Follow-Up" as const,
        occurred_at: "2026-11-02T01:00:00Z",
        created_by: "agent-2",
      },
      {
        lead_id: "lead-1",
        cycle: null,
        direction: "Outbound" as const,
        interaction_type: "Follow-Up" as const,
        occurred_at: "2026-11-01T01:00:00Z",
        created_by: "agent-1",
      },
      {
        lead_id: "lead-1",
        cycle: null,
        direction: "Inbound" as const,
        interaction_type: "Follow-Up" as const,
        occurred_at: "2026-11-02T01:00:00Z",
        created_by: "agent-1",
      },
      {
        lead_id: "lead-1",
        cycle: null,
        direction: "Outbound" as const,
        interaction_type: "Note" as const,
        occurred_at: "2026-11-02T01:00:00Z",
        created_by: "agent-1",
      },
      {
        lead_id: "lead-1",
        cycle: 0,
        direction: "Outbound" as const,
        interaction_type: "Follow-Up" as const,
        occurred_at: "2026-11-02T01:00:00Z",
        created_by: "agent-1",
      },
      {
        lead_id: "lead-2",
        cycle: null,
        direction: "Outbound" as const,
        interaction_type: "Follow-Up" as const,
        occurred_at: "2026-11-02T01:00:00Z",
        created_by: "agent-1",
      },
    ];

    expect(
      explicitFollowupCompletionsForLatestVisit({
        lead: { id: "lead-1", cycle: 1 },
        appointment,
        interactions: rows,
      }),
    ).toEqual([
      { at: goodAt, actorProfileId: "agent-1" },
      { at: "2026-11-02T01:00:00Z", actorProfileId: "agent-2" },
    ]);
  });

  it("scopes interactions to completedAt when that actual visit time exists", () => {
    expect(
      explicitFollowupCompletionsForLatestVisit({
        lead: { id: "lead-1", cycle: 1 },
        appointment: {
          ...appointment,
          completedAt: "2026-11-01T04:00:00Z",
        },
        interactions: [
          {
            lead_id: "lead-1",
            cycle: 1,
            direction: "Outbound",
            interaction_type: "Follow-Up",
            occurred_at: "2026-11-01T03:00:00Z",
            created_by: "agent-1",
          },
          {
            lead_id: "lead-1",
            cycle: 1,
            direction: "Outbound",
            interaction_type: "Follow-Up",
            occurred_at: "2026-11-01T05:00:00Z",
            created_by: "agent-1",
          },
        ],
      }),
    ).toEqual([
      { at: "2026-11-01T05:00:00Z", actorProfileId: "agent-1" },
    ]);
  });

  it("returns no completions without a completed current-cycle visit", () => {
    expect(
      explicitFollowupCompletionsForLatestVisit({
        lead: { id: "lead-1", cycle: 1 },
        appointment: null,
        interactions: [
          {
            lead_id: "lead-1",
            cycle: null,
            direction: "Outbound",
            interaction_type: "Follow-Up",
            occurred_at: "2026-11-02T01:00:00Z",
            created_by: "agent-1",
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe("loadReminderWorkReadModel correction visibility", () => {
  function sourceFixture(): ReminderWorkSourceData {
    const order = orderFixture({
      deposit: { episodeKey: "deposit-evt-1", actualReceivedOn: null },
    });
    return {
      active: true,
      previewing: false,
      launch: LAUNCH,
      settings: {
        pilotEnabled: true,
        escalationRecipientProfileId: null,
        version: 1,
      },
      milestones: [],
      directory: [],
      coverage: [],
      streamStates: [],
      taskStates: [],
      reads: [],
      leads: [],
      orders: [order],
      dateTargets: [
        {
          kind: "deposit",
          targetKey: `deposit|${order.id}|deposit-evt-1`,
          orderId: order.id,
          reference: order.reference,
          episodeKey: "deposit-evt-1",
          orderPaymentId: null,
          recordId: null,
          updatedAt: null,
          actualReceivedOn: null,
        },
      ],
    };
  }

  it("returns correction targets and data quality to admins only", async () => {
    sourceMocks.loadReminderWorkSource.mockReset();
    sourceMocks.loadReminderWorkSource.mockResolvedValue(sourceFixture());
    const executor = {} as unknown as Parameters<typeof loadReminderWorkReadModel>[0];
    const loadAs = (role: "admin" | "consultant") =>
      loadReminderWorkReadModel(executor, {
        session: {
          user: { id: `${role}-user` },
          profile: { id: `${role}-profile`, role },
        },
      });

    const consultant = await loadAs("consultant");
    expect(consultant?.work.launch).toEqual(LAUNCH);
    expect(consultant?.work.dataQuality).toEqual([]);
    expect(consultant?.work.dateTargets).toEqual([]);

    const admin = await loadAs("admin");
    expect(admin?.work.launch).toEqual(LAUNCH);
    expect(admin?.work.dataQuality).toHaveLength(1);
    expect(admin?.work.dateTargets).toHaveLength(1);
  });
});

describe("deriveLegacyReminderReplacements", () => {
  const milestoneDefs = [
    { milestone: "vendor_send" as const, legacyRuleKey: "po_ready" as const },
    { milestone: "vendor_check" as const, legacyRuleKey: "sent_to_vendor" as const },
  ];

  it("suppresses a matching appointment lead action even without the direct lead milestone", () => {
    const lead = leadFixture();
    const tasks = generateReminderWork({
      today: TODAY,
      pilotEnabled: true,
      enabledMilestones: ["appointment_prepare"],
      coverage: [],
      leads: [lead],
      orders: [],
    }).tasks;
    const replacements = deriveLegacyReminderReplacements({
      today: TODAY,
      tasks,
      leads: [lead],
      enabledMilestones: ["appointment_prepare"],
      milestoneDefs,
    });
    expect(replacements).toContainEqual({
      ruleKey: "lead_next_action",
      entityKind: "lead",
      entityId: lead.id,
      milestone: "appointment_prepare",
    });
  });

  it("keeps an unrelated lead legacy row when only appointment replacement is enabled", () => {
    const lead = leadFixture({ nextActionDate: "2026-11-27" });
    const tasks = generateReminderWork({
      today: TODAY,
      pilotEnabled: true,
      enabledMilestones: ["appointment_prepare"],
      coverage: [],
      leads: [lead],
      orders: [],
    }).tasks;
    expect(
      deriveLegacyReminderReplacements({
        today: TODAY,
        tasks,
        leads: [lead],
        enabledMilestones: ["appointment_prepare"],
        milestoneDefs,
      }),
    ).toEqual([]);
  });

  it("suppresses the open follow-up checkpoint that matches the lead action", () => {
    const completedAppointment = {
      id: "appt-done",
      cycle: 1,
      status: "completed" as const,
      scheduledAt: "2026-11-01T02:00:00Z",
    };
    const matchingLead = leadFixture({
      funnelStage: "Send Quotation",
      lastOutcome: "Awaiting Customer",
      nextActionDate: "2026-11-02",
      appointments: [completedAppointment],
    });
    const tasks = generateReminderWork({
      today: TODAY,
      pilotEnabled: true,
      enabledMilestones: ["appointment_followup"],
      coverage: [],
      leads: [matchingLead],
      orders: [],
    }).tasks;
    expect(
      deriveLegacyReminderReplacements({
        today: TODAY,
        tasks,
        leads: [matchingLead],
        enabledMilestones: ["appointment_followup"],
        milestoneDefs,
      }),
    ).toContainEqual({
      ruleKey: "lead_next_action",
      entityKind: "lead",
      entityId: matchingLead.id,
      milestone: "appointment_followup",
    });

    const laterCheckpointLead = {
      ...matchingLead,
      nextActionDate: "2026-11-05",
    };
    expect(
      deriveLegacyReminderReplacements({
        today: TODAY,
        tasks,
        leads: [laterCheckpointLead],
        enabledMilestones: ["appointment_followup"],
        milestoneDefs,
      }),
    ).toEqual([]);
  });

  it("suppresses a completed matching checkpoint with lead_scheduled_action enabled or disabled", () => {
    const completedAppointment = {
      id: "appt-done",
      cycle: 1,
      status: "completed" as const,
      scheduledAt: "2026-11-01T02:00:00Z",
    };
    const matchingLead = leadFixture({
      funnelStage: "Send Quotation",
      lastOutcome: "Awaiting Customer",
      nextActionDate: "2026-11-02",
      appointments: [completedAppointment],
      followupCompletions: [
        { at: "2026-11-01T16:30:00Z", actorProfileId: "agent-1" },
      ],
    });

    for (const enabledMilestones of [
      ["appointment_followup"],
      ["lead_scheduled_action", "appointment_followup"],
    ] as const) {
      const tasks = generateReminderWork({
        today: TODAY,
        pilotEnabled: true,
        enabledMilestones,
        coverage: [],
        leads: [matchingLead],
        orders: [],
      }).tasks;
      expect(
        tasks.some((task) => task.milestone === "lead_scheduled_action"),
      ).toBe(false);
      expect(
        deriveLegacyReminderReplacements({
          today: TODAY,
          tasks,
          leads: [matchingLead],
          enabledMilestones,
          milestoneDefs,
        }),
      ).toContainEqual({
        ruleKey: "lead_next_action",
        entityKind: "lead",
        entityId: matchingLead.id,
        milestone: "appointment_followup",
      });
    }

    const unrelatedManualLead = { ...matchingLead, nextActionDate: "2026-11-03" };
    const unrelatedTasks = generateReminderWork({
      today: TODAY,
      pilotEnabled: true,
      enabledMilestones: ["appointment_followup"],
      coverage: [],
      leads: [unrelatedManualLead],
      orders: [],
    }).tasks;
    expect(
      deriveLegacyReminderReplacements({
        today: TODAY,
        tasks: unrelatedTasks,
        leads: [unrelatedManualLead],
        enabledMilestones: ["appointment_followup"],
        milestoneDefs,
      }),
    ).toEqual([]);
  });

  it("uses direct lead and per-order milestone matches only for generated replacements", () => {
    const lead = leadFixture({
      funnelStage: "Activate Lead – Short Term",
      lastOutcome: "No Response",
      nextActionDate: "2026-11-27",
      appointments: [],
    });
    const order = orderFixture();
    const tasks = generateReminderWork({
      today: TODAY,
      pilotEnabled: true,
      enabledMilestones: ["lead_scheduled_action", "vendor_send"],
      coverage: [],
      leads: [lead],
      orders: [order],
    }).tasks;
    const replacements = deriveLegacyReminderReplacements({
      today: TODAY,
      tasks,
      leads: [lead],
      enabledMilestones: ["lead_scheduled_action", "vendor_send"],
      milestoneDefs,
    });
    expect(replacements).toContainEqual({
      ruleKey: "lead_next_action",
      entityKind: "lead",
      entityId: lead.id,
      milestone: "lead_scheduled_action",
    });
    expect(replacements).toContainEqual({
      ruleKey: "po_ready",
      entityKind: "order",
      entityId: order.id,
      milestone: "vendor_send",
    });
    expect(
      replacements.some((replacement) => replacement.ruleKey === "sent_to_vendor"),
    ).toBe(false);
  });
});
