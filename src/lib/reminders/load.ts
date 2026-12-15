import "server-only";

import { sql } from "kysely";

import type { Role } from "@/lib/auth/get-session";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { primaryOrderIdentifier } from "@/lib/orders/reference";

import {
  leadReminder,
  orderReminder,
  reminderKeyOf,
  sortReminders,
  type DerivedReminder,
  type LeadReminderInput,
  type LoadedReminder,
  type OrderReminderInput,
  type RemindersPayload,
  type ReminderRuleView,
  type StatusEventRow,
} from "./engine";
import {
  ORDER_STAGE_RULE_KEYS,
  PRE_SALES_RULE_KEY,
  ruleKeyForOrderStatus,
  type ReminderRuleKey,
} from "./rules";
import { loadReminderWorkReadModel } from "./work-load";
import {
  HANDOVER_STATUSES,
  type ReminderWorkExecutor,
  type ReminderWorkSession,
} from "./work-source";

export type { LoadedReminder, RemindersPayload, ReminderRuleView };
export type LoadedReminderRule = ReminderRuleView;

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
 * Derives every reminder occurrence the session role may see and joins the
 * user's receipts. Ops never queries lead rows — there is nothing for a
 * forged or stale lead key to match on the write path either. Accepting the
 * executor lets subsequent actions re-derive inside their own transaction.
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
  const userId = args.session.user.id;
  const role = args.session.profile.role;
  const canSeePreSales = role === "consultant" || role === "admin";

  const ruleRows = await executor
    .selectFrom("reminder_rules")
    .select([
      "key",
      "label",
      "description",
      "enabled",
      "delay_days",
      "repeat_days",
    ])
    .orderBy("position", "asc")
    .execute();

  const rules = new Map<ReminderRuleKey, LoadedReminderRule>();
  for (const row of ruleRows) {
    rules.set(row.key, {
      key: row.key,
      label: row.label,
      description: row.description,
      fn: row.key === PRE_SALES_RULE_KEY ? "presales" : "postsales",
      enabled: row.enabled,
      delayDays: row.delay_days,
      repeatDays: row.repeat_days,
    });
  }

  const occurrences: DerivedReminder[] = [];

  if (canSeePreSales) {
    const leadConfig = rules.get(PRE_SALES_RULE_KEY);
    const leadRows = await executor
      .selectFrom("leads")
      // Phase 18D: the customer is the lead's identity.
      .innerJoin("customers", "customers.id", "leads.customer_id")
      .select([
        "leads.id",
        "customers.name as name",
        "leads.lead_ref",
        "leads.funnel_stage",
        "leads.last_outcome",
        sql<string | null>`leads.next_action_date::text`.as(
          "next_action_date",
        ),
      ])
      .where(liveLeadSql())
      .where("leads.next_action_date", "is not", null)
      .where(
        sql<boolean>`not exists (
          select 1 from public.orders o
          where o.lead_id = leads.id
            and o.is_draft = false
            and o.current_status in (${sql.join(
              HANDOVER_STATUSES.map((s) => sql`${s}`),
            )})
        )`,
      )
      .execute();
    if (leadConfig) {
      for (const row of leadRows) {
        const input: LeadReminderInput = {
          id: row.id,
          name: row.name,
          lead_ref: row.lead_ref,
          funnel_stage: row.funnel_stage,
          last_outcome: row.last_outcome,
          next_action_date: row.next_action_date,
        };
        const derived = leadReminder(input, leadConfig, today);
        if (derived) occurrences.push(derived);
      }
    }
  }

  const orderRows = await executor
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.id",
      "orders.display_id",
      "orders.order_reference",
      "orders.current_status",
      "customers.name as customer_name",
    ])
    // Phase 18: reminders follow Orders only — never a quote or declined job
    // (every rule status is order-stage today; the filter keeps it so).
    .where("orders.is_draft", "=", false)
    .where("orders.stage", "=", "order")
    .where("orders.current_status", "in", [...ORDER_STAGE_RULE_KEYS])
    .execute();

  if (orderRows.length > 0) {
    const orderIds = orderRows.map((row) => row.id);
    const [eventRows, fulfilmentRows] = await Promise.all([
      executor
        .selectFrom("order_status_events")
        .select(["order_id", "id", "status", "created_at"])
        .where("order_id", "in", orderIds)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute(),
      executor
        .selectFrom("fulfilment_arrangements")
        .select("order_id")
        .where("order_id", "in", orderIds)
        .where("cancelled_at", "is", null)
        .execute(),
    ]);

    const eventsByOrder = new Map<string, StatusEventRow[]>();
    for (const row of eventRows) {
      const list = eventsByOrder.get(row.order_id) ?? [];
      list.push({ id: row.id, status: row.status, created_at: row.created_at });
      eventsByOrder.set(row.order_id, list);
    }
    const activeFulfilment = new Set(fulfilmentRows.map((row) => row.order_id));

    for (const row of orderRows) {
      const ruleKey = ruleKeyForOrderStatus(row.current_status);
      const config = ruleKey ? rules.get(ruleKey) : undefined;
      if (!config) continue;
      const input: OrderReminderInput = {
        id: row.id,
        display_id: row.display_id,
        order_reference: row.order_reference,
        customer_name: row.customer_name,
        current_status: row.current_status,
      };
      const derived = orderReminder(
        input,
        eventsByOrder.get(row.id) ?? [],
        config,
        {
          hasActiveFulfilment: activeFulfilment.has(row.id),
          reference: primaryOrderIdentifier(
            row.order_reference,
            row.display_id,
          ),
        },
        today,
      );
      if (derived) occurrences.push(derived);
    }
  }

  // Receipts for this user over just the derived entities — an obsolete key
  // (old anchor, old occurrence boundary) simply never matches.
  const entityIds = occurrences.map((o) => o.entityId);
  const receiptRows = entityIds.length
    ? await executor
        .selectFrom("reminder_read_receipts")
        .select([
          "rule_key",
          "entity_id",
          "anchor_key",
          sql<string>`occurrence_due::text`.as("occurrence_due"),
          "is_read",
        ])
        .where("user_id", "=", userId)
        .where("entity_id", "in", entityIds)
        .execute()
    : [];
  const readKeys = new Set(
    receiptRows
      .filter((row) => row.is_read)
      .map((row) =>
        reminderKeyOf({
          ruleKey: row.rule_key,
          entityId: row.entity_id,
          anchorKey: row.anchor_key,
          occurrenceDue: row.occurrence_due,
        }),
      ),
  );

  const withRead: LoadedReminder[] = sortReminders(occurrences).map((o) => ({
    ...o,
    read: readKeys.has(o.key),
  }));

  const workResult = await loadReminderWorkReadModel(executor, {
    session: args.session,
    today,
    preview: args.previewWork,
    includeCompleted: args.includeCompletedWork,
  });
  const liveWork = workResult?.work.pilotEnabled === true;
  const replacementKeys = new Set(
    liveWork
      ? workResult.legacyReplacements.map(
          (replacement) =>
            `${replacement.ruleKey}|${replacement.entityKind}|${replacement.entityId}`,
        )
      : [],
  );
  const visibleLegacy = liveWork
    ? withRead.filter(
        (occurrence) =>
          !replacementKeys.has(
            `${occurrence.ruleKey}|${occurrence.entityKind}|${occurrence.entityId}`,
          ),
      )
    : withRead;
  const unreadDueCount =
    visibleLegacy.filter((occurrence) => occurrence.isDue && !occurrence.read)
      .length + (liveWork && workResult ? workResult.work.unreadDueCount : 0);

  return {
    today,
    generatedAt: new Date().toISOString(),
    rules: [...rules.values()],
    occurrences: visibleLegacy,
    unreadDueCount,
    canSeePreSales,
    ...(workResult ? { work: workResult.work } : {}),
  };
}

/** Session scoping used by admin settings: all six rules, no occurrence math. */
export async function loadReminderRuleConfigs(): Promise<
  LoadedReminderRule[]
> {
  const rows = await db
    .selectFrom("reminder_rules")
    .select([
      "key",
      "label",
      "description",
      "enabled",
      "delay_days",
      "repeat_days",
    ])
    .orderBy("position", "asc")
    .execute();
  return rows.map((row) => ({
    key: row.key,
    label: row.label,
    description: row.description,
    fn: row.key === PRE_SALES_RULE_KEY ? "presales" : "postsales",
    enabled: row.enabled,
    delayDays: row.delay_days,
    repeatDays: row.repeat_days,
  }));
}
