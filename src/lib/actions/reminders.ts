"use server";

import "server-only";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireRole, requireSession } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { loadReminders } from "@/lib/reminders/load";
import {
  REMINDER_RULE_KEYS,
  type ReminderRuleKey,
} from "@/lib/reminders/rules";

const MAX_DAYS = 3650;

const setReadSchema = z.object({
  key: z.string().min(1).max(512),
  read: z.boolean(),
});

/**
 * Marks the CURRENT occurrence read or unread for the signed-in user.
 *
 * The key is never trusted: every current occurrence is re-derived under the
 * caller's role and the supplied key must match one exactly, so a forged,
 * stale, or other-role key is rejected rather than persisted. Ops have no
 * lead occurrences to match at all.
 */
export async function setReminderRead(input: unknown): Promise<void> {
  const session = await requireSession();
  const parsed = setReadSchema.parse(input);

  const data = await loadReminders({
    userId: session.user.id,
    role: session.profile.role,
  });
  const target = data.occurrences.find(
    (o) => o.key === parsed.key && o.isDue,
  );
  if (!target) {
    throw new Error("That reminder is no longer current");
  }

  await db
    .insertInto("reminder_read_receipts")
    .values({
      user_id: session.user.id,
      rule_key: target.ruleKey,
      entity_id: target.entityId,
      anchor_key: target.anchorKey,
      occurrence_due: target.occurrenceDue,
      is_read: parsed.read,
      read_at: parsed.read ? new Date() : null,
    })
    .onConflict((oc) =>
      oc
        .columns([
          "user_id",
          "rule_key",
          "entity_id",
          "anchor_key",
          "occurrence_due",
        ])
        .doUpdateSet({
          is_read: parsed.read,
          read_at: parsed.read ? new Date() : null,
        }),
    )
    .execute();

  revalidatePath("/reminders");
}

const ruleConfigSchema = z.object({
  rules: z
    .array(
      z.object({
        key: z
          .string()
          .refine((k): k is ReminderRuleKey =>
            (REMINDER_RULE_KEYS as readonly string[]).includes(k),
          ),
        enabled: z.boolean(),
        delayDays: z.number().int().min(0).max(MAX_DAYS),
        repeatDays: z.number().int().min(1).max(MAX_DAYS).nullable(),
      }),
    )
    .min(1),
});

/** Admin edits to timing/enabled only — labels and rule keys are fixed. */
export async function saveReminderRuleConfigs(input: unknown): Promise<void> {
  const session = await requireRole(["admin"]);
  const parsed = ruleConfigSchema.parse(input);

  await db.transaction().execute(async (trx) => {
    for (const rule of parsed.rules) {
      const result = await trx
        .updateTable("reminder_rules")
        .set({
          enabled: rule.enabled,
          delay_days: rule.delayDays,
          repeat_days: rule.repeatDays,
          updated_by: session.user.id,
        })
        .where("key", "=", rule.key)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows ?? 0) !== 1) {
        throw new Error("Unknown reminder rule");
      }
    }
  });

  revalidatePath("/admin/reminders");
  revalidatePath("/reminders");
}
