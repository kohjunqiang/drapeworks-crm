import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  requireSession: vi.fn(),
  revalidatePath: vi.fn(),
  transaction: vi.fn(),
  schemaPresent: vi.fn(),
  loadModel: vi.fn(),
  lockEntity: vi.fn(),
  lockSettings: vi.fn(),
  ensureTask: vi.fn(),
  insertRead: vi.fn(),
  writeTaskAssignment: vi.fn(),
  writeStream: vi.fn(),
  insertEvidence: vi.fn(),
  voidEvidence: vi.fn(),
  insertAudit: vi.fn(),
  recordDeposit: vi.fn(),
  recordDeparture: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: mocks.requireSession,
}));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/reminders/work-load", () => ({
  loadReminderWorkReadModel: mocks.loadModel,
}));
vi.mock("@/lib/reminders/work-source", () => ({
  reminderWorkSchemaPresent: mocks.schemaPresent,
}));
vi.mock("@/lib/reminders/work-mutations", () => ({
  ensureReminderWorkTaskState: mocks.ensureTask,
  insertReminderWorkAuditEvent: mocks.insertAudit,
  insertReminderWorkEvidence: mocks.insertEvidence,
  insertReminderWorkTaskRead: mocks.insertRead,
  lockReminderWorkEntity: mocks.lockEntity,
  lockReminderWorkSettings: mocks.lockSettings,
  recordReminderWorkDepositDate: mocks.recordDeposit,
  recordReminderWorkShipmentDeparture: mocks.recordDeparture,
  voidReminderWorkEvidence: mocks.voidEvidence,
  writeReminderWorkStreamAssignment: mocks.writeStream,
  writeReminderWorkTaskAssignment: mocks.writeTaskAssignment,
}));

import {
  assignReminderWorkTask,
  claimReminderWorkTask,
  completeReminderWorkPoHandover,
  handOverReminderWorkStream,
  logReminderWorkFollowup,
  markReminderWorkTaskRead,
  saveReminderWorkActualDate,
  saveReminderWorkSettings,
} from "./reminder-work";
import type { LoadedReminderWork } from "@/lib/reminders/work-load";
import type {
  ReminderWorkLoadedTask,
  ReminderWorkMilestone,
  ReminderWorkMilestoneDefinition,
} from "@/lib/reminders/work-types";

const orderId = "00000000-0000-4000-8000-000000000101";
const appointmentId = "00000000-0000-4000-8000-000000000102";
const leadId = "00000000-0000-4000-8000-000000000108";
const staffId = "00000000-0000-4000-8000-000000000103";
const otherStaffId = "00000000-0000-4000-8000-000000000104";
const vendorId = "00000000-0000-4000-8000-000000000105";
const adminId = "00000000-0000-4000-8000-000000000106";
const opsId = "00000000-0000-4000-8000-000000000107";
const settingsVersion = 7;

function sessionFor(role: "admin" | "consultant" | "ops", profileId: string) {
  return {
    user: { id: profileId, email: `${role}@example.com` },
    profile: {
      id: profileId,
      email: `${role}@example.com`,
      full_name: role,
      role,
      is_active: true,
    },
  };
}

function milestoneDef(
  milestone: ReminderWorkMilestone,
  replacementEnabled = true,
): ReminderWorkMilestoneDefinition {
  return {
    milestone,
    stage: "post_sales",
    responsibility: null,
    label: milestone,
    description: milestone,
    offsetDays: null,
    replacementEnabled,
    legacyRuleKey: null,
    sortPosition: 0,
  };
}

