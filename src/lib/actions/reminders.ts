"use server";

import "server-only";

import { z } from "zod";

import { requireRole, requireSession } from "@/lib/auth/require-role";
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
 * Retired legacy read receipt endpoint. It remains exported only so stale
 * clients fail after authentication rather than finding a writable legacy path.
 */
export async function setReminderRead(input: unknown): Promise<void> {
  await requireSession();
  setReadSchema.parse(input);
  throw new Error(
    "The previous reminder list has been retired. Refresh and use the reminder work queue.",
  );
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

/**
 * Retired legacy settings endpoint. Admin authentication and input validation
 * still run first, but the action never writes retired reminder rules.
 */
export async function saveReminderRuleConfigs(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  ruleConfigSchema.parse(input);
  throw new Error(
    "The previous reminder settings have been retired. Use reminder work queue settings instead.",
  );
}
