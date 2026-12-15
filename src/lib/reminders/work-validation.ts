import { z } from "zod";

import {
  REMINDER_WORK_ENTITY_KINDS,
  REMINDER_WORK_MILESTONES,
  REMINDER_WORK_RESPONSIBILITIES,
  type ReminderWorkEntityKind,
  type ReminderWorkMilestone,
  type ReminderWorkTaskKey,
} from "./work-types";

/**
 * Client/server contracts for reminder-work writes. These schemas validate
 * shape only; every action re-derives the live task inside its transaction
 * before applying role, ownership, eligibility, readiness and version rules.
 */

const versionSchema = z.number().int().min(0).max(1_000_000_000);
const noteSchema = z.string().trim().max(1000).optional();
const outcomeSchema = z.string().trim().min(1).max(300);

export const reminderWorkMilestoneSchema = z.enum(REMINDER_WORK_MILESTONES);
export const reminderWorkResponsibilitySchema = z.enum(
  REMINDER_WORK_RESPONSIBILITIES,
);
export const reminderWorkEntityKindSchema = z.enum(REMINDER_WORK_ENTITY_KINDS);

/** Parse the opaque state key without trusting it; callers must still match a live task. */
export function parseReminderWorkStateKey(
  stateKey: string,
): ReminderWorkTaskKey | null {
  const parts = stateKey.split("|");
  if (parts.length < 4) return null;
  const [entityKind, entityId] = parts;
  const milestone = parts[parts.length - 1];
  const episodeKey = parts.slice(2, -1).join("|");
  if (
    !(REMINDER_WORK_ENTITY_KINDS as readonly string[]).includes(entityKind) ||
    !(REMINDER_WORK_MILESTONES as readonly string[]).includes(milestone) ||
    !z.uuid().safeParse(entityId).success ||
    episodeKey.trim().length === 0
  ) {
    return null;
  }
  return {
    entityKind: entityKind as ReminderWorkEntityKind,
    entityId,
    episodeKey,
    milestone: milestone as ReminderWorkMilestone,
  };
}