function taskFixture(
  overrides: Partial<ReminderWorkLoadedTask> = {},
): ReminderWorkLoadedTask {
  const stateKey = `order|${orderId}|deposit-event-1|deposit_po_handover`;
  const base: ReminderWorkLoadedTask = {
    entityKind: "order",
    entityId: orderId,
    episodeKey: "deposit-event-1",
    milestone: "deposit_po_handover",
    stateKey,
    stage: "post_sales",
    responsibility: "consultation_sales",
    action: "Generate PO and hand over",
    customerName: "QA Customer",
    reference: "DW-001",
    href: `/orders/${orderId}`,
    anchorDate: "2026-12-01",
    initialDueOn: "2026-12-01",
    dueOn: "2026-12-01",
    schedule: { kind: "fixed_deadline", checkpointDates: ["2026-12-01"] },
    elapsedDays: 15,
    overdueDays: 15,
    isDue: true,
    group: "overdue",
    escalatesOn: "2026-12-04",
    escalated: true,
    completion: { status: "open" },
    completionReadiness: {
      action: "record_po_handover",
      ready: true,
      requirements: [{ key: "current_po_files", label: "Current PO files are complete", met: true }],
      handoverResponsibility: "vendor_management",
    },
    handoverDestination: {
      responsibility: "vendor_management",
      streamOwnershipVersion: 0,
    },
    assignment: {
      assigneeProfileId: staffId,
      source: "task_override",
      claimInheritsOrderStream: false,
      eligibleProfileIds: [staffId],
      staffingGap: false,
      ownershipVersion: 0,
      streamOwnershipVersion: 0,
    },
    blockedBy: [],
    alert: {
      stateKey,
      relevantToViewer: true,
      ownershipRelevantToViewer: true,
      unreadDue: true,
      escalationVisible: false,
      escalationRelevantToViewer: false,
      readOn: null,
    },
  };
  const merged = { ...base, ...overrides };
  merged.assignment = { ...base.assignment, ...overrides.assignment };
  merged.completionReadiness = {
    ...base.completionReadiness,
    ...overrides.completionReadiness,
  };
  merged.alert = { ...base.alert, ...overrides.alert };
  return merged;
}

function loadedFixture(
  task: ReminderWorkLoadedTask,
  overrides: {
    replacementEnabled?: boolean;
    dateTargets?: LoadedReminderWork["work"]["dateTargets"];
  } = {},
): LoadedReminderWork {
  return {
    work: {
      today: "2026-12-16",
      generatedAt: "2026-12-16T01:00:00.000Z",
      pilotEnabled: true,
      previewing: false,
      settings: {
        pilotEnabled: true,
        escalationRecipientProfileId: adminId,
        version: settingsVersion,
      },
      milestones: [
        milestoneDef(task.milestone, overrides.replacementEnabled ?? true),
      ],
      directory: [
        {
          profileId: vendorId,
          fullName: "Vendor Manager",
          role: "ops",
          responsibilities: ["vendor_management", "installation"],
        },
      ],
      tasks: [task],
      unreadDueCount: 1,
      dataQuality: [],
      dateTargets: overrides.dateTargets ?? [],
    },
    legacyReplacements: [],
  };
}

function referenceFor(task: ReminderWorkLoadedTask) {
  return {
    stateKey: task.stateKey,
    expectedTaskVersion: task.assignment.ownershipVersion,
    expectedStreamVersion: task.assignment.streamOwnershipVersion,
    settingsVersion,
  };
}

function handoverReferenceFor(task: ReminderWorkLoadedTask) {
  return {
    ...referenceFor(task),
    expectedDestinationStreamVersion:
      task.handoverDestination?.streamOwnershipVersion ?? 0,
  };
}

function useTask(task: ReminderWorkLoadedTask): ReminderWorkLoadedTask {
  const loaded = loadedFixture(task);
  mocks.loadModel.mockResolvedValue(loaded);
  return task;
}

type RecordedOperation = {
  kind: string;
  table: string;
  method: string;
  args: unknown[];
};

