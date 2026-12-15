import "server-only";

import { sql, type Selectable } from "kysely";

import type {
  Json,
  ReminderWorkAuditEventKind,
  ReminderWorkEvidence,
  ReminderWorkEvidenceKind,
  ReminderWorkStreams,
  ReminderWorkTaskStates,
} from "@/lib/db/schema";
import type { SgDate } from "@/lib/leads/sg-date";

import { reminderWorkStreamEpisodeKeyFor } from "./work-engine";
import type { ReminderWorkExecutor } from "./work-source";
import type {
  ReminderWorkDepositDateTarget,
  ReminderWorkEntityKind,
  ReminderWorkMilestone,
  ReminderWorkResponsibility,
  ReminderWorkShipmentDepartureDateTarget,
  ReminderWorkTask,
  ReminderWorkTaskKey,
} from "./work-types";

export type ReminderWorkTaskStateRow = Selectable<ReminderWorkTaskStates>;
export type ReminderWorkStreamRow = Selectable<ReminderWorkStreams>;
export type ReminderWorkEvidenceRow = Selectable<ReminderWorkEvidence>;

export async function lockReminderWorkSettings(
  executor: ReminderWorkExecutor,
): Promise<boolean> {
  return Boolean(
    await executor
      .selectFrom("reminder_work_settings")
      .select("singleton")
      .where("singleton", "=", true)
      .forUpdate()
      .executeTakeFirst(),
  );
}

/**
 * Serialize concurrent writes for all tasks belonging to one source entity.
 * The row lock is held to commit even though the source row itself is never
 * mutated, which lets materialisation happen safely under concurrency.
 */
export async function lockReminderWorkEntity(
  executor: ReminderWorkExecutor,
  key: Pick<ReminderWorkTaskKey, "entityKind" | "entityId">,
): Promise<boolean> {
  if (key.entityKind === "lead") {
    return Boolean(
      await executor
        .selectFrom("leads")
        .select("id")
        .where("id", "=", key.entityId)
        .forUpdate()
        .executeTakeFirst(),
    );
  }
  if (key.entityKind === "appointment") {
    return Boolean(
      await executor
        .selectFrom("appointments")
        .select("id")
        .where("id", "=", key.entityId)
        .forUpdate()
        .executeTakeFirst(),
    );
  }
  return Boolean(
    await executor
      .selectFrom("orders")
      .select("id")
      .where("id", "=", key.entityId)
      .forUpdate()
      .executeTakeFirst(),
  );
}

async function selectTaskState(
  executor: ReminderWorkExecutor,
  key: ReminderWorkTaskKey,
  forUpdate = false,
): Promise<ReminderWorkTaskStateRow | undefined> {
  let query = executor
    .selectFrom("reminder_work_task_states")
    .selectAll()
    .where("entity_kind", "=", key.entityKind)
    .where("entity_id", "=", key.entityId)
    .where("episode_key", "=", key.episodeKey)
    .where("milestone", "=", key.milestone);
  if (forUpdate) query = query.forUpdate();
  return query.executeTakeFirst();
}

/**
 * Materialise the stable row for a live derived task without changing routing.
 * Auto/null is deliberately not the current derived assignee: persisted auto
 * rows remain transparent to later coverage changes, while manual/shared rows
 * are the only routing overrides.
 */
export async function ensureReminderWorkTaskState(
  executor: ReminderWorkExecutor,
  task: ReminderWorkTask,
): Promise<ReminderWorkTaskStateRow> {
  const existing = await selectTaskState(executor, task, true);
  if (existing) return existing;

  await executor
    .insertInto("reminder_work_task_states")
    .values({
      entity_kind: task.entityKind,
      entity_id: task.entityId,
      episode_key: task.episodeKey,
      milestone: task.milestone,
      responsibility: task.responsibility,
      assignment_mode: "auto",
      assignee_profile_id: null,
      ownership_version: 0,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["entity_kind", "entity_id", "episode_key", "milestone"])
        .doNothing(),
    )
    .execute();

  const row = await selectTaskState(executor, task, true);
  if (!row) throw new Error("Could not materialise reminder work task");
  return row;
}

