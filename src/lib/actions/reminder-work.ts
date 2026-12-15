"use server";

import "server-only";

import { revalidatePath } from "next/cache";

import {
  requireRole,
  requireSession,
  type SessionData,
} from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { ReminderWorkEvidenceKind } from "@/lib/db/schema";
import { todayInSingapore } from "@/lib/leads/sg-date";
import {
  evaluateReminderWorkAssignment,
  evaluateReminderWorkClaim,
} from "@/lib/reminders/work-engine";
import {
  loadReminderWorkReadModel,
  type LoadedReminderWork,
} from "@/lib/reminders/work-load";
import {
  ensureReminderWorkTaskState,
  insertReminderWorkAuditEvent,
  insertReminderWorkEvidence,
  insertReminderWorkTaskRead,
  lockReminderWorkEntity,
  lockReminderWorkSettings,
  recordReminderWorkDepositDate,
  recordReminderWorkShipmentDeparture,
  voidReminderWorkEvidence,
  writeReminderWorkStreamAssignment,
  writeReminderWorkTaskAssignment,
  type ReminderWorkTaskStateRow,
} from "@/lib/reminders/work-mutations";
import {
  reminderWorkSchemaPresent,
  type ReminderWorkExecutor,
  type ReminderWorkSession,
} from "@/lib/reminders/work-source";
import type {
  ReminderWorkLoadedTask,
  ReminderWorkMilestone,
  ReminderWorkResponsibility,
  ReminderWorkTaskKey,
} from "@/lib/reminders/work-types";
import {
  parseReminderWorkStateKey,
  reminderWorkActualDateSchema,
  reminderWorkAssignmentSchema,
  reminderWorkClaimSchema,
  reminderWorkFollowupCompletionSchema,
  reminderWorkPoHandoverSchema,
  reminderWorkSettingsSaveSchema,
  reminderWorkShippingArrangementSchema,
  reminderWorkShippingHandoverSchema,
  reminderWorkStreamHandoverSchema,
  reminderWorkTaskReadSchema,
  reminderWorkVendorCheckSchema,
  type ReminderWorkActionFailure,
  type ReminderWorkActualDateResult,
  type ReminderWorkHandoverTargetInput,
  type ReminderWorkHandoverTaskReferenceInput,
  type ReminderWorkSettingsSaveResult,
  type ReminderWorkTaskReferenceInput,
  type ReminderWorkTaskWriteResult,
} from "@/lib/reminders/work-validation";

function validationFailure(error: {
  issues: readonly { message: string }[];
}): ReminderWorkActionFailure {
  return {
    ok: false,
    code: "validation",
    error: error.issues[0]?.message ?? "Check the reminder work input and try again.",
  };
}

function forbidden(error: string): ReminderWorkActionFailure {
  return { ok: false, code: "forbidden", error };
}

async function actionSession(adminOnly: boolean): Promise<SessionData | null> {
  try {
    return adminOnly ? await requireRole(["admin"]) : await requireSession();
  } catch {
    return null;
  }
}

function revalidateReminderWorkPaths(): void {
  revalidatePath("/reminders");
  revalidatePath("/admin/reminders");
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505"
  );
}

type PreparedReminderWorkTask = {
  key: ReminderWorkTaskKey;
  loaded: LoadedReminderWork;
  task: ReminderWorkLoadedTask;
};

type PrepareTaskResult =
  | { ok: true; prepared: PreparedReminderWorkTask }
  | { ok: false; failure: ReminderWorkActionFailure };

function staleTaskFailure(
  input: ReminderWorkTaskReferenceInput,
  task: ReminderWorkLoadedTask,
): ReminderWorkActionFailure {
  return {
    ok: false,
    code: "stale",
    stateKey: input.stateKey,
    currentTaskVersion: task.assignment.ownershipVersion,
    currentStreamVersion: task.assignment.streamOwnershipVersion,
    error: "This reminder work changed. Reload it before writing.",
  };
}