function recordingTrx(results: unknown[]) {
  const operations: RecordedOperation[] = [];
  let index = 0;
  const makeQuery = (kind: string, table: string) => {
    const result = results[index++];
    const query: object = new Proxy(
      {},
      {
        get(_target, property) {
          const method = String(property);
          if (
            method === "execute" ||
            method === "executeTakeFirst" ||
            method === "executeTakeFirstOrThrow"
          ) {
            return async () => {
              operations.push({ kind, table, method, args: [] });
              return result;
            };
          }
          return (...args: unknown[]) => {
            operations.push({ kind, table, method, args });
            return query;
          };
        },
      },
    );
    return query;
  };
  return {
    operations,
    trx: {
      selectFrom: (table: string) => makeQuery("select", table),
      insertInto: (table: string) => makeQuery("insert", table),
      updateTable: (table: string) => makeQuery("update", table),
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requireSession.mockResolvedValue(sessionFor("consultant", staffId));
  mocks.requireRole.mockResolvedValue(sessionFor("admin", adminId));
  mocks.schemaPresent.mockResolvedValue(true);
  mocks.lockEntity.mockResolvedValue(true);
  mocks.lockSettings.mockResolvedValue(true);
  mocks.transaction.mockImplementation(() => ({
    execute: async (action: (trx: unknown) => Promise<unknown>) => action({}),
  }));
  mocks.ensureTask.mockResolvedValue({
    id: "task-state-1",
    ownership_version: 0,
  });
  mocks.writeTaskAssignment.mockResolvedValue(true);
  mocks.writeStream.mockResolvedValue({
    before: null,
    after: {
      assignment_mode: "manual",
      assignee_profile_id: vendorId,
      ownership_version: 1,
    },
  });
  mocks.insertEvidence.mockResolvedValue({ id: "evidence-1" });
  mocks.voidEvidence.mockResolvedValue([]);
  mocks.recordDeposit.mockResolvedValue({ id: "deposit-date-1" });
  mocks.recordDeparture.mockResolvedValue({ id: "departure-1" });
  useTask(taskFixture());
});

describe("reminder work task actions", () => {
  it("requires an authenticated session before validation or database access", async () => {
    mocks.requireSession.mockRejectedValueOnce(new Error("no session"));
    const result = await markReminderWorkTaskRead({});
    expect(result).toMatchObject({ ok: false, code: "forbidden" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("materialises a stable task row for a read receipt without changing ownership", async () => {
    const task = useTask(taskFixture());
    const result = await markReminderWorkTaskRead(referenceFor(task));
    expect(result).toEqual({
      ok: true,
      stateKey: task.stateKey,
      taskVersion: 0,
      streamVersion: 0,
    });
    expect(mocks.lockSettings).toHaveBeenCalledWith({});
    expect(mocks.lockSettings.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.lockEntity.mock.invocationCallOrder[0],
    );
    expect(mocks.ensureTask).toHaveBeenCalledWith({}, task);
    expect(mocks.insertRead).toHaveBeenCalledWith({}, {
      taskStateId: "task-state-1",
      userId: staffId,
      readOn: "2026-12-16",
    });
    expect(mocks.writeTaskAssignment).not.toHaveBeenCalled();
    expect(mocks.insertAudit).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/reminders");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/reminders");
  });

  it("rejects stale task or stream versions before any write", async () => {
    const task = useTask(taskFixture());
    const result = await markReminderWorkTaskRead({
      ...referenceFor(task),
      expectedTaskVersion: 1,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "stale",
      currentTaskVersion: 0,
      currentStreamVersion: 0,
    });
    expect(mocks.ensureTask).not.toHaveBeenCalled();
    expect(mocks.insertRead).not.toHaveBeenCalled();
  });

  it("rejects disabled milestones and forged or invisible tasks fail closed", async () => {
    const task = taskFixture();
    mocks.loadModel.mockResolvedValue(
      loadedFixture(task, { replacementEnabled: false }),
    );
    expect(await markReminderWorkTaskRead(referenceFor(task))).toMatchObject({
      ok: false,
      code: "disabled",
    });

    mocks.loadModel.mockResolvedValue({
      ...loadedFixture(task),
      work: { ...loadedFixture(task).work, tasks: [] },
    });
    expect(await markReminderWorkTaskRead(referenceFor(task))).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });

  it("claims shared order work through its responsibility stream atomically", async () => {
    const stateKey = `order|${orderId}|deposit-event-1|shipping_arrangement`;
    const task = useTask(
      taskFixture({
        milestone: "shipping_arrangement",
        stateKey,
        responsibility: "logistics",
        action: "Arrange shipping",
        handoverDestination: null,
        assignment: {
          assigneeProfileId: null,
          source: "stream",
          claimInheritsOrderStream: true,
          eligibleProfileIds: [staffId, otherStaffId],
          staffingGap: false,
          ownershipVersion: 0,
          streamOwnershipVersion: 1,
        },
      }),
    );
    mocks.writeStream.mockResolvedValueOnce({
      before: {
        assignment_mode: "shared",
        assignee_profile_id: null,
        ownership_version: 1,
      },
      after: {
        assignment_mode: "manual",
        assignee_profile_id: staffId,
        ownership_version: 2,
      },
    });
    const result = await claimReminderWorkTask(referenceFor(task));
    expect(result).toMatchObject({ ok: true, taskVersion: 1, streamVersion: 2 });
    expect(mocks.writeTaskAssignment).toHaveBeenCalledWith({}, {
      key: {
        entityKind: "order",
        entityId: orderId,
        episodeKey: "deposit-event-1",
        milestone: "shipping_arrangement",
      },
      responsibility: "logistics",
      assigneeProfileId: staffId,
      expectedVersion: 0,
      nextVersion: 1,
      actorProfileId: staffId,
    });
    expect(mocks.writeStream).toHaveBeenCalledWith({}, {
      key: {
        entityKind: "order",
        entityId: orderId,
        episodeKey: "deposit-event-1",
        milestone: "shipping_arrangement",
      },
      responsibility: "logistics",
      assigneeProfileId: staffId,
      actorProfileId: staffId,
    });
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ eventKind: "task_claimed", subjectKey: task.stateKey }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventKind: "stream_assignment_changed",
        before: {
          assignmentMode: "shared",
          assigneeProfileId: null,
          ownershipVersion: 1,
        },
        after: {
          assignmentMode: "manual",
          assigneeProfileId: staffId,
          ownershipVersion: 2,
        },
      }),
    );
  });

  it("persists the server's current responsibility when the same lead key crosses stages", async () => {
    const stateKey = `lead|${leadId}|cycle:1|lead_scheduled_action`;
    const task = useTask(
      taskFixture({
        entityKind: "lead",
        entityId: leadId,
        episodeKey: "cycle:1",
        milestone: "lead_scheduled_action",
        stateKey,
        stage: "pre_appointment",
        responsibility: "consultation_sales",
        action: "Follow-Up",
        completionReadiness: {
          action: null,
          ready: false,
          requirements: [],
          handoverResponsibility: null,
        },
        handoverDestination: null,
        assignment: {
          assigneeProfileId: null,
          source: "shared_unclaimed",
          claimInheritsOrderStream: false,
          eligibleProfileIds: [staffId],
          staffingGap: false,
          ownershipVersion: 0,
          streamOwnershipVersion: 0,
        },
      }),
    );
    mocks.ensureTask.mockResolvedValueOnce({
      id: "task-state-1",
      responsibility: "lead_intake",
      ownership_version: 0,
    });

    const result = await claimReminderWorkTask(referenceFor(task));
    expect(result).toMatchObject({ ok: true, taskVersion: 1 });
    expect(mocks.writeTaskAssignment).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        key: {
          entityKind: "lead",
          entityId: leadId,
          episodeKey: "cycle:1",
          milestone: "lead_scheduled_action",
        },
        responsibility: "consultation_sales",
        assigneeProfileId: staffId,
      }),
    );
  });

  it("keeps an explicit shared single-task override out of the stream claim", async () => {
    const task = useTask(
      taskFixture({
        assignment: {
          assigneeProfileId: null,
          source: "task_override",
          claimInheritsOrderStream: false,
          eligibleProfileIds: [staffId, otherStaffId],
          staffingGap: false,
          ownershipVersion: 0,
          streamOwnershipVersion: 0,
        },
      }),
    );
    const result = await claimReminderWorkTask(referenceFor(task));
    expect(result).toMatchObject({ ok: true, taskVersion: 1, streamVersion: 0 });
    expect(mocks.writeTaskAssignment).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ assigneeProfileId: staffId, nextVersion: 1 }),
    );
    expect(mocks.writeStream).not.toHaveBeenCalled();
    expect(mocks.insertAudit).toHaveBeenCalledTimes(1);
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ eventKind: "task_claimed", subjectKey: task.stateKey }),
    );
  });

  it("does not write a claim for ineligible staff", async () => {
    const task = useTask(
      taskFixture({
        assignment: {
          assigneeProfileId: null,
          source: "shared_unclaimed",
          claimInheritsOrderStream: true,
          eligibleProfileIds: [otherStaffId],
          staffingGap: false,
          ownershipVersion: 0,
          streamOwnershipVersion: 0,
        },
      }),
    );
    expect(await claimReminderWorkTask(referenceFor(task))).toMatchObject({
      ok: false,
      code: "not_eligible",
    });
    expect(mocks.writeTaskAssignment).not.toHaveBeenCalled();
  });

  it("allows an admin to share a selected task and audits the assignment", async () => {
    const task = useTask(taskFixture());
    const result = await assignReminderWorkTask({
      ...referenceFor(task),
      assigneeProfileId: null,
    });
    expect(result).toMatchObject({ ok: true, taskVersion: 1 });
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expect(mocks.writeTaskAssignment).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        responsibility: "consultation_sales",
        assigneeProfileId: null,
        nextVersion: 1,
      }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ eventKind: "task_assignment_changed" }),
    );
  });

  it("hands future same-responsibility work to the shared stream", async () => {
    const task = useTask(taskFixture());
    const result = await handOverReminderWorkStream({
      ...referenceFor(task),
      assigneeProfileId: null,
    });
    expect(result).toMatchObject({ ok: true, streamVersion: 1 });
    expect(mocks.writeStream).toHaveBeenCalledWith({}, {
      key: {
        entityKind: "order",
        entityId: orderId,
        episodeKey: "deposit-event-1",
        milestone: "deposit_po_handover",
      },
      responsibility: "consultation_sales",
      assigneeProfileId: null,
      actorProfileId: adminId,
    });
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ eventKind: "stream_assignment_changed" }),
    );
  });

  it("logs a human follow-up outcome only for the owner", async () => {
    const stateKey = `appointment|${appointmentId}|cycle:1:followup:2026-12-01|appointment_followup`;
    const task = useTask(
      taskFixture({
        entityKind: "appointment",
        entityId: appointmentId,
        episodeKey: "cycle:1:followup:2026-12-01",
        milestone: "appointment_followup",
        stateKey,
        stage: "post_appointment",
        responsibility: "consultation_sales",
        completionReadiness: {
          action: "log_followup",
          ready: true,
          requirements: [],
          handoverResponsibility: null,
        },
      }),
    );
    const result = await logReminderWorkFollowup({
      ...referenceFor(task),
      outcome: "Customer replied",
      note: "Asked for evening call",
    });
    expect(result).toMatchObject({ ok: true, evidenceId: "evidence-1" });
    expect(mocks.insertEvidence).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        evidenceKind: "followup_logged",
        outcome: "Customer replied",
        note: "Asked for evening call",
      }),
    );
  });

  it("rejects outcome logging by non-owner non-admin staff", async () => {
    const task = useTask(
      taskFixture({
        assignment: {
          assigneeProfileId: otherStaffId,
          source: "task_override",
          claimInheritsOrderStream: false,
          eligibleProfileIds: [staffId, otherStaffId],
          staffingGap: false,
          ownershipVersion: 0,
          streamOwnershipVersion: 0,
        },
      }),
    );
    const result = await completeReminderWorkPoHandover({
      ...handoverReferenceFor(task),
      handover: { kind: "shared_queue" },
    });
    expect(result).toMatchObject({ ok: false, code: "not_owner" });
    expect(mocks.insertEvidence).not.toHaveBeenCalled();
  });

  it("records PO handover evidence and next-responsibility stream atomically", async () => {
    const task = useTask(taskFixture());
    const result = await completeReminderWorkPoHandover({
      ...handoverReferenceFor(task),
      handover: { kind: "profile", profileId: vendorId },
      note: "PO pack sent",
    });
    expect(result).toMatchObject({
      ok: true,
      evidenceId: "evidence-1",
      streamVersion: 0,
      destinationStreamVersion: 1,
    });
    expect(mocks.voidEvidence).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        evidenceKind: "po_handed_over",
        actorProfileId: staffId,
      }),
    );
    expect(mocks.voidEvidence.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.insertEvidence.mock.invocationCallOrder[0],
    );
    expect(mocks.insertEvidence).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        evidenceKind: "po_handed_over",
        handoverToProfileId: vendorId,
        handoverToSharedQueue: false,
      }),
    );
    expect(mocks.writeStream).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        responsibility: "vendor_management",
        assigneeProfileId: vendorId,
      }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledTimes(2);
  });

  it("requires the receiving stream token before opening a transaction", async () => {
    const task = useTask(taskFixture());
    const result = await completeReminderWorkPoHandover({
      ...referenceFor(task),
      handover: { kind: "shared_queue" },
    });
    expect(result).toMatchObject({ ok: false, code: "validation" });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.voidEvidence).not.toHaveBeenCalled();
  });

  it("rejects a stale receiving stream before evidence or stream mutation", async () => {
    const task = useTask(
      taskFixture({
        handoverDestination: {
          responsibility: "vendor_management",
          streamOwnershipVersion: 2,
        },
      }),
    );
    const result = await completeReminderWorkPoHandover({
      ...handoverReferenceFor(task),
      expectedDestinationStreamVersion: 1,
      handover: { kind: "shared_queue" },
    });
    expect(result).toMatchObject({
      ok: false,
      code: "stale",
      currentStreamVersion: 0,
      currentDestinationStreamVersion: 2,
    });
    expect(mocks.voidEvidence).not.toHaveBeenCalled();
    expect(mocks.insertEvidence).not.toHaveBeenCalled();
    expect(mocks.writeStream).not.toHaveBeenCalled();
  });

  it("voids stale handover evidence as history before recording its replacement", async () => {
    const task = useTask(taskFixture());
    mocks.voidEvidence.mockResolvedValue([
      {
        id: "stale-evidence-1",
        evidence_kind: "po_handed_over",
        occurred_at: new Date("2026-12-01T02:00:00Z"),
        void_reason: "Superseded by a new legitimate handover after the operational source changed.",
      },
    ]);
    const result = await completeReminderWorkPoHandover({
      ...handoverReferenceFor(task),
      handover: { kind: "shared_queue" },
    });
    expect(result).toMatchObject({ ok: true, destinationStreamVersion: 1 });
    expect(mocks.voidEvidence).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        reason: "Superseded by a new legitimate handover after the operational source changed.",
      }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventKind: "evidence_voided",
        before: expect.objectContaining({ evidenceId: "stale-evidence-1" }),
      }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledTimes(3);
  });

  it("blocks a PO handover when current PO readiness fails before any write", async () => {
    const task = useTask(
      taskFixture({
        completionReadiness: {
          action: "record_po_handover",
          ready: false,
          requirements: [
            { key: "current_po_files", label: "Current PO files are complete", met: false },
          ],
          handoverResponsibility: "vendor_management",
        },
      }),
    );
    const result = await completeReminderWorkPoHandover({
      ...handoverReferenceFor(task),
      handover: { kind: "shared_queue" },
    });
    expect(result).toMatchObject({
      ok: false,
      code: "not_ready",
      blockers: ["Current PO files are complete"],
    });
    expect(mocks.insertEvidence).not.toHaveBeenCalled();
    expect(mocks.writeStream).not.toHaveBeenCalled();
  });
});

