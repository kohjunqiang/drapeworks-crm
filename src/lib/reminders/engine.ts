import { deriveActionRequired } from "@/lib/leads/funnel-engine";
import type { FunnelStage, LeadOutcome } from "@/lib/leads/funnel-types";
import { addDays, diffSgDays, toSgDate, type SgDate } from "@/lib/leads/sg-date";
import type { FulfilmentStatus } from "@/lib/db/schema";
import {
  PRE_SALES_RULE_KEY,
  REMINDER_RULE_META,
  type ReminderFunction,
  type ReminderRuleKey,
} from "./rules";
import type { ReminderWorkReadModel } from "./work-types";

// Pure derivation for the reminders feature. Nothing here touches the
// database — the loader feeds rows in, tests feed fixtures in, and both get
// the same deterministic occurrences out.

export type ReminderRuleConfig = {
  key: ReminderRuleKey;
  label: string;
  enabled: boolean;
  delayDays: number;
  repeatDays: number | null;
};

export type ReminderGroup = "overdue" | "today" | "upcoming";

export type DerivedReminder = {
  /** Stable identity for the read receipt: rule|entity|anchor|occurrence. */
  key: string;
  ruleKey: ReminderRuleKey;
  ruleLabel: string;
  fn: ReminderFunction;
  entityKind: "lead" | "order";
  entityId: string;
  /** What the row tells the user to do. */
  action: string;
  customerName: string;
  reference: string;
  href: string;
  /** Lead: the next_action_date. Order: episode-start event id. */
  anchorKey: string;
  /** Singapore date of the anchor (episode start / next action date). */
  anchorDate: SgDate;
  /** First due date — anchor + delay. Always displayed, never hidden by repeats. */
  initialDue: SgDate;
  /** The current occurrence boundary; advances each repeat interval. */
  occurrenceDue: SgDate;
  isDue: boolean;
  group: ReminderGroup;
};

export type StatusEventRow = {
  id: string;
  status: FulfilmentStatus;
  created_at: Date | string;
};

/**
 * Identity of one derived reminder occurrence, matching the unique constraint
 * on reminder_read_receipts. Any input change that should reset read state
 * (rule, entity, anchor episode, occurrence boundary) changes the key, which
 * retires the old receipt without deleting it.
 */
export function reminderKeyOf(parts: {
  ruleKey: ReminderRuleKey;
  entityId: string;
  anchorKey: string;
  occurrenceDue: SgDate;
}): string {
  return [
    parts.ruleKey,
    parts.entityId,
    parts.anchorKey,
    parts.occurrenceDue,
  ].join("|");
}

/**
 * Start of the order's current-status episode: the first event in the
 * contiguous run of `status` at the END of the ordered stream. Same-status
 * notes extend the run without resetting the anchor; a revert/re-entry starts
 * a new run and therefore a new anchor. Returns null when the stream does not
 * end inside `status` — a missing anchor stays missing rather than invented.
 *
 * created_at defaults to transaction-stable now(), so one status call that
 * advances several stages writes a batch of DIFFERENT-status events with an
 * identical timestamp. Intra-batch ordering is unrecoverable — the id
 * tiebreak is arbitrary there, never chronological. The derivation therefore
 * reasons about timestamp groups:
 *
 * - If the LATEST timestamp group has no `status` event, the stream ends
 *   outside this stage → null (status ahead of events, or a revert).
 * - If it does, the order landed on `status` inside that batch — the episode
 *   anchor is the batch's first `status` event (id-sorted, deterministic).
 * - Walking back, a group of ONLY `status` events extends the episode
 *   (same-status notes don't reset); any group containing another status —
 *   or none of `status` — is the boundary where the episode began.
 *
 * Irreducible ambiguity: inside one tied batch, a `status` event could
 * technically belong to a sub-episode the same batch later left. Multi-status
 * batches are only ever emitted as forward advances, so the first `status`
 * event is the episode start; the choice affects only which event id becomes
 * the receipt anchorKey — the anchor date is identical either way.
 */
