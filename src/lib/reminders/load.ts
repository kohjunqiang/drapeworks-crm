import "server-only";

import type { Role } from "@/lib/auth/get-session";
import { db } from "@/lib/db/kysely";
import { todayInSingapore, type SgDate } from "@/lib/leads/sg-date";

import type {
  LoadedReminder,
  RemindersPayload,
  ReminderRuleView,
} from "./engine";
import { loadReminderWorkReadModel } from "./work-load";
import type {
  ReminderWorkExecutor,
  ReminderWorkSession,
} from "./work-source";

export type { LoadedReminder, RemindersPayload, ReminderRuleView };

/** Back-compatible shared-connection wrapper around the transactional loader. */
export async function loadReminders(args: {
  userId: string;
  role: Role;
  today?: SgDate;
  /** Admin-only replacement-work preview; normal readers omit this. */
  previewWork?: boolean;
  /** Transactional action readers can opt into completed replacement history. */
  includeCompletedWork?: boolean;
}): Promise<RemindersPayload> {
  return loadRemindersForSession(db, {
    session: {
      user: { id: args.userId },
      profile: { id: args.userId, role: args.role },
    },
    today: args.today,
    previewWork: args.previewWork,
    includeCompletedWork: args.includeCompletedWork,
  });
}

/**
 * Loads the reminder-work read model through the established payload shape.
 * Legacy rules and occurrences are retired, so those collections remain empty;
 * only active work contributes to the notification count. Paused or missing
 * work storage is a zero-count payload, while source/load errors still throw
 * for callers such as the API route to surface explicitly.
 */
export async function loadRemindersForSession(
  executor: ReminderWorkExecutor,
  args: {
    session: ReminderWorkSession;
    today?: SgDate;
    /** Admin-only replacement-work preview; normal readers omit this. */
    previewWork?: boolean;
    /** Transactional action readers can opt into completed replacement history. */
    includeCompletedWork?: boolean;
  },
): Promise<RemindersPayload> {
  const today = args.today ?? todayInSingapore();
  const workResult = await loadReminderWorkReadModel(executor, {
    session: args.session,
    today,
    preview: args.previewWork,
    includeCompleted: args.includeCompletedWork,
  });
  const work = workResult?.work;
  const role = args.session.profile.role;

  return {
    today,
    generatedAt: work?.generatedAt ?? new Date().toISOString(),
    rules: [],
    occurrences: [],
    unreadDueCount: work?.pilotEnabled === true ? work.unreadDueCount : 0,
    canSeePreSales: role === "consultant" || role === "admin",
    ...(work ? { work } : {}),
  };
}
