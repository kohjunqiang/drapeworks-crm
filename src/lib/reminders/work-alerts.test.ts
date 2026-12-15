import { describe, expect, it } from "vitest";

import {
  attachReminderWorkAlerts,
  filterReminderWorkTasksForSession,
  reminderWorkBellCount,
} from "./work-alerts";
import { generateReminderWork } from "./work-engine";

const TODAY = "2026-11-30";

function overdueSharedTask() {
  return generateReminderWork({
    today: TODAY,
    pilotEnabled: true,
    enabledMilestones: ["lead_scheduled_action"],
    coverage: [
      { profileId: "u1", responsibility: "lead_intake" },
      { profileId: "u2", responsibility: "lead_intake" },
    ],
    leads: [
      {
        id: "lead-1",
        cycle: 1,
        customerName: "QA Lead",
        reference: "L-001",
        funnelStage: "Activate Lead – Short Term",
        lastOutcome: "No Response",
        nextActionDate: "2026-11-27",
        appointments: [],
      },
    ],
    orders: [],
  }).tasks[0];
}

describe("reminder work alert aggregation", () => {
  it("counts one task once when daily ownership and escalation both apply", () => {
    const [task] = attachReminderWorkAlerts({
      tasks: [overdueSharedTask()],
      today: TODAY,
      viewerProfileId: "u1",
      escalationRecipientProfileId: "u1",
    });
    expect(task.alert.unreadDue).toBe(true);
    expect(task.alert.escalationRelevantToViewer).toBe(true);
    expect(reminderWorkBellCount([task])).toBe(1);
  });

  it("does not count another eligible viewer once the shared task is assigned", () => {
    const shared = overdueSharedTask();
    const assigned = {
      ...shared,
      assignment: { ...shared.assignment, assigneeProfileId: "u1" },
    };
    const [forAssignee] = attachReminderWorkAlerts({
      tasks: [assigned],
      today: TODAY,
      viewerProfileId: "u1",
    });
    const [forOtherEligible] = attachReminderWorkAlerts({
      tasks: [assigned],
      today: TODAY,
      viewerProfileId: "u2",
    });
    expect(reminderWorkBellCount([forAssignee])).toBe(1);
    expect(forOtherEligible.alert.unreadDue).toBe(false);
    expect(reminderWorkBellCount([forOtherEligible])).toBe(0);
  });

  it("hides completed work by default while allowing explicit history reads", () => {
    const task = {
      ...overdueSharedTask(),
      completion: {
        status: "completed" as const,
        source: "manual" as const,
        at: "2026-11-30T02:00:00Z",
        actorProfileId: "u1",
      },
    };
    const [withAlert] = attachReminderWorkAlerts({
      tasks: [task],
      today: TODAY,
      viewerProfileId: "admin-1",
    });
    expect(
      filterReminderWorkTasksForSession([withAlert], {
        role: "admin",
        viewerProfileId: "admin-1",
      }),
    ).toEqual([]);
    expect(
      filterReminderWorkTasksForSession([withAlert], {
        role: "admin",
        viewerProfileId: "admin-1",
        includeCompleted: true,
      }),
    ).toHaveLength(1);
  });

  it("keeps ops behind the order boundary even as escalation recipient", () => {
    const [task] = attachReminderWorkAlerts({
      tasks: [overdueSharedTask()],
      today: TODAY,
      viewerProfileId: "ops-recipient",
      escalationRecipientProfileId: "ops-recipient",
    });
    expect(task.alert.escalationRelevantToViewer).toBe(true);
    expect(
      filterReminderWorkTasksForSession([task], {
        role: "ops",
        viewerProfileId: "ops-recipient",
      }),
    ).toEqual([]);
  });

  it("lets a consultant escalation recipient see an otherwise uncovered escalation", () => {
    const [task] = attachReminderWorkAlerts({
      tasks: [overdueSharedTask()],
      today: TODAY,
      viewerProfileId: "manager-1",
      escalationRecipientProfileId: "manager-1",
    });
    expect(task.alert.relevantToViewer).toBe(false);
    expect(
      filterReminderWorkTasksForSession([task], {
        role: "consultant",
        viewerProfileId: "manager-1",
      }),
    ).toHaveLength(1);
    expect(reminderWorkBellCount([task])).toBe(1);
  });
});
