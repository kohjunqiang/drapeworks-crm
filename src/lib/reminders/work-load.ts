import "server-only";

import { todayInSingapore, type SgDate } from "@/lib/leads/sg-date";

import {
  attachReminderWorkAlerts,
  filterReminderWorkTasksForSession,
  reminderWorkBellCount,
} from "./work-alerts";
import { generateReminderWork } from "./work-engine";
import {
  deriveLegacyReminderReplacements,
  loadReminderWorkSource,
  type ReminderWorkExecutor,
  type ReminderWorkLegacyReplacement,
  type ReminderWorkSession,
} from "./work-source";
import type { ReminderWorkReadModel } from "./work-types";

export type LoadedReminderWork = {
  /** Serializable read model safe to return through a route or server action. */
  work: ReminderWorkReadModel;
  /** Loader-internal per-record legacy rows suppressed only while the pilot is live. */
  legacyReplacements: ReminderWorkLegacyReplacement[];
};

/**
 * Central reminder-work read. It accepts either the shared Kysely connection
 * or a transaction so subsequent write actions can re-derive exactly the row
 * they are about to mutate. Returns null when the additive schema is absent,
 * the pilot is off, or a non-admin requested no live work; callers must leave
 * legacy reminders untouched in all three cases.
 */
export async function loadReminderWorkReadModel(
  executor: ReminderWorkExecutor,
  args: {
    session: ReminderWorkSession;
    today?: SgDate;
    now?: Date;
    /** Honoured for admins only; generates proposed enabled milestones while off. */
    preview?: boolean;
    /** Default false: completed history stays derivable internally but out of the queue. */
    includeCompleted?: boolean;
  },
): Promise<LoadedReminderWork | null> {
  const today = args.today ?? todayInSingapore();
  const source = await loadReminderWorkSource(executor, {
    session: args.session,
    preview: args.preview,
    today,
    now: args.now,
  });
  if (!source?.active) return null;

  const enabledMilestones = source.milestones
    .filter((milestone) => milestone.replacementEnabled)
    .map((milestone) => milestone.milestone);
  const generated = generateReminderWork({
    today,
    // `source.active` already accounts for the real pilot flag or admin preview.
    pilotEnabled: true,
    launch: source.launch,
    enabledMilestones,
    coverage: source.coverage,
    streamStates: source.streamStates,
    taskStates: source.taskStates,
    leads: source.leads,
    orders: source.orders,
  });

  const configuredRecipient = source.settings.escalationRecipientProfileId;
  const escalationRecipientProfileId = configuredRecipient &&
    source.directory.some((entry) => entry.profileId === configuredRecipient)
    ? configuredRecipient
    : null;
  const withAlerts = attachReminderWorkAlerts({
    tasks: generated.tasks,
    today,
    viewerProfileId: args.session.profile.id,
    reads: source.reads,
    escalationRecipientProfileId,
  });
  const visibleTasks = filterReminderWorkTasksForSession(withAlerts, {
    role: args.session.profile.role,
    viewerProfileId: args.session.profile.id,
    includeCompleted: args.includeCompleted,
  });
  const generatedAt = new Date().toISOString();
  const adminCorrectionView = args.session.profile.role === "admin";

  return {
    work: {
      today,
      generatedAt,
      pilotEnabled: source.settings.pilotEnabled,
      previewing: source.previewing,
      launch: source.launch,
      settings: source.settings,
      milestones: source.milestones,
      directory: source.directory,
      tasks: visibleTasks,
      unreadDueCount: reminderWorkBellCount(visibleTasks),
      dataQuality: adminCorrectionView ? generated.dataQuality : [],
      dateTargets: adminCorrectionView ? source.dateTargets : [],
    },
    legacyReplacements: deriveLegacyReminderReplacements({
      today,
      tasks: generated.tasks,
      leads: source.leads,
      enabledMilestones,
      milestoneDefs: source.milestones,
    }),
  };
}