/** Compare-and-set task ownership. Returns false when the row moved underneath the caller. */
export async function writeReminderWorkTaskAssignment(
  executor: ReminderWorkExecutor,
  args: {
    key: ReminderWorkTaskKey;
    responsibility: ReminderWorkResponsibility;
    assigneeProfileId: string | null;
    expectedVersion: number;
    nextVersion: number;
    actorProfileId: string;
    at?: Date;
  },
): Promise<boolean> {
  const result = await executor
    .updateTable("reminder_work_task_states")
    .set({
      responsibility: args.responsibility,
      assignment_mode: args.assigneeProfileId === null ? "shared" : "manual",
      assignee_profile_id: args.assigneeProfileId,
      ownership_version: args.nextVersion,
      assigned_by: args.actorProfileId,
      assigned_at: args.at ?? new Date(),
    })
    .where("entity_kind", "=", args.key.entityKind)
    .where("entity_id", "=", args.key.entityId)
    .where("episode_key", "=", args.key.episodeKey)
    .where("milestone", "=", args.key.milestone)
    .where("ownership_version", "=", args.expectedVersion)
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) === 1;
}

/**
 * Write same-responsibility stream routing. Follow-up tasks use their stripped
 * sequence episode key, so one handover is inherited by future checkpoints.
 */