export const reminderWorkSettingsSaveSchema = z
  .strictObject({
    expectedVersion: versionSchema,
    pilotEnabled: z.boolean(),
    enabledMilestones: z
      .array(reminderWorkMilestoneSchema)
      .max(REMINDER_WORK_MILESTONES.length),
    coverage: z
      .array(
        z.strictObject({
          profileId: z.uuid(),
          responsibility: reminderWorkResponsibilitySchema,
        }),
      )
      .max(500),
    escalationRecipientProfileId: z.uuid().nullable(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.enabledMilestones).size !== value.enabledMilestones.length) {
      ctx.addIssue({
        code: "custom",
        path: ["enabledMilestones"],
        message: "Each milestone can only be enabled once.",
      });
    }
    const seen = new Set<string>();
    value.coverage.forEach((row, index) => {
      const key = `${row.profileId}|${row.responsibility}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["coverage", index],
          message: "Each profile and responsibility pair can only appear once.",
        });
      }
      seen.add(key);
    });
  });

/**
 * Versions shown by the read model. They are deliberately required on every
 * task write, including read receipts: a stale or forged task reference must
 * fail closed rather than materialise state for a task the viewer did not see.
 */
export const reminderWorkTaskReferenceSchema = z.strictObject({
  stateKey: z.string().min(1).max(512),
  expectedTaskVersion: versionSchema,
  expectedStreamVersion: versionSchema,
  settingsVersion: versionSchema,
});

export const reminderWorkTaskReadSchema = reminderWorkTaskReferenceSchema;

export const reminderWorkClaimSchema = reminderWorkTaskReferenceSchema;

export const reminderWorkAssignmentSchema = reminderWorkTaskReferenceSchema.extend({
  /** Null returns the selected task to its eligible shared queue. */
  assigneeProfileId: z.uuid().nullable(),
});

export const reminderWorkStreamHandoverSchema =
  reminderWorkTaskReferenceSchema.extend({
    /** Null hands future same-responsibility sibling work back to the shared queue. */
    assigneeProfileId: z.uuid().nullable(),
  });

export const reminderWorkFollowupCompletionSchema =
  reminderWorkTaskReferenceSchema.extend({
    outcome: outcomeSchema,
    note: noteSchema,
  });

export const reminderWorkVendorCheckSchema =
  reminderWorkTaskReferenceSchema.extend({
    outcome: outcomeSchema,
    note: noteSchema,
  });

export const reminderWorkShippingArrangementSchema =
  reminderWorkTaskReferenceSchema.extend({
    outcome: z.string().trim().max(300).optional(),
    note: noteSchema,
  });

export const reminderWorkHandoverTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("profile"),
    profileId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal("shared_queue"),
  }),
]);

export const reminderWorkHandoverTaskReferenceSchema =
  reminderWorkTaskReferenceSchema.extend({
    /** Receiving stream token exposed as task.handoverDestination; actions require it. */
    expectedDestinationStreamVersion: versionSchema.optional(),
  });

export const reminderWorkPoHandoverSchema =
  reminderWorkHandoverTaskReferenceSchema.extend({
    handover: reminderWorkHandoverTargetSchema,
    note: noteSchema,
  });

export const reminderWorkShippingHandoverSchema =
  reminderWorkHandoverTaskReferenceSchema.extend({
    handover: reminderWorkHandoverTargetSchema,
    note: noteSchema,
  });

/** Admin correction of an explicit actual date exposed by a read-model target. */
export const reminderWorkActualDateSchema = z.strictObject({
  targetKey: z.string().min(1).max(300),
  /** Null means the read model showed no active explicit date row. */
  expectedRecordId: z.uuid().nullable(),
  /** Exact updatedAt token from the target; null when no row exists. */
  expectedRecordUpdatedAt: z.iso.datetime().nullable(),
  actualDate: z.iso.date(),
  reason: z.string().trim().min(3).max(500),
});

export type ReminderWorkSettingsSaveInput = z.infer<
  typeof reminderWorkSettingsSaveSchema
>;
export type ReminderWorkTaskReferenceInput = z.infer<
  typeof reminderWorkTaskReferenceSchema
>;
export type ReminderWorkHandoverTaskReferenceInput = z.infer<
  typeof reminderWorkHandoverTaskReferenceSchema
>;
export type ReminderWorkAssignmentInput = z.infer<
  typeof reminderWorkAssignmentSchema
>;
export type ReminderWorkStreamHandoverInput = z.infer<
  typeof reminderWorkStreamHandoverSchema
>;
export type ReminderWorkFollowupCompletionInput = z.infer<
  typeof reminderWorkFollowupCompletionSchema
>;
export type ReminderWorkVendorCheckInput = z.infer<
  typeof reminderWorkVendorCheckSchema
>;
export type ReminderWorkShippingArrangementInput = z.infer<
  typeof reminderWorkShippingArrangementSchema
>;
export type ReminderWorkHandoverTargetInput = z.infer<
  typeof reminderWorkHandoverTargetSchema
>;
export type ReminderWorkPoHandoverInput = z.infer<
  typeof reminderWorkPoHandoverSchema
>;
export type ReminderWorkShippingHandoverInput = z.infer<
  typeof reminderWorkShippingHandoverSchema
>;
export type ReminderWorkActualDateInput = z.infer<
  typeof reminderWorkActualDateSchema
>;

export type ReminderWorkFailureCode =
  | "validation"
  | "forbidden"
  | "unavailable"
  | "disabled"
  | "not_found"
  | "stale"
  | "conflict"
  | "not_eligible"
  | "not_open"
  | "not_owner"
  | "not_ready"
  | "duplicate"
  | "save";

export type ReminderWorkActionFailure = {
  ok: false;
  code: ReminderWorkFailureCode;
  error: string;
  stateKey?: string;
  targetKey?: string;
  currentVersion?: number;
  currentTaskVersion?: number;
  currentStreamVersion?: number;
  currentDestinationStreamVersion?: number;
  settingsVersion?: number;
  currentAssigneeProfileId?: string | null;
  recordId?: string | null;
  blockers?: string[];
};

export type ReminderWorkSettingsSaveResult =
  | { ok: true; version: number }
  | ReminderWorkActionFailure;

export type ReminderWorkTaskWriteResult =
  | {
      ok: true;
      stateKey: string;
      taskVersion: number;
      /** Origin stream token for the task after the write. */
      streamVersion: number;
      /** Receiving stream token after a cross-responsibility handover. */
      destinationStreamVersion?: number;
      evidenceId?: string;
    }
  | ReminderWorkActionFailure;

export type ReminderWorkActualDateResult =
  | { ok: true; targetKey: string; recordId: string }
  | ReminderWorkActionFailure;
