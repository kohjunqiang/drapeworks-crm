import type { FulfilmentStatus } from "@/lib/db/schema";

// The six product rules. Labels and admin-facing descriptions live in the
// seeded reminder_rules rows; this module holds what the derivation needs —
// which function tab a rule belongs to and which order stage it watches.

export const PRE_SALES_RULE_KEY = "lead_next_action";

export const ORDER_STAGE_RULE_KEYS = [
  "po_ready",
  "sent_to_vendor",
  "sent_logistic",
  "shipping_sg",
  "delivered_checked",
] as const;

export type OrderStageReminderRuleKey = (typeof ORDER_STAGE_RULE_KEYS)[number];
export type ReminderRuleKey =
  | typeof PRE_SALES_RULE_KEY
  | OrderStageReminderRuleKey;

export const REMINDER_RULE_KEYS: readonly ReminderRuleKey[] = [
  PRE_SALES_RULE_KEY,
  ...ORDER_STAGE_RULE_KEYS,
];

export type ReminderFunction = "presales" | "postsales";

export const REMINDER_FUNCTIONS: readonly ReminderFunction[] = [
  "presales",
  "postsales",
];

export type ReminderRuleMeta = {
  key: ReminderRuleKey;
  fn: ReminderFunction;
  /** The current_status an order must be at for this rule; null for leads. */
  stage: FulfilmentStatus | null;
};

export const REMINDER_RULE_META: Record<ReminderRuleKey, ReminderRuleMeta> = {
  lead_next_action: { key: "lead_next_action", fn: "presales", stage: null },
  po_ready: { key: "po_ready", fn: "postsales", stage: "po_ready" },
  sent_to_vendor: {
    key: "sent_to_vendor",
    fn: "postsales",
    stage: "sent_to_vendor",
  },
  sent_logistic: {
    key: "sent_logistic",
    fn: "postsales",
    stage: "sent_logistic",
  },
  shipping_sg: { key: "shipping_sg", fn: "postsales", stage: "shipping_sg" },
  delivered_checked: {
    key: "delivered_checked",
    fn: "postsales",
    stage: "delivered_checked",
  },
};

/** Which stage rule (if any) watches this order status. */
export function ruleKeyForOrderStatus(
  status: FulfilmentStatus,
): OrderStageReminderRuleKey | null {
  return (ORDER_STAGE_RULE_KEYS as readonly string[]).includes(status)
    ? (status as OrderStageReminderRuleKey)
    : null;
}

/**
 * Window event name dispatched by any client component after a reminder write
 * (read/unread toggle, admin rule save) succeeds. The bell listens for it and
 * refetches immediately instead of waiting for the next poll tick.
 */
export const REMINDERS_CHANGED_EVENT = "reminders:changed";