async function prepareLockedTask(
  executor: ReminderWorkExecutor,
  session: ReminderWorkSession,
  input: ReminderWorkTaskReferenceInput,
): Promise<PrepareTaskResult> {
  const key = parseReminderWorkStateKey(input.stateKey);
  if (!key) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "validation",
        stateKey: input.stateKey,
        error: "The reminder work reference is not valid.",
      },
    };
  }
  if (!(await reminderWorkSchemaPresent(executor))) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "unavailable",
        stateKey: input.stateKey,
        error: "Reminder work storage is not available yet.",
      },
    };
  }
  if (!(await lockReminderWorkSettings(executor))) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "unavailable",
        stateKey: input.stateKey,
        error: "Reminder work settings are not initialized.",
      },
    };
  }
  if (!(await lockReminderWorkEntity(executor, key))) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "unavailable",
        stateKey: input.stateKey,
        error: "The source record for this reminder work is no longer available.",
      },
    };
  }

  const loaded = await loadReminderWorkReadModel(executor, {
    session,
    includeCompleted: true,
  });
  if (!loaded) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "disabled",
        stateKey: input.stateKey,
        error: "The reminder work pilot is not enabled.",
      },
    };
  }
  if (loaded.work.settings.version !== input.settingsVersion) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "stale",
        stateKey: input.stateKey,
        settingsVersion: loaded.work.settings.version,
        error: "Reminder work settings changed. Reload before writing.",
      },
    };
  }

  const milestoneDef = loaded.work.milestones.find(
    (row) => row.milestone === key.milestone,
  );
  if (milestoneDef && !milestoneDef.replacementEnabled) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "disabled",
        stateKey: input.stateKey,
        error: "This reminder work milestone is disabled.",
      },
    };
  }
  const task = loaded.work.tasks.find((row) => row.stateKey === input.stateKey);
  if (!task) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "not_found",
        stateKey: input.stateKey,
        error: "That reminder work item is not current for your role.",
      },
    };
  }
  if (
    task.assignment.ownershipVersion !== input.expectedTaskVersion ||
    task.assignment.streamOwnershipVersion !== input.expectedStreamVersion
  ) {
    return { ok: false, failure: staleTaskFailure(input, task) };
  }
  return { ok: true, prepared: { key, loaded, task } };
}

function taskSuccess(args: {
  stateKey: string;
  taskVersion: number;
  streamVersion: number;
  destinationStreamVersion?: number;
  evidenceId?: string;
}): ReminderWorkTaskWriteResult {
  return {
    ok: true,
    stateKey: args.stateKey,
    taskVersion: args.taskVersion,
    streamVersion: args.streamVersion,
    ...(args.destinationStreamVersion !== undefined
      ? { destinationStreamVersion: args.destinationStreamVersion }
      : {}),
    ...(args.evidenceId ? { evidenceId: args.evidenceId } : {}),
  };
}

async function runTaskMutation(
  session: SessionData,
  input: ReminderWorkTaskReferenceInput,
  mutate: (args: PreparedReminderWorkTask & {
    executor: ReminderWorkExecutor;
    state: ReminderWorkTaskStateRow;
  }) => Promise<ReminderWorkTaskWriteResult>,
): Promise<ReminderWorkTaskWriteResult> {
  try {
    const result = await db.transaction().execute(async (trx) => {
      const prepared = await prepareLockedTask(trx, session, input);
      if (!prepared.ok) return prepared.failure;
      const state = await ensureReminderWorkTaskState(
        trx,
        prepared.prepared.task,
      );
      return mutate({
        ...prepared.prepared,
        executor: trx,
        state,
      });
    });
    if (result.ok) revalidateReminderWorkPaths();
    return result;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return {
        ok: false,
        code: "duplicate",
        stateKey: input.stateKey,
        error: "This reminder work was already written. Reload before trying again.",
      };
    }
    return {
      ok: false,
      code: "save",
      stateKey: input.stateKey,
      error: "The server did not confirm this reminder work write. Reload before trying again.",
    };
  }
}

export async function markReminderWorkTaskRead(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkTaskReadSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);

  return runTaskMutation(session, parsed.data, async ({ executor, loaded, state, task }) => {
    await insertReminderWorkTaskRead(executor, {
      taskStateId: state.id,
      userId: session.profile.id,
      readOn: loaded.work.today,
    });
    return taskSuccess({
      stateKey: task.stateKey,
      taskVersion: state.ownership_version,
      streamVersion: task.assignment.streamOwnershipVersion,
    });
  });
}

function assignmentEvaluationFailure(
  evaluation:
    | { status: "conflict" | "not_eligible" | "not_open"; currentAssigneeProfileId: string | null; currentVersion: number }
    | { status: "conflict" | "not_eligible" | "not_open" },
  stateKey: string,
): ReminderWorkActionFailure {
  if (evaluation.status === "not_open") {
    return {
      ok: false,
      code: "not_open",
      stateKey,
      error: "This reminder work is already complete.",
    };
  }
  if (evaluation.status === "not_eligible") {
    return {
      ok: false,
      code: "not_eligible",
      stateKey,
      error: "That person is not eligible for this responsibility.",
    };
  }
  return {
    ok: false,
    code: "conflict",
    stateKey,
    currentAssigneeProfileId:
      "currentAssigneeProfileId" in evaluation
        ? evaluation.currentAssigneeProfileId
        : undefined,
    currentTaskVersion:
      "currentVersion" in evaluation ? evaluation.currentVersion : undefined,
    error: "This reminder work ownership changed. Reload before writing.",
  };
}