describe("reminder work settings and actual dates", () => {
  const settingsInput = {
    expectedVersion: settingsVersion,
    pilotEnabled: true,
    enabledMilestones: ["vendor_send"],
    coverage: [],
    escalationRecipientProfileId: null,
  };

  it("saves settings, milestone flags and desired coverage in one versioned transaction", async () => {
    const recorder = recordingTrx([
      {
        singleton: true,
        pilot_enabled: false,
        escalation_recipient_profile_id: null,
        version: settingsVersion,
      },
      [{ id: staffId, role: "consultant", is_active: true }],
      { numUpdatedRows: 1 },
      [{ milestone: "vendor_send", replacement_enabled: false }],
      {},
      [],
      {},
    ]);
    mocks.transaction.mockImplementation(() => ({
      execute: async (action: (trx: unknown) => Promise<unknown>) => action(recorder.trx),
    }));
    const result = await saveReminderWorkSettings({
      ...settingsInput,
      coverage: [{ profileId: staffId, responsibility: "lead_intake" }],
    });
    expect(result).toEqual({ ok: true, version: settingsVersion + 1 });
    const settingsSet = recorder.operations.find(
      (operation) => operation.table === "reminder_work_settings" && operation.method === "set",
    );
    expect(settingsSet?.args[0]).toMatchObject({
      pilot_enabled: true,
      version: settingsVersion + 1,
      updated_by: adminId,
    });
    const milestoneSet = recorder.operations.find(
      (operation) => operation.table === "reminder_work_milestone_defs" && operation.method === "set",
    );
    expect(milestoneSet?.args[0]).toMatchObject({ replacement_enabled: true });
    const coverageInsert = recorder.operations.find(
      (operation) =>
        operation.table === "reminder_work_profile_responsibilities" &&
        operation.method === "values",
    );
    expect(coverageInsert?.args[0]).toMatchObject({
      profile_id: staffId,
      responsibility: "lead_intake",
      is_active: true,
      created_by: adminId,
    });
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      recorder.trx,
      expect.objectContaining({ eventKind: "settings_changed" }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      recorder.trx,
      expect.objectContaining({ eventKind: "responsibility_coverage_changed" }),
    );
  });

  it("returns a typed settings conflict with the current version", async () => {
    const settingsQuery = {
      selectAll() { return this; },
      where() { return this; },
      forUpdate() { return this; },
      async executeTakeFirst() {
        return {
          singleton: true,
          pilot_enabled: false,
          escalation_recipient_profile_id: null,
          version: 9,
        };
      },
    };
    mocks.transaction.mockImplementation(() => ({
      execute: async (action: (trx: unknown) => Promise<unknown>) =>
        action({ selectFrom: () => settingsQuery }),
    }));
    const result = await saveReminderWorkSettings(settingsInput);
    expect(result).toMatchObject({ ok: false, code: "conflict", currentVersion: 9 });
  });

  it("rejects ops lead coverage before writing settings", async () => {
    const settingsQuery = {
      selectAll() { return this; },
      where() { return this; },
      forUpdate() { return this; },
      async executeTakeFirst() {
        return {
          singleton: true,
          pilot_enabled: false,
          escalation_recipient_profile_id: null,
          version: settingsVersion,
        };
      },
    };
    const profilesQuery = {
      select() { return this; },
      where() { return this; },
      async execute() {
        return [{ id: opsId, role: "ops", is_active: true }];
      },
    };
    mocks.transaction.mockImplementation(() => ({
      execute: async (action: (trx: unknown) => Promise<unknown>) =>
        action({
          selectFrom: (table: string) =>
            table === "profiles" ? profilesQuery : settingsQuery,
        }),
    }));
    const result = await saveReminderWorkSettings({
      ...settingsInput,
      coverage: [{ profileId: opsId, responsibility: "lead_intake" }],
    });
    expect(result).toMatchObject({ ok: false, code: "validation" });
  });

  it("requires the escalation recipient to be an active admin", async () => {
    const settingsQuery = {
      selectAll() { return this; },
      where() { return this; },
      forUpdate() { return this; },
      async executeTakeFirst() {
        return {
          singleton: true,
          pilot_enabled: false,
          escalation_recipient_profile_id: null,
          version: settingsVersion,
        };
      },
    };
    const profilesQuery = {
      select() { return this; },
      where() { return this; },
      async execute() {
        return [{ id: staffId, role: "consultant", is_active: true }];
      },
    };
    mocks.transaction.mockImplementation(() => ({
      execute: async (action: (trx: unknown) => Promise<unknown>) =>
        action({
          selectFrom: (table: string) =>
            table === "profiles" ? profilesQuery : settingsQuery,
        }),
    }));
    const result = await saveReminderWorkSettings({
      ...settingsInput,
      escalationRecipientProfileId: staffId,
    });
    expect(result).toMatchObject({ ok: false, code: "validation" });
  });

  it("rejects future actual dates before opening a transaction", async () => {
    const result = await saveReminderWorkActualDate({
      targetKey: `deposit|${orderId}|deposit-event-1`,
      expectedRecordId: null,
      expectedRecordUpdatedAt: null,
      actualDate: "2999-01-01",
      reason: "Correction",
    });
    expect(result).toMatchObject({ ok: false, code: "validation" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("supersedes through the matched active date target and audits the correction", async () => {
    const targetKey = `deposit|${orderId}|deposit-event-1`;
    const target = {
      kind: "deposit" as const,
      targetKey,
      orderId,
      reference: "DW-001",
      episodeKey: "deposit-event-1",
      orderPaymentId: null,
      recordId: null,
      updatedAt: null,
      actualReceivedOn: null,
    };
    const task = taskFixture();
    mocks.loadModel.mockResolvedValue({
      ...loadedFixture(task),
      work: { ...loadedFixture(task).work, dateTargets: [target] },
    });
    const result = await saveReminderWorkActualDate({
      targetKey,
      expectedRecordId: null,
      expectedRecordUpdatedAt: null,
      actualDate: "2020-01-01",
      reason: "Bank slip correction",
    });
    expect(result).toEqual({ ok: true, targetKey, recordId: "deposit-date-1" });
    expect(mocks.lockEntity).toHaveBeenCalledWith({}, {
      entityKind: "order",
      entityId: orderId,
    });
    expect(mocks.loadModel).toHaveBeenCalledWith({}, {
      session: expect.objectContaining({ profile: expect.objectContaining({ id: adminId }) }),
      preview: true,
      includeCompleted: true,
    });
    expect(mocks.recordDeposit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        target,
        actualReceivedOn: "2020-01-01",
        reason: "Bank slip correction",
      }),
    );
    expect(mocks.insertAudit).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ eventKind: "deposit_date_recorded", subjectKey: targetKey }),
    );
  });
});