export async function writeReminderWorkStreamAssignment(
  executor: ReminderWorkExecutor,
  args: {
    key: ReminderWorkTaskKey;
    responsibility: ReminderWorkResponsibility;
    assigneeProfileId: string | null;
    actorProfileId: string;
    at?: Date;
  },
): Promise<{ before: ReminderWorkStreamRow | null; after: ReminderWorkStreamRow }> {
  const episodeKey = reminderWorkStreamEpisodeKeyFor(args.key);
  const existing = await executor
    .selectFrom("reminder_work_streams")
    .selectAll()
    .where("entity_kind", "=", args.key.entityKind)
    .where("entity_id", "=", args.key.entityId)
    .where("episode_key", "=", episodeKey)
    .where("responsibility", "=", args.responsibility)
    .forUpdate()
    .executeTakeFirst();

  const values = {
    assignment_mode: args.assigneeProfileId === null ? "shared" : "manual",
    assignee_profile_id: args.assigneeProfileId,
    assigned_by: args.actorProfileId,
    assigned_at: args.at ?? new Date(),
  } as const;

  if (!existing) {
    const after = await executor
      .insertInto("reminder_work_streams")
      .values({
        entity_kind: args.key.entityKind,
        entity_id: args.key.entityId,
        episode_key: episodeKey,
        responsibility: args.responsibility,
        ...values,
        ownership_version: 1,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { before: null, after };
  }

  const after = await executor
    .updateTable("reminder_work_streams")
    .set({
      ...values,
      ownership_version: existing.ownership_version + 1,
    })
    .where("id", "=", existing.id)
    .where("ownership_version", "=", existing.ownership_version)
    .returningAll()
    .executeTakeFirst();
  if (!after) throw new Error("Reminder work stream changed during handover");
  return { before: existing, after };
}

export async function insertReminderWorkEvidence(
  executor: ReminderWorkExecutor,
  args: {
    key: ReminderWorkTaskKey;
    evidenceKind: ReminderWorkEvidenceKind;
    actorProfileId: string;
    occurredAt?: Date;
    outcome?: string | null;
    note?: string | null;
    handoverToProfileId?: string | null;
    handoverToSharedQueue?: boolean;
  },
): Promise<{ id: string }> {
  return executor
    .insertInto("reminder_work_evidence")
    .values({
      entity_kind: args.key.entityKind,
      entity_id: args.key.entityId,
      episode_key: args.key.episodeKey,
      milestone: args.key.milestone,
      evidence_kind: args.evidenceKind,
      actor_id: args.actorProfileId,
      occurred_at: args.occurredAt ?? new Date(),
      outcome: args.outcome ?? null,
      note: args.note ?? null,
      handover_to_profile_id: args.handoverToProfileId ?? null,
      handover_to_shared_queue: args.handoverToSharedQueue === true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

/**
 * Void active evidence for one task/kind while retaining the row as history.
 * Callers use this immediately before a legitimate replacement inside the
 * source-entity lock; the unique active-evidence index otherwise mistakes
 * already-stale operational evidence for a duplicate submission.
 */
export async function voidReminderWorkEvidence(
  executor: ReminderWorkExecutor,
  args: {
    key: ReminderWorkTaskKey;
    evidenceKind: ReminderWorkEvidenceKind;
    actorProfileId: string;
    reason: string;
    at?: Date;
  },
): Promise<ReminderWorkEvidenceRow[]> {
  return executor
    .updateTable("reminder_work_evidence")
    .set({
      voided_at: args.at ?? new Date(),
      voided_by: args.actorProfileId,
      void_reason: args.reason,
    })
    .where("entity_kind", "=", args.key.entityKind)
    .where("entity_id", "=", args.key.entityId)
    .where("episode_key", "=", args.key.episodeKey)
    .where("milestone", "=", args.key.milestone)
    .where("evidence_kind", "=", args.evidenceKind)
    .where("voided_at", "is", null)
    .returningAll()
    .execute();
}

function auditJson(value: unknown): Json | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value)) as Json;
}

function auditJsonb(value: unknown) {
  const json = auditJson(value);
  if (json === undefined) return null;
  return sql<Json>`cast(${JSON.stringify(json)} as jsonb)`;
}

export async function insertReminderWorkAuditEvent(
  executor: ReminderWorkExecutor,
  args: {
    eventKind: ReminderWorkAuditEventKind;
    subjectKey: string;
    entityKind?: ReminderWorkEntityKind | null;
    entityId?: string | null;
    episodeKey?: string | null;
    milestone?: ReminderWorkMilestone | null;
    actorProfileId: string;
    before?: unknown;
    after?: unknown;
    dedupeKey?: string | null;
    occurredAt?: Date;
  },
): Promise<void> {
  await executor
    .insertInto("reminder_work_audit_events")
    .values({
      event_kind: args.eventKind,
      subject_key: args.subjectKey,
      entity_kind: args.entityKind ?? null,
      entity_id: args.entityId ?? null,
      episode_key: args.episodeKey ?? null,
      milestone: args.milestone ?? null,
      actor_id: args.actorProfileId,
      occurred_at: args.occurredAt ?? new Date(),
      before: auditJsonb(args.before),
      after: auditJsonb(args.after),
      dedupe_key: args.dedupeKey ?? null,
    })
    .execute();
}

/** Personal daily read receipt. Re-reading the same day refreshes read_at without ownership changes. */
export async function insertReminderWorkTaskRead(
  executor: ReminderWorkExecutor,
  args: {
    taskStateId: string;
    userId: string;
    readOn: SgDate;
    at?: Date;
  },
): Promise<void> {
  const at = args.at ?? new Date();
  await executor
    .insertInto("reminder_work_task_reads")
    .values({
      task_state_id: args.taskStateId,
      user_id: args.userId,
      read_on: args.readOn,
      read_at: at,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["task_state_id", "user_id", "read_on"])
        .doUpdateSet({ read_at: at }),
    )
    .execute();
}

/** Supersede the active deposit date row, then insert its correction. Null means a stale row token. */
export async function recordReminderWorkDepositDate(
  executor: ReminderWorkExecutor,
  args: {
    target: ReminderWorkDepositDateTarget;
    actualReceivedOn: SgDate;
    reason: string;
    actorProfileId: string;
    at?: Date;
  },
): Promise<{ id: string } | null> {
  const at = args.at ?? new Date();
  if (args.target.recordId) {
    const superseded = await executor
      .updateTable("reminder_work_order_deposit_dates")
      .set({
        superseded_at: at,
        superseded_by: args.actorProfileId,
        supersede_reason: args.reason,
      })
      .where("id", "=", args.target.recordId)
      .where("superseded_at", "is", null)
      .executeTakeFirst();
    if (Number(superseded.numUpdatedRows ?? 0) !== 1) return null;
  }
  return executor
    .insertInto("reminder_work_order_deposit_dates")
    .values({
      order_id: args.target.orderId,
      order_payment_id: args.target.orderPaymentId,
      episode_key: args.target.episodeKey,
      actual_received_on: args.actualReceivedOn,
      recorded_by: args.actorProfileId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

/** Supersede the active shipment-departure row, then insert its correction. Null means a stale row token. */
export async function recordReminderWorkShipmentDeparture(
  executor: ReminderWorkExecutor,
  args: {
    target: ReminderWorkShipmentDepartureDateTarget;
    actualDepartedOn: SgDate;
    reason: string;
    actorProfileId: string;
    at?: Date;
  },
): Promise<{ id: string } | null> {
  const at = args.at ?? new Date();
  if (args.target.recordId) {
    const superseded = await executor
      .updateTable("reminder_work_shipment_departures")
      .set({
        superseded_at: at,
        superseded_by: args.actorProfileId,
        supersede_reason: args.reason,
      })
      .where("id", "=", args.target.recordId)
      .where("superseded_at", "is", null)
      .executeTakeFirst();
    if (Number(superseded.numUpdatedRows ?? 0) !== 1) return null;
  }
  return executor
    .insertInto("reminder_work_shipment_departures")
    .values({
      order_id: args.target.orderId,
      category: args.target.category,
      actual_departed_on: args.actualDepartedOn,
      recorded_by: args.actorProfileId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}