export async function claimReminderWorkTask(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkClaimSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);

  return runTaskMutation(session, parsed.data, async ({ executor, key, state, task }) => {
    const evaluation = evaluateReminderWorkClaim({
      task,
      profileId: session.profile.id,
      expectedVersion: parsed.data.expectedTaskVersion,
    });
    if (evaluation.status === "already_claimed") {
      return taskSuccess({
        stateKey: task.stateKey,
        taskVersion: evaluation.nextVersion,
        streamVersion: task.assignment.streamOwnershipVersion,
      });
    }
    if (evaluation.status !== "claim") {
      return assignmentEvaluationFailure(evaluation, task.stateKey);
    }
    const written = await writeReminderWorkTaskAssignment(executor, {
      key,
      responsibility: task.responsibility,
      assigneeProfileId: session.profile.id,
      expectedVersion: parsed.data.expectedTaskVersion,
      nextVersion: evaluation.nextVersion,
      actorProfileId: session.profile.id,
    });
    if (!written) return assignmentEvaluationFailure({ status: "conflict" }, task.stateKey);
    const stream = task.assignment.claimInheritsOrderStream
      ? await writeReminderWorkStreamAssignment(executor, {
          key,
          responsibility: task.responsibility,
          assigneeProfileId: session.profile.id,
          actorProfileId: session.profile.id,
        })
      : null;
    const streamVersion =
      stream?.after.ownership_version ?? task.assignment.streamOwnershipVersion;
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "task_claimed",
      subjectKey: task.stateKey,
      entityKind: task.entityKind,
      entityId: task.entityId,
      episodeKey: task.episodeKey,
      milestone: task.milestone,
      actorProfileId: session.profile.id,
      before: {
        assigneeProfileId: task.assignment.assigneeProfileId,
        ownershipVersion: state.ownership_version,
      },
      after: {
        assigneeProfileId: session.profile.id,
        ownershipVersion: evaluation.nextVersion,
      },
    });
    if (stream) {
      await insertReminderWorkAuditEvent(executor, {
        eventKind: "stream_assignment_changed",
        subjectKey: `${key.entityKind}|${key.entityId}|${key.episodeKey}|${task.responsibility}`,
        entityKind: task.entityKind,
        entityId: task.entityId,
        episodeKey: key.episodeKey,
        milestone: task.milestone,
        actorProfileId: session.profile.id,
        before: stream.before
          ? {
              assignmentMode: stream.before.assignment_mode,
              assigneeProfileId: stream.before.assignee_profile_id,
              ownershipVersion: stream.before.ownership_version,
            }
          : null,
        after: {
          assignmentMode: stream.after.assignment_mode,
          assigneeProfileId: stream.after.assignee_profile_id,
          ownershipVersion: stream.after.ownership_version,
        },
      });
    }
    return taskSuccess({
      stateKey: task.stateKey,
      taskVersion: evaluation.nextVersion,
      streamVersion,
    });
  });
}

export async function assignReminderWorkTask(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(true);
  if (!session) {
    return forbidden("Only an admin can assign reminder work.");
  }
  const parsed = reminderWorkAssignmentSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);

  return runTaskMutation(session, parsed.data, async ({ executor, key, state, task }) => {
    const evaluation = evaluateReminderWorkAssignment({
      task,
      assigneeProfileId: parsed.data.assigneeProfileId,
      expectedVersion: parsed.data.expectedTaskVersion,
    });
    if (evaluation.status === "no_op") {
      return taskSuccess({
        stateKey: task.stateKey,
        taskVersion: evaluation.nextVersion,
        streamVersion: task.assignment.streamOwnershipVersion,
      });
    }
    if (!("nextVersion" in evaluation)) {
      return assignmentEvaluationFailure(evaluation, task.stateKey);
    }
    const written = await writeReminderWorkTaskAssignment(executor, {
      key,
      responsibility: task.responsibility,
      assigneeProfileId: parsed.data.assigneeProfileId,
      expectedVersion: parsed.data.expectedTaskVersion,
      nextVersion: evaluation.nextVersion,
      actorProfileId: session.profile.id,
    });
    if (!written) return assignmentEvaluationFailure({ status: "conflict" }, task.stateKey);
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "task_assignment_changed",
      subjectKey: task.stateKey,
      entityKind: task.entityKind,
      entityId: task.entityId,
      episodeKey: task.episodeKey,
      milestone: task.milestone,
      actorProfileId: session.profile.id,
      before: {
        assigneeProfileId: task.assignment.assigneeProfileId,
        ownershipVersion: state.ownership_version,
      },
      after: {
        assigneeProfileId: parsed.data.assigneeProfileId,
        ownershipVersion: evaluation.nextVersion,
      },
    });
    return taskSuccess({
      stateKey: task.stateKey,
      taskVersion: evaluation.nextVersion,
      streamVersion: task.assignment.streamOwnershipVersion,
    });
  });
}

