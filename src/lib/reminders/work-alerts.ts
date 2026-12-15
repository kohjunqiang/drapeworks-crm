import type { UserRole } from "@/lib/db/schema";
import type { SgDate } from "@/lib/leads/sg-date";

import { deriveReminderWorkAlert } from "./work-engine";
import type {
  ReminderWorkLoadedTask,
  ReminderWorkReadInput,
  ReminderWorkTask,
} from "./work-types";

/** Join each pure task to the signed-in viewer's daily-read and escalation view. */
export function attachReminderWorkAlerts(args: {
  tasks: readonly ReminderWorkTask[];
  today: SgDate;
  viewerProfileId: string;
  reads?: readonly ReminderWorkReadInput[];
  escalationRecipientProfileId?: string | null;
}): ReminderWorkLoadedTask[] {
  return args.tasks.map((task) => ({
    ...task,
    alert: deriveReminderWorkAlert({
      task,
      today: args.today,
      viewerProfileId: args.viewerProfileId,
      reads: args.reads,
      escalationRecipientProfileId: args.escalationRecipientProfileId,
    }),
  }));
}

/**
 * Role boundary plus responsibility visibility. Ops never receives lead or
 * appointment entities, even through misconfigured coverage or escalation.
 * Admins can inspect every derived task; other roles see owned/covered work,
 * plus an escalation addressed to them when the entity role boundary allows it.
 */
export function isReminderWorkTaskVisibleToSession(
  task: ReminderWorkLoadedTask,
  args: { role: UserRole; viewerProfileId: string; includeCompleted?: boolean },
): boolean {
  if (!args.includeCompleted && task.completion.status !== "open") return false;
  if (args.role === "ops" && task.entityKind !== "order") return false;
  if (args.role === "admin") return true;
  return task.alert.relevantToViewer || task.alert.escalationRelevantToViewer;
}

export function filterReminderWorkTasksForSession(
  tasks: readonly ReminderWorkLoadedTask[],
  args: { role: UserRole; viewerProfileId: string; includeCompleted?: boolean },
): ReminderWorkLoadedTask[] {
  return tasks.filter((task) => isReminderWorkTaskVisibleToSession(task, args));
}

/**
 * Bell count for replacement work: one unique task, never once for the daily
 * alert and again for its escalation. Assigned work alerts only its assignee;
 * unassigned shared work alerts its eligible coverage. The escalation recipient
 * is additive until their own escalation receipt exists.
 */
export function reminderWorkBellCount(
  tasks: readonly ReminderWorkLoadedTask[],
): number {
  return new Set(
    tasks
      .filter(
        (task) =>
          task.completion.status === "open" &&
          (task.alert.unreadDue || task.alert.escalationRelevantToViewer),
      )
      .map((task) => task.stateKey),
  ).size;
}