export function latestStatusEpisodeAnchor(
  events: StatusEventRow[],
  status: FulfilmentStatus,
): { eventId: string; at: Date } | null {
  const ordered = [...events].sort((a, b) => {
    const at = new Date(a.created_at).getTime();
    const bt = new Date(b.created_at).getTime();
    if (at !== bt) return at - bt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  if (ordered.length === 0) return null;

  const groups: StatusEventRow[][] = [];
  for (const e of ordered) {
    const t = new Date(e.created_at).getTime();
    const last = groups[groups.length - 1];
    if (last && new Date(last[0].created_at).getTime() === t) {
      last.push(e);
    } else {
      groups.push([e]);
    }
  }

  let anchorGroup = -1;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const g = groups[i];
    const matching = g.filter((e) => e.status === status);
    if (matching.length === 0) {
      if (i === groups.length - 1) return null;
      break;
    }
    anchorGroup = i;
    if (matching.length !== g.length) break;
  }
  if (anchorGroup < 0) return null;
  const anchor = groups[anchorGroup].find((e) => e.status === status);
  return anchor
    ? { eventId: anchor.id, at: new Date(anchor.created_at) }
    : null;
}

/**
 * Where this occurrence sits against today. The current occurrence is the
 * latest boundary at or before today — one boundary, never a backlog of
 * missed repeats. Grouping keys on the INITIAL due so a repeat firing today
 * cannot disguise an already-overdue task as "today".
 */
export function computeOccurrence(args: {
  initialDue: SgDate;
  repeatDays: number | null;
  today: SgDate;
}): { occurrenceDue: SgDate; isDue: boolean; group: ReminderGroup } {
  const elapsed = diffSgDays(args.initialDue, args.today);
  if (elapsed < 0) {
    return {
      occurrenceDue: args.initialDue,
      isDue: false,
      group: "upcoming",
    };
  }
  const steps =
    args.repeatDays && args.repeatDays > 0
      ? Math.floor(elapsed / args.repeatDays)
      : 0;
  return {
    occurrenceDue: addDays(args.initialDue, steps * (args.repeatDays ?? 0)),
    isDue: true,
    group: elapsed === 0 ? "today" : "overdue",
  };
}

export type LeadReminderInput = {
  id: string;
  name: string;
  lead_ref: string;
  funnel_stage: FunnelStage;
  last_outcome: LeadOutcome | null;
  next_action_date: SgDate | null;
};

/**
 * The single pre-sales rule: an active lead with a scheduled next action.
 * Archived leads, undated actions and the deposit handover are filtered by the
 * loader's query; the terminal outcomes (Won/Lost/Not Qualified via stage,
 * Customer Declined via outcome) fall out of deriveActionRequired here.
 */
export function leadReminder(
  lead: LeadReminderInput,
  config: ReminderRuleConfig,
  today: SgDate,
): DerivedReminder | null {
  if (config.key !== PRE_SALES_RULE_KEY || !config.enabled) return null;
  if (!lead.next_action_date) return null;
  const action = deriveActionRequired(
    {
      funnel_stage: lead.funnel_stage,
      last_outcome: lead.last_outcome,
      next_action_date: lead.next_action_date,
    },
    today,
  );
  if (action === "Closed" || action === "Won") return null;
  const initialDue = addDays(lead.next_action_date, config.delayDays);
  const occurrence = computeOccurrence({
    initialDue,
    repeatDays: config.repeatDays,
    today,
  });
  return {
    key: reminderKeyOf({
      ruleKey: config.key,
      entityId: lead.id,
      anchorKey: lead.next_action_date,
      occurrenceDue: occurrence.occurrenceDue,
    }),
    ruleKey: config.key,
    ruleLabel: config.label,
    fn: "presales",
    entityKind: "lead",
    entityId: lead.id,
    action,
    customerName: lead.name,
    reference: lead.lead_ref,
    href: `/leads/${lead.id}`,
    anchorKey: lead.next_action_date,
    anchorDate: lead.next_action_date,
    initialDue,
    occurrenceDue: occurrence.occurrenceDue,
    isDue: occurrence.isDue,
    group: occurrence.group,
  };
}

export type OrderReminderInput = {
  id: string;
  display_id: string;
  order_reference: string | null;
  customer_name: string;
  current_status: FulfilmentStatus;
};

/**
 * The stage rule matching the order's CURRENT status, if enabled and
 * anchored. Anchor = start of the latest current-status episode. The
 * delivered_checked rule is suppressed while an active fulfilment
 * arrangement exists.
 */
export function orderReminder(
  order: OrderReminderInput,
  orderedEvents: StatusEventRow[],
  config: ReminderRuleConfig,
  opts: { hasActiveFulfilment: boolean; reference: string },
  today: SgDate,
): DerivedReminder | null {
  const meta = REMINDER_RULE_META[config.key];
  if (!config.enabled || !meta.stage) return null;
  if (order.current_status !== meta.stage) return null;
  if (meta.stage === "delivered_checked" && opts.hasActiveFulfilment) {
    return null;
  }
  const anchor = latestStatusEpisodeAnchor(orderedEvents, order.current_status);
  if (!anchor) return null;
  const anchorDate = toSgDate(anchor.at);
  const initialDue = addDays(anchorDate, config.delayDays);
  const occurrence = computeOccurrence({
    initialDue,
    repeatDays: config.repeatDays,
    today,
  });
  return {
    key: reminderKeyOf({
      ruleKey: config.key,
      entityId: order.id,
      anchorKey: anchor.eventId,
      occurrenceDue: occurrence.occurrenceDue,
    }),
    ruleKey: config.key,
    ruleLabel: config.label,
    fn: "postsales",
    entityKind: "order",
    entityId: order.id,
    action: config.label,
    customerName: order.customer_name,
    reference: opts.reference,
    href: `/orders/${order.id}`,
    anchorKey: anchor.eventId,
    anchorDate,
    initialDue,
    occurrenceDue: occurrence.occurrenceDue,
    isDue: occurrence.isDue,
    group: occurrence.group,
  };
}

/** Rule config joined with the seeded label/description for display. */
export type ReminderRuleView = ReminderRuleConfig & {
  description: string;
  fn: ReminderFunction;
};

/** An occurrence joined with the session user's read receipt. */
export type LoadedReminder = DerivedReminder & {
  /** The signed-in user's receipt for the CURRENT occurrence, if marked. */
  read: boolean;
};

export type RemindersPayload = {
  today: SgDate;
  generatedAt: string;
  rules: ReminderRuleView[];
  occurrences: LoadedReminder[];
  /** Due legacy occurrences plus unique alerting replacement tasks. */
  unreadDueCount: number;
  /** Pre-sales rows are never loaded for ops: no identities, no counts. */
  canSeePreSales: boolean;
  /** Present only when the additive pilot is live (or an explicit admin preview). */
  work?: ReminderWorkReadModel;
};

const GROUP_RANK: Record<ReminderGroup, number> = {
  overdue: 0,
  today: 1,
  upcoming: 2,
};

/** Deterministic ordering: urgency, then initial due, then reference, then key. */
export function sortReminders<T extends DerivedReminder>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      GROUP_RANK[a.group] - GROUP_RANK[b.group] ||
      (a.initialDue < b.initialDue ? -1 : a.initialDue > b.initialDue ? 1 : 0) ||
      (a.occurrenceDue < b.occurrenceDue
        ? -1
        : a.occurrenceDue > b.occurrenceDue
          ? 1
          : 0) ||
      a.reference.localeCompare(b.reference) ||
      a.key.localeCompare(b.key),
  );
}