export async function handOverReminderWorkStream(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(true);
  if (!session) {
    return forbidden("Only an admin can hand over reminder work streams.");
  }
  const parsed = reminderWorkStreamHandoverSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);

  return runTaskMutation(session, parsed.data, async ({ executor, key, state, task }) => {
    if (
      parsed.data.assigneeProfileId !== null &&
      !task.assignment.eligibleProfileIds.includes(parsed.data.assigneeProfileId)
    ) {
      return {
        ok: false,
        code: "not_eligible",
        stateKey: task.stateKey,
        error: "That person is not actively eligible for this responsibility.",
      };
    }
    const stream = await writeReminderWorkStreamAssignment(executor, {
      key,
      responsibility: task.responsibility,
      assigneeProfileId: parsed.data.assigneeProfileId,
      actorProfileId: session.profile.id,
    });
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "stream_assignment_changed",
      subjectKey: `${key.entityKind}|${key.entityId}|${key.episodeKey}|${task.responsibility}`,
      entityKind: task.entityKind,
      entityId: task.entityId,
      episodeKey: key.episodeKey,
      milestone: task.milestone,
      actorProfileId: session.profile.id,
      before: stream.before
        ? {
            assignmentMode: stream.before.assignment_mode,
            assigneeProfileId: stream.before.assignee_profile_id,
            ownershipVersion: stream.before.ownership_version,
          }
        : null,
      after: {
        assignmentMode: stream.after.assignment_mode,
        assigneeProfileId: stream.after.assignee_profile_id,
        ownershipVersion: stream.after.ownership_version,
      },
    });
    return taskSuccess({
      stateKey: task.stateKey,
      taskVersion: state.ownership_version,
      streamVersion: stream.after.ownership_version,
    });
  });
}

function completionGate(args: {
  task: ReminderWorkLoadedTask;
  session: SessionData;
  milestone: ReminderWorkMilestone;
  action: ReminderWorkEvidenceKind;
}): ReminderWorkActionFailure | null {
  const { task, session, milestone } = args;
  if (task.milestone !== milestone) {
    return {
      ok: false,
      code: "validation",
      stateKey: task.stateKey,
      error: "This completion action does not match the reminder work milestone.",
    };
  }
  if (task.completion.status !== "open") {
    return {
      ok: false,
      code: "not_open",
      stateKey: task.stateKey,
      error: "This reminder work is already complete.",
    };
  }
  if (
    session.profile.role !== "admin" &&
    task.assignment.assigneeProfileId !== session.profile.id
  ) {
    return {
      ok: false,
      code: "not_owner",
      stateKey: task.stateKey,
      error: "Only the current owner or an admin can log this outcome.",
    };
  }
  const expectedAction =
    args.action === "followup_logged"
      ? "log_followup"
      : args.action === "po_handed_over"
        ? "record_po_handover"
        : args.action === "vendor_checked"
          ? "record_vendor_check"
          : args.action === "shipping_arranged"
            ? "record_shipping_arrangement"
            : "record_shipping_handover";
  if (task.completionReadiness.action !== expectedAction) {
    return {
      ok: false,
      code: "validation",
      stateKey: task.stateKey,
      error: "This task must be completed in its operational source instead.",
    };
  }
  if (!task.completionReadiness.ready) {
    const blockers = task.completionReadiness.requirements
      .filter((requirement) => !requirement.met)
      .map((requirement) => requirement.label);
    return {
      ok: false,
      code: "not_ready",
      stateKey: task.stateKey,
      blockers,
      error: blockers[0] ?? "This reminder work is not ready to complete.",
    };
  }
  return null;
}

async function completeEvidenceTask(args: {
  session: SessionData;
  input: ReminderWorkTaskReferenceInput & {
    outcome?: string;
    note?: string;
  };
  milestone: ReminderWorkMilestone;
  evidenceKind: ReminderWorkEvidenceKind;
}): Promise<ReminderWorkTaskWriteResult> {
  return runTaskMutation(args.session, args.input, async ({ executor, key, state, task }) => {
    const gate = completionGate({
      task,
      session: args.session,
      milestone: args.milestone,
      action: args.evidenceKind,
    });
    if (gate) return gate;
    const evidence = await insertReminderWorkEvidence(executor, {
      key,
      evidenceKind: args.evidenceKind,
      actorProfileId: args.session.profile.id,
      outcome: args.input.outcome || null,
      note: args.input.note || null,
    });
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "evidence_recorded",
      subjectKey: task.stateKey,
      entityKind: task.entityKind,
      entityId: task.entityId,
      episodeKey: task.episodeKey,
      milestone: task.milestone,
      actorProfileId: args.session.profile.id,
      before: { completion: task.completion },
      after: {
        evidenceId: evidence.id,
        evidenceKind: args.evidenceKind,
        outcome: args.input.outcome || null,
      },
    });
    return taskSuccess({
      stateKey: task.stateKey,
      taskVersion: state.ownership_version,
      streamVersion: task.assignment.streamOwnershipVersion,
      evidenceId: evidence.id,
    });
  });
}

export async function logReminderWorkFollowup(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkFollowupCompletionSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);
  return completeEvidenceTask({
    session,
    input: parsed.data,
    milestone: "appointment_followup",
    evidenceKind: "followup_logged",
  });
}

export async function logReminderWorkVendorCheck(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkVendorCheckSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);
  return completeEvidenceTask({
    session,
    input: parsed.data,
    milestone: "vendor_check",
    evidenceKind: "vendor_checked",
  });
}

export async function logReminderWorkShippingArrangement(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkShippingArrangementSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);
  return completeEvidenceTask({
    session,
    input: parsed.data,
    milestone: "shipping_arrangement",
    evidenceKind: "shipping_arranged",
  });
}

function handoverProfileId(
  handover: ReminderWorkHandoverTargetInput,
): string | null {
  return handover.kind === "profile" ? handover.profileId : null;
}

async function completeHandoverTask(args: {
  session: SessionData;
  input: ReminderWorkHandoverTaskReferenceInput & {
    note?: string;
    handover: ReminderWorkHandoverTargetInput;
  };
  milestone: "deposit_po_handover" | "shipping_handover";
  evidenceKind: "po_handed_over" | "shipping_handed_over";
  responsibility: ReminderWorkResponsibility;
}): Promise<ReminderWorkTaskWriteResult> {
  if (args.input.expectedDestinationStreamVersion === undefined) {
    return {
      ok: false,
      code: "validation",
      stateKey: args.input.stateKey,
      error: "The receiving stream version is required for this handover.",
    };
  }
  return runTaskMutation(args.session, args.input, async ({ executor, key, loaded, state, task }) => {
    const gate = completionGate({
      task,
      session: args.session,
      milestone: args.milestone,
      action: args.evidenceKind,
    });
    if (gate) return gate;
    if (task.completionReadiness.handoverResponsibility !== args.responsibility) {
      return {
        ok: false,
        code: "validation",
        stateKey: task.stateKey,
        error: "This handover action does not match the reminder work milestone.",
      };
    }
    const destination = task.handoverDestination;
    if (!destination || destination.responsibility !== args.responsibility) {
      return {
        ok: false,
        code: "validation",
        stateKey: task.stateKey,
        error: "The receiving work stream for this handover is not current.",
      };
    }
    if (
      destination.streamOwnershipVersion !==
      args.input.expectedDestinationStreamVersion
    ) {
      return {
        ok: false,
        code: "stale",
        stateKey: task.stateKey,
        currentStreamVersion: task.assignment.streamOwnershipVersion,
        currentDestinationStreamVersion: destination.streamOwnershipVersion,
        error: "The receiving work stream changed. Reload before confirming the handover.",
      };
    }
    const recipientProfileId = handoverProfileId(args.input.handover);
    if (recipientProfileId) {
      const recipient = loaded.work.directory.find(
        (entry) => entry.profileId === recipientProfileId,
      );
      if (!recipient?.responsibilities.includes(args.responsibility)) {
        return {
          ok: false,
          code: "not_eligible",
          stateKey: task.stateKey,
          error: "The handover recipient is not actively eligible for the next responsibility.",
        };
      }
    }

    const voidedEvidence = await voidReminderWorkEvidence(executor, {
      key,
      evidenceKind: args.evidenceKind,
      actorProfileId: args.session.profile.id,
      reason: "Superseded by a new legitimate handover after the operational source changed.",
    });
    const evidence = await insertReminderWorkEvidence(executor, {
      key,
      evidenceKind: args.evidenceKind,
      actorProfileId: args.session.profile.id,
      note: args.input.note || null,
      handoverToProfileId: recipientProfileId,
      handoverToSharedQueue: args.input.handover.kind === "shared_queue",
    });
    const stream = await writeReminderWorkStreamAssignment(executor, {
      key,
      responsibility: args.responsibility,
      assigneeProfileId: recipientProfileId,
      actorProfileId: args.session.profile.id,
    });
    for (const staleEvidence of voidedEvidence) {
      await insertReminderWorkAuditEvent(executor, {
        eventKind: "evidence_voided",
        subjectKey: task.stateKey,
        entityKind: task.entityKind,
        entityId: task.entityId,
        episodeKey: task.episodeKey,
        milestone: task.milestone,
        actorProfileId: args.session.profile.id,
        before: {
          evidenceId: staleEvidence.id,
          evidenceKind: staleEvidence.evidence_kind,
          occurredAt: staleEvidence.occurred_at,
        },
        after: {
          voidedBy: args.session.profile.id,
          voidReason: staleEvidence.void_reason,
        },
      });
    }
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "evidence_recorded",
      subjectKey: task.stateKey,
      entityKind: task.entityKind,
      entityId: task.entityId,
      episodeKey: task.episodeKey,
      milestone: task.milestone,
      actorProfileId: args.session.profile.id,
      before: { completion: task.completion },
      after: {
        evidenceId: evidence.id,
        evidenceKind: args.evidenceKind,
        handoverToProfileId: recipientProfileId,
        handoverToSharedQueue: args.input.handover.kind === "shared_queue",
      },
    });
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "stream_assignment_changed",
      subjectKey: `${key.entityKind}|${key.entityId}|${key.episodeKey}|${args.responsibility}`,
      entityKind: task.entityKind,
      entityId: task.entityId,
      episodeKey: key.episodeKey,
      milestone: task.milestone,
      actorProfileId: args.session.profile.id,
      before: stream.before
        ? {
            assignmentMode: stream.before.assignment_mode,
            assigneeProfileId: stream.before.assignee_profile_id,
            ownershipVersion: stream.before.ownership_version,
          }
        : null,
      after: {
        assignmentMode: stream.after.assignment_mode,
        assigneeProfileId: stream.after.assignee_profile_id,
        ownershipVersion: stream.after.ownership_version,
      },
    });
    return taskSuccess({
      stateKey: task.stateKey,
      taskVersion: state.ownership_version,
      streamVersion: task.assignment.streamOwnershipVersion,
      destinationStreamVersion: stream.after.ownership_version,
      evidenceId: evidence.id,
    });
  });
}

export async function completeReminderWorkPoHandover(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkPoHandoverSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);
  return completeHandoverTask({
    session,
    input: parsed.data,
    milestone: "deposit_po_handover",
    evidenceKind: "po_handed_over",
    responsibility: "vendor_management",
  });
}

export async function completeReminderWorkShippingHandover(
  input: unknown,
): Promise<ReminderWorkTaskWriteResult> {
  const session = await actionSession(false);
  if (!session) {
    return forbidden("You do not have access to reminder work.");
  }
  const parsed = reminderWorkShippingHandoverSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);
  return completeHandoverTask({
    session,
    input: parsed.data,
    milestone: "shipping_handover",
    evidenceKind: "shipping_handed_over",
    responsibility: "installation",
  });
}

function sortedCoverage(rows: readonly { profileId: string; responsibility: string }[]) {
  return [...rows].sort(
    (a, b) =>
      a.profileId.localeCompare(b.profileId) ||
      a.responsibility.localeCompare(b.responsibility),
  );
}

export async function saveReminderWorkSettings(
  input: unknown,
): Promise<ReminderWorkSettingsSaveResult> {
  const session = await actionSession(true);
  if (!session) {
    return forbidden("Only an admin can save reminder work settings.");
  }
  const parsed = reminderWorkSettingsSaveSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);

  try {
    const result = await db.transaction().execute(async (trx): Promise<ReminderWorkSettingsSaveResult> => {
      if (!(await reminderWorkSchemaPresent(trx))) {
        return {
          ok: false,
          code: "unavailable",
          error: "Reminder work storage is not available yet.",
        };
      }
      const settings = await trx
        .selectFrom("reminder_work_settings")
        .selectAll()
        .where("singleton", "=", true)
        .forUpdate()
        .executeTakeFirst();
      if (!settings) {
        return {
          ok: false,
          code: "unavailable",
          error: "Reminder work settings are not initialized.",
        };
      }
      if (settings.version !== parsed.data.expectedVersion) {
        return {
          ok: false,
          code: "conflict",
          currentVersion: settings.version,
          error: "Reminder work settings changed. Reload before saving.",
        };
      }

      const profileIds = new Set(parsed.data.coverage.map((row) => row.profileId));
      if (parsed.data.escalationRecipientProfileId) {
        profileIds.add(parsed.data.escalationRecipientProfileId);
      }
      const profileIdList = [...profileIds];
      const profileRows = profileIdList.length
        ? await trx
            .selectFrom("profiles")
            .select(["id", "role", "is_active"])
            .where("id", "in", profileIdList)
            .execute()
        : [];
      const profiles = new Map(profileRows.map((row) => [row.id, row]));
      for (const row of parsed.data.coverage) {
        const profile = profiles.get(row.profileId);
        if (!profile?.is_active) {
          return {
            ok: false,
            code: "validation",
            error: "Coverage can only include active profiles.",
          };
        }
        if (
          profile.role === "ops" &&
          (row.responsibility === "lead_intake" || row.responsibility === "consultation_sales")
        ) {
          return {
            ok: false,
            code: "validation",
            error: "Ops profiles cannot cover lead or consultation-sales work.",
          };
        }
      }
      if (parsed.data.escalationRecipientProfileId) {
        const recipient = profiles.get(parsed.data.escalationRecipientProfileId);
        if (!recipient?.is_active || recipient.role !== "admin") {
          return {
            ok: false,
            code: "validation",
            error: "The escalation recipient must be an active admin.",
          };
        }
      }

      const nextVersion = settings.version + 1;
      const updated = await trx
        .updateTable("reminder_work_settings")
        .set({
          pilot_enabled: parsed.data.pilotEnabled,
          escalation_recipient_profile_id: parsed.data.escalationRecipientProfileId,
          version: nextVersion,
          updated_by: session.profile.id,
        })
        .where("singleton", "=", true)
        .where("version", "=", parsed.data.expectedVersion)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows ?? 0) !== 1) {
        return {
          ok: false,
          code: "conflict",
          currentVersion: settings.version,
          error: "Reminder work settings changed. Reload before saving.",
        };
      }

      const milestoneRows = await trx
        .selectFrom("reminder_work_milestone_defs")
        .select(["milestone", "replacement_enabled"])
        .orderBy("sort_position", "asc")
        .execute();
      for (const row of milestoneRows) {
        const replacementEnabled = parsed.data.enabledMilestones.includes(row.milestone);
        await trx
          .updateTable("reminder_work_milestone_defs")
          .set({
            replacement_enabled: replacementEnabled,
            updated_by: session.profile.id,
          })
          .where("milestone", "=", row.milestone)
          .execute();
      }

      const existingCoverage = await trx
        .selectFrom("reminder_work_profile_responsibilities")
        .selectAll()
        .execute();
      const existingByKey = new Map(
        existingCoverage.map((row) => [
          `${row.profile_id}|${row.responsibility}`,
          row,
        ]),
      );
      const desiredByKey = new Map(
        parsed.data.coverage.map((row) => [
          `${row.profileId}|${row.responsibility}`,
          row,
        ]),
      );
      const beforeCoverage = sortedCoverage(
        existingCoverage
          .filter((row) => row.is_active)
          .map((row) => ({
            profileId: row.profile_id,
            responsibility: row.responsibility,
          })),
      );
      const now = new Date();
      for (const row of existingCoverage) {
        const key = `${row.profile_id}|${row.responsibility}`;
        if (!row.is_active || desiredByKey.has(key)) continue;
        await trx
          .updateTable("reminder_work_profile_responsibilities")
          .set({
            is_active: false,
            deactivated_at: now,
            deactivated_by: session.profile.id,
          })
          .where("id", "=", row.id)
          .execute();
      }
      for (const row of parsed.data.coverage) {
        const key = `${row.profileId}|${row.responsibility}`;
        const existing = existingByKey.get(key);
        if (!existing) {
          await trx
            .insertInto("reminder_work_profile_responsibilities")
            .values({
              profile_id: row.profileId,
              responsibility: row.responsibility,
              is_active: true,
              created_by: session.profile.id,
            })
            .execute();
        } else if (!existing.is_active) {
          await trx
            .updateTable("reminder_work_profile_responsibilities")
            .set({
              is_active: true,
              deactivated_at: null,
              deactivated_by: null,
            })
            .where("id", "=", existing.id)
            .execute();
        }
      }

      await insertReminderWorkAuditEvent(trx, {
        eventKind: "settings_changed",
        subjectKey: "reminder_work_settings",
        actorProfileId: session.profile.id,
        before: {
          pilotEnabled: settings.pilot_enabled,
          escalationRecipientProfileId: settings.escalation_recipient_profile_id,
          version: settings.version,
          enabledMilestones: milestoneRows
            .filter((row) => row.replacement_enabled)
            .map((row) => row.milestone),
        },
        after: {
          pilotEnabled: parsed.data.pilotEnabled,
          escalationRecipientProfileId: parsed.data.escalationRecipientProfileId,
          version: nextVersion,
          enabledMilestones: parsed.data.enabledMilestones,
        },
      });
      await insertReminderWorkAuditEvent(trx, {
        eventKind: "responsibility_coverage_changed",
        subjectKey: "reminder_work_profile_responsibilities",
        actorProfileId: session.profile.id,
        before: beforeCoverage,
        after: sortedCoverage(parsed.data.coverage),
      });
      return { ok: true, version: nextVersion };
    });
    if (result.ok) revalidateReminderWorkPaths();
    return result;
  } catch {
    return {
      ok: false,
      code: "save",
      error: "The server did not confirm the reminder work settings save. Reload before trying again.",
    };
  }
}

function sameTimestampToken(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return new Date(left).toISOString() === new Date(right).toISOString();
}

function orderIdFromDateTargetKey(targetKey: string): string | null {
  const orderId = targetKey.split("|")[1];
  return orderId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)
    ? orderId
    : null;
}

export async function saveReminderWorkActualDate(
  input: unknown,
): Promise<ReminderWorkActualDateResult> {
  const session = await actionSession(true);
  if (!session) {
    return forbidden("Only an admin can correct reminder work actual dates.");
  }
  const parsed = reminderWorkActualDateSchema.safeParse(input);
  if (!parsed.success) return validationFailure(parsed.error);
  const today = todayInSingapore();
  if (parsed.data.actualDate > today) {
    return {
      ok: false,
      code: "validation",
      targetKey: parsed.data.targetKey,
      error: "Actual dates cannot be in the future in Singapore time.",
    };
  }

  try {
    const result = await db.transaction().execute(async (trx): Promise<ReminderWorkActualDateResult> => {
      if (!(await reminderWorkSchemaPresent(trx))) {
        return {
          ok: false,
          code: "unavailable",
          targetKey: parsed.data.targetKey,
          error: "Reminder work storage is not available yet.",
        };
      }
      const orderId = orderIdFromDateTargetKey(parsed.data.targetKey);
      if (!orderId) {
        return {
          ok: false,
          code: "validation",
          targetKey: parsed.data.targetKey,
          error: "The actual-date target is not valid.",
        };
      }
      const locked = await lockReminderWorkEntity(trx, {
        entityKind: "order",
        entityId: orderId,
      });
      if (!locked) {
        return {
          ok: false,
          code: "unavailable",
          targetKey: parsed.data.targetKey,
          error: "This order is no longer available.",
        };
      }

      const loaded = await loadReminderWorkReadModel(trx, {
        session,
        preview: true,
        includeCompleted: true,
      });
      const target = loaded?.work.dateTargets.find(
        (row) => row.targetKey === parsed.data.targetKey,
      );
      if (!loaded || !target) {
        return {
          ok: false,
          code: "not_found",
          targetKey: parsed.data.targetKey,
          error: "That actual-date target is not active for this order episode.",
        };
      }
      if (
        target.recordId !== parsed.data.expectedRecordId ||
        !sameTimestampToken(target.updatedAt, parsed.data.expectedRecordUpdatedAt)
      ) {
        return {
          ok: false,
          code: "conflict",
          targetKey: parsed.data.targetKey,
          recordId: target.recordId,
          error: "This actual date changed. Reload the correction target before saving.",
        };
      }

      const saved = target.kind === "deposit"
        ? await recordReminderWorkDepositDate(trx, {
            target,
            actualReceivedOn: parsed.data.actualDate,
            reason: parsed.data.reason,
            actorProfileId: session.profile.id,
          })
        : await recordReminderWorkShipmentDeparture(trx, {
            target,
            actualDepartedOn: parsed.data.actualDate,
            reason: parsed.data.reason,
            actorProfileId: session.profile.id,
          });
      if (!saved) {
        return {
          ok: false,
          code: "conflict",
          targetKey: parsed.data.targetKey,
          recordId: target.recordId,
          error: "This actual date changed. Reload the correction target before saving.",
        };
      }
      await insertReminderWorkAuditEvent(trx, {
        eventKind:
          target.kind === "deposit"
            ? "deposit_date_recorded"
            : "shipment_departure_recorded",
        subjectKey: target.targetKey,
        entityKind: "order",
        entityId: target.orderId,
        episodeKey: target.kind === "deposit" ? target.episodeKey : null,
        actorProfileId: session.profile.id,
        before: {
          recordId: target.recordId,
          actualDate:
            target.kind === "deposit" ? target.actualReceivedOn : target.actualDepartedOn,
        },
        after: {
          recordId: saved.id,
          actualDate: parsed.data.actualDate,
          reason: parsed.data.reason,
        },
      });
      return { ok: true, targetKey: target.targetKey, recordId: saved.id };
    });
    if (result.ok) revalidateReminderWorkPaths();
    return result;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return {
        ok: false,
        code: "duplicate",
        targetKey: parsed.data.targetKey,
        error: "This actual date was already recorded. Reload before trying again.",
      };
    }
    return {
      ok: false,
      code: "save",
      targetKey: parsed.data.targetKey,
      error: "The server did not confirm this actual-date correction. Reload before trying again.",
    };
  }
}
