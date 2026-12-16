import "server-only";

import { sql, type Kysely, type Transaction } from "kysely";

import type {
  DB,
  FulfilmentStatus,
  InteractionType,
  LeadDirection,
  ProductLine,
  UserRole,
} from "@/lib/db/schema";
import { deriveActionRequired } from "@/lib/leads/funnel-engine";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { addDays, toSgDate, todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { usableFreightNumber } from "@/lib/logistics/freight";
import {
  requiresLocalDelivery,
  type ShipmentCategory,
} from "@/lib/logistics/shipments";
import { primaryOrderIdentifier } from "@/lib/orders/reference";
import {
  liveDepositRow,
  loadOrderMoneyMany,
} from "@/lib/payments/money";
import { STATUS_FLOW, statusIndex } from "@/lib/status-flow";

import type { StatusEventRow } from "./engine";
import type { ReminderRuleKey } from "./rules";
import { reminderWorkStateKeyOf } from "./work-engine";
import {
  hypotheticalActivationInstant,
  reminderWorkActivationAnchor,
} from "./work-launch";
import {
  REMINDER_WORK_RESPONSIBILITIES,
  type ReminderWorkActivationAnchor,
  type ReminderWorkAppointmentInput,
  type ReminderWorkCoverageInput,
  type ReminderWorkDateTarget,
  type ReminderWorkDirectoryEntry,
  type ReminderWorkFollowupCompletionInput,
  type ReminderWorkLeadInput,
  type ReminderWorkMilestone,
  type ReminderWorkMilestoneDefinition,
  type ReminderWorkOrderInput,
  type ReminderWorkReadInput,
  type ReminderWorkResponsibility,
  type ReminderWorkSettingsView,
  type ReminderWorkShipmentInput,
  type ReminderWorkStreamStateInput,
  type ReminderWorkTask,
  type ReminderWorkTaskStateInput,
} from "./work-types";

export type ReminderWorkExecutor = Kysely<DB> | Transaction<DB>;

/** Minimal session shape; a full SessionData is structurally accepted. */
export type ReminderWorkSession = {
  user: { id: string };
  profile: { id: string; role: UserRole };
};

// Statuses at or past the deposit handover — exactly the legacy loader's
// boundary between a sales lead and post-sales order work.
export const HANDOVER_STATUSES: readonly FulfilmentStatus[] = [
  "deposit_received",
  "po_ready",
  "sent_to_vendor",
  "sent_logistic",
  "shipping_sg",
  "delivered_checked",
  "fulfilment",
  "installation_completed",
  "completed",
];

const POST_DEPOSIT_STATUSES = STATUS_FLOW.slice(
  statusIndex("deposit_received"),
);

const PRE_SALES_WORK_MILESTONES: readonly ReminderWorkMilestone[] = [
  "lead_scheduled_action",
  "appointment_prepare",
  "appointment_followup",
];

const POST_SALES_WORK_MILESTONES: readonly ReminderWorkMilestone[] = [
  "deposit_po_handover",
  "vendor_send",
  "vendor_check",
  "shipping_arrangement",
  "shipping_handover",
  "arrival_inspection",
  "installation_booking",
  "final_collection",
];

const MANUAL_VENDOR_SEND_NOTE = "Purchase orders manually sent to vendor";

export type ReminderWorkSourceData = {
  /** False when the pilot is off and this is not an authorised admin preview. */
  active: boolean;
  previewing: boolean;
  launch?: ReminderWorkActivationAnchor;
  settings: ReminderWorkSettingsView;
  milestones: ReminderWorkMilestoneDefinition[];
  directory: ReminderWorkDirectoryEntry[];
  coverage: ReminderWorkCoverageInput[];
  streamStates: ReminderWorkStreamStateInput[];
  taskStates: ReminderWorkTaskStateInput[];
  reads: ReminderWorkReadInput[];
  leads: ReminderWorkLeadInput[];
  orders: ReminderWorkOrderInput[];
  dateTargets: ReminderWorkDateTarget[];
};

export type ReminderWorkLegacyReplacement = {
  ruleKey: ReminderRuleKey;
  entityKind: "lead" | "order";
  entityId: string;
  milestone: ReminderWorkMilestone;
};

function timeOf(value: Date | string): number {
  return (value instanceof Date ? value : new Date(value)).getTime();
}

function latestMoment(values: readonly (Date | string)[]): Date | string | null {
  if (values.length === 0) return null;
  return values.reduce((latest, value) =>
    timeOf(value) > timeOf(latest) ? value : latest,
  );
}

function sgDateString(value: Date | string): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return toSgDate(value instanceof Date ? value : new Date(value));
}

export type ReminderWorkLeadInteractionInput = {
  lead_id: string;
  cycle: number | null;
  direction: LeadDirection | null;
  interaction_type: InteractionType;
  occurred_at: Date | string;
  created_by: string | null;
};

function appointmentCompletionMoment(
  appointment: ReminderWorkAppointmentInput,
): Date | string {
  return appointment.completedAt ?? appointment.scheduledAt;
}

export function latestCompletedCurrentCycleAppointment(
  lead: Pick<ReminderWorkLeadInput, "appointments" | "cycle">,
): ReminderWorkAppointmentInput | null {
  const completed = lead.appointments.filter(
    (appointment) =>
      appointment.cycle === lead.cycle && appointment.status === "completed",
  );
  if (completed.length === 0) return null;
  return completed.sort((a, b) => {
    const timeDiff =
      timeOf(appointmentCompletionMoment(a)) -
      timeOf(appointmentCompletionMoment(b));
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  })[completed.length - 1];
}

export function explicitFollowupCompletionsForLatestVisit(args: {
  lead: Pick<ReminderWorkLeadInput, "id" | "cycle">;
  appointment: ReminderWorkAppointmentInput | null;
  interactions: readonly ReminderWorkLeadInteractionInput[];
}): ReminderWorkFollowupCompletionInput[] {
  if (!args.appointment) return [];
  const visitTime = timeOf(appointmentCompletionMoment(args.appointment));
  return args.interactions
    .filter(
      (interaction) =>
        interaction.lead_id === args.lead.id &&
        interaction.direction === "Outbound" &&
        interaction.interaction_type === "Follow-Up" &&
        (interaction.cycle === null || interaction.cycle === args.lead.cycle) &&
        timeOf(interaction.occurred_at) >= visitTime,
    )
    .map((interaction) => ({
      at: interaction.occurred_at,
      actorProfileId: interaction.created_by,
    }));
}

/** Canonical replay order for the event-sourced status log. */
function orderedStatusEvents(
  events: readonly StatusEventRow[],
): StatusEventRow[] {
  return [...events].sort((a, b) => {
    const timeDiff = timeOf(a.created_at) - timeOf(b.created_at);
    if (timeDiff !== 0) return timeDiff;
    const statusDiff = statusIndex(a.status) - statusIndex(b.status);
    if (statusDiff !== 0) return statusDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * First deposit event of the active post-deposit episode. Same-status notes
 * and a PO-ready → deposit-received revert do not start a new episode; only
 * dropping below Deposit Received and recording deposit again does. Tied
 * forward-advance batches are ordered by the canonical status flow because
 * their transaction timestamps are indistinguishable.
 */
export function activeDepositEpisodeAnchor(
  events: readonly StatusEventRow[],
): { eventId: string; at: Date } | null {
  const ordered = orderedStatusEvents(events);

  let active: { eventId: string; at: Date } | null = null;
  let broken = false;
  for (const event of ordered) {
    if (statusIndex(event.status) < statusIndex("deposit_received")) {
      if (active) broken = true;
      continue;
    }
    if (event.status !== "deposit_received") continue;
    if (!active || broken) {
      active = { eventId: event.id, at: new Date(event.created_at) };
      broken = false;
    }
  }
  return active && !broken ? active : null;
}

export function latestGenuineStatusEntryAt(
  events: readonly StatusEventRow[],
  currentStatus: FulfilmentStatus,
  since?: Date | null,
): Date | null {
  const sinceTime = since ? timeOf(since) : null;
  let previousStatus: StatusEventRow["status"] | null = null;
  let latest: Date | null = null;
  for (const event of orderedStatusEvents(events)) {
    if (
      event.status !== previousStatus &&
      event.status === currentStatus &&
      (sinceTime === null || timeOf(event.created_at) >= sinceTime)
    ) {
      latest = new Date(event.created_at);
    }
    previousStatus = event.status;
  }
  return latest;
}

/**
 * Latest entry into PO Ready in the active deposit episode. Both the first
 * forward entry and a revert back into PO Ready count; a same-status note does
 * not, because replaying the previous event shows the order never left.
 */
export function latestPoReadyTransitionAt(
  events: readonly StatusEventRow[],
  since?: Date | null,
): Date | null {
  const sinceTime = since ? timeOf(since) : null;
  let previousStatus: StatusEventRow["status"] | null = null;
  let latest: Date | null = null;
  for (const event of orderedStatusEvents(events)) {
    if (
      event.status === "po_ready" &&
      previousStatus !== "po_ready" &&
      (sinceTime === null || timeOf(event.created_at) >= sinceTime)
    ) {
      latest = new Date(event.created_at);
    }
    previousStatus = event.status;
  }
  return latest;
}

/**
 * Earliest moment from which vendor handoff evidence can describe the current
 * PO pack. Evidence before a PO-ready re-entry or before the current generated
 * files is stale; when neither exists (notably manual mesh procurement), the
 * unchanged deposit episode anchor remains the boundary so deposit deadlines
 * and legacy current episodes keep their original meaning.
 */
export function poHandoverEvidenceBoundary(args: {
  events: readonly StatusEventRow[];
  currentPos: readonly { generated_at?: Date | string | null }[];
}): Date | string | null {
  const depositAnchor = activeDepositEpisodeAnchor(args.events);
  const poReadyAt = latestPoReadyTransitionAt(args.events, depositAnchor?.at ?? null);
  const anchorTime = depositAnchor ? timeOf(depositAnchor.at) : null;
  const generatedTimes = args.currentPos
    .map((po) => po.generated_at)
    .filter((at): at is Date | string => at !== null && at !== undefined)
    .filter((at) => anchorTime === null || timeOf(at) >= anchorTime);
  const generatedAt = latestMoment(generatedTimes);
  const candidates = [poReadyAt, generatedAt].filter(
    (at): at is Date | string => at !== null,
  );
  return candidates.length > 0 ? latestMoment(candidates) : depositAnchor?.at ?? null;
}

export function shippingHandoverEvidenceBoundary(args: {
  handoverBoundary: Date | string | null;
  shipments: readonly {
    not_needed: boolean;
    created_at: Date | string;
  }[];
}): Date | string | null {
  const manifestCreatedAt = latestMoment(
    args.shipments
      .filter((shipment) => !shipment.not_needed)
      .map((shipment) => shipment.created_at),
  );
  const candidates = [args.handoverBoundary, manifestCreatedAt].filter(
    (at): at is Date | string => at !== null,
  );
  return candidates.length > 0 ? latestMoment(candidates) : null;
}

/** Current-file rule shared by the manufacturing handoff, including mesh. */
export function currentPoFilesComplete(args: {
  productLine: ProductLine;
  meshPoEnabled: boolean;
  currentPos: readonly { category: string | null }[];
}): boolean {
  if (args.productLine === "mesh") {
    if (!args.meshPoEnabled) return true;
    return args.currentPos.some((po) => po.category === "mesh");
  }
  return (
    args.currentPos.length > 0 &&
    args.currentPos.every((po) => po.category !== null)
  );
}

/** Per-shipment interpretation of the existing exact tracking requirements. */
export function shipmentHasRequiredDetails(args: {
  category: ShipmentCategory;
  notNeeded: boolean;
  localDeliveryNumber: string | null;
  overseasFreightNumber: string | null;
  source: "derived" | "legacy_imported" | "legacy_combined";
}): boolean {
  if (args.notNeeded) return true;
  if (args.source === "legacy_combined") return false;
  if (
    requiresLocalDelivery(args.category) &&
    !args.localDeliveryNumber?.trim()
  ) {
    return false;
  }
  return usableFreightNumber(args.overseasFreightNumber) !== null;
}

/** Runtime migration probe; generated types must never imply the table exists. */
export async function reminderWorkSchemaPresent(
  executor: ReminderWorkExecutor,
): Promise<boolean> {
  const result = await sql<{ present: boolean }>`
    select (
      to_regclass('public.reminder_work_settings') is not null
      and to_regclass('public.reminder_work_milestone_defs') is not null
      and to_regclass('public.reminder_work_profile_responsibilities') is not null
      and to_regclass('public.reminder_work_streams') is not null
      and to_regclass('public.reminder_work_task_states') is not null
      and to_regclass('public.reminder_work_task_reads') is not null
      and to_regclass('public.reminder_work_evidence') is not null
      and to_regclass('public.reminder_work_order_deposit_dates') is not null
      and to_regclass('public.reminder_work_shipment_departures') is not null
      and to_regclass('public.reminder_work_audit_events') is not null
    ) as present
  `.execute(executor);
  return result.rows[0]?.present === true;
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  return grouped;
}

function responsibilitySort(
  rows: readonly ReminderWorkResponsibility[],
): ReminderWorkResponsibility[] {
  return [...rows].sort(
    (a, b) =>
      REMINDER_WORK_RESPONSIBILITIES.indexOf(a) -
      REMINDER_WORK_RESPONSIBILITIES.indexOf(b),
  );
}

/**
 * Batched source adapter for the pure work engine. It reads only rows needed
 * for derivation and correction targeting; in particular it never returns
 * payment ledger rows, lead interaction notes, contact details or audit
 * payloads. Explicit follow-up rows are reduced to completion timestamps only.
 * Ops callers do not issue the lead/appointment source query at all.
 */
export async function loadReminderWorkSource(
  executor: ReminderWorkExecutor,
  args: {
    session: ReminderWorkSession;
    preview?: boolean;
    today?: SgDate;
    now?: Date;
  },
): Promise<ReminderWorkSourceData | null> {
  if (!(await reminderWorkSchemaPresent(executor))) return null;

  const [settingsRow, milestoneRows, firstActivationResult] = await Promise.all([
    executor
      .selectFrom("reminder_work_settings")
      .select([
        "pilot_enabled",
        "escalation_recipient_profile_id",
        "version",
      ])
      .where("singleton", "=", true)
      .executeTakeFirst(),
    executor
      .selectFrom("reminder_work_milestone_defs")
      .select([
        "milestone",
        "stage",
        "responsibility",
        "label",
        "description",
        "offset_days",
        "replacement_enabled",
        "legacy_rule_key",
        "sort_position",
      ])
      .orderBy("sort_position", "asc")
      .execute(),
    sql<{ occurred_at: Date }>`
      select occurred_at
        from public.reminder_work_audit_events
       where event_kind = 'settings_changed'::public.reminder_work_audit_event_kind
         and subject_key = 'reminder_work_settings'
         and "after" ->> 'pilotEnabled' = 'true'
       order by occurred_at asc, id asc
       limit 1
    `.execute(executor),
  ]);

  if (!settingsRow) return null;

  const settings: ReminderWorkSettingsView = {
    pilotEnabled: settingsRow.pilot_enabled,
    escalationRecipientProfileId: settingsRow.escalation_recipient_profile_id,
    version: settingsRow.version,
  };
  const milestones: ReminderWorkMilestoneDefinition[] = milestoneRows.map((row) => ({
    milestone: row.milestone,
    stage: row.stage,
    responsibility: row.responsibility,
    label: row.label,
    description: row.description,
    offsetDays: row.offset_days,
    replacementEnabled: row.replacement_enabled,
    legacyRuleKey: row.legacy_rule_key,
    sortPosition: row.sort_position,
  }));
  const previewing =
    args.preview === true &&
    args.session.profile.role === "admin" &&
    !settings.pilotEnabled;
  const active = settings.pilotEnabled || previewing;
  if (!active) {
    return {
      active: false,
      previewing: false,
      settings,
      milestones,
      directory: [],
      coverage: [],
      streamStates: [],
      taskStates: [],
      reads: [],
      leads: [],
      orders: [],
      dateTargets: [],
    };
  }

  const firstAuditActivationAt = firstActivationResult.rows[0]?.occurred_at ?? null;
  const logicalToday = args.today ?? todayInSingapore();
  const launch = reminderWorkActivationAnchor({
    firstActivationAt:
      firstAuditActivationAt ??
      hypotheticalActivationInstant({ today: logicalToday, now: args.now }),
    basis: firstAuditActivationAt
      ? "recorded_activation"
      : previewing
        ? "preview_hypothetical"
        : "unaudited_enabled_fallback",
  });
  const firstActivationTime = timeOf(launch.firstActivationAt);

  const [profileRows, responsibilityRows] = await Promise.all([
    executor
      .selectFrom("profiles")
      .select(["id", "full_name", "role"])
      .where("is_active", "=", true)
      .execute(),
    executor
      .selectFrom("reminder_work_profile_responsibilities")
      .innerJoin(
        "profiles",
        "profiles.id",
        "reminder_work_profile_responsibilities.profile_id",
      )
      .select([
        "reminder_work_profile_responsibilities.profile_id",
        "reminder_work_profile_responsibilities.responsibility",
        "reminder_work_profile_responsibilities.is_active",
      ])
      .where("profiles.is_active", "=", true)
      .where(
        "reminder_work_profile_responsibilities.is_active",
        "=",
        true,
      )
      .execute(),
  ]);
  const directory: ReminderWorkDirectoryEntry[] = profileRows
    .map((profile) => ({
      profileId: profile.id,
      fullName: profile.full_name,
      role: profile.role,
      responsibilities: responsibilitySort(
        responsibilityRows
          .filter(
            (row) => row.profile_id === profile.id && row.is_active,
          )
          .map((row) => row.responsibility),
      ),
    }))
    .sort(
      (a, b) =>
        (a.fullName ?? "").localeCompare(b.fullName ?? "") ||
        a.profileId.localeCompare(b.profileId),
    );
  const coverage: ReminderWorkCoverageInput[] = responsibilityRows
    .filter((row) => row.is_active)
    .map((row) => ({
      profileId: row.profile_id,
      responsibility: row.responsibility,
      active: true,
    }));

  const enabledMilestones = milestones
    .filter((milestone) => milestone.replacementEnabled)
    .map((milestone) => milestone.milestone);
  const canSeePreSales = args.session.profile.role !== "ops";
  const needsLeads =
    canSeePreSales &&
    enabledMilestones.some((milestone) =>
      PRE_SALES_WORK_MILESTONES.includes(milestone),
    );
  const needsOrders = enabledMilestones.some((milestone) =>
    POST_SALES_WORK_MILESTONES.includes(milestone),
  );
  const needsFollowupCompletions = enabledMilestones.includes("appointment_followup");

  const [leadRows, orderRows] = await Promise.all([
    needsLeads
      ? executor
          .selectFrom("leads")
          .innerJoin("customers", "customers.id", "leads.customer_id")
          .select([
            "leads.id",
            "leads.cycle",
            "customers.name as customer_name",
            "leads.lead_ref",
            "leads.funnel_stage",
            "leads.last_outcome",
            sql<string | null>`leads.next_action_date::text`.as("next_action_date"),
          ])
          .where(liveLeadSql())
          .where(
            sql<boolean>`(
              leads.next_action_date is not null
              or exists (
                select 1 from public.appointments a
                where a.lead_id = leads.id
                  and a.cycle = leads.cycle
                  and a.status in ('scheduled', 'completed')
              )
            )`,
          )
          .where(
            sql<boolean>`not exists (
              select 1 from public.orders o
              where o.lead_id = leads.id
                and o.is_draft = false
                and (o.lead_cycle = leads.cycle or o.lead_cycle is null)
                and o.current_status in (${sql.join(
                  HANDOVER_STATUSES.map((status) => sql`${status}`),
                )})
            )`,
          )
          .execute()
      : Promise.resolve([]),
    needsOrders
      ? executor
          .selectFrom("orders")
          .innerJoin("customers", "customers.id", "orders.customer_id")
          .select([
            "orders.id",
            "orders.display_id",
            "orders.order_reference",
            "orders.current_status",
            "orders.stage",
            "orders.is_draft",
            "orders.product_line",
            "orders.mesh_po_enabled",
            "customers.name as customer_name",
          ])
          .where("orders.is_draft", "=", false)
          .where("orders.stage", "=", "order")
          .where("orders.current_status", "in", POST_DEPOSIT_STATUSES)
          .where("orders.current_status", "!=", "completed")
          .execute()
      : Promise.resolve([]),
  ]);

  const leadIds = leadRows.map((row) => row.id);
  const orderIds = orderRows.map((row) => row.id);

  const [
    appointmentRows,
    followupInteractionRows,
    statusEventRows,
    vendorSendRows,
    poRows,
    shipmentRows,
    departureRows,
    depositDateRows,
    bookingRows,
    moneyByOrder,
  ] = await Promise.all([
    leadIds.length
      ? executor
          .selectFrom("appointments")
          .innerJoin("leads", "leads.id", "appointments.lead_id")
          .select([
            "appointments.id",
            "appointments.lead_id",
            "appointments.cycle",
            "appointments.status",
            "appointments.scheduled_at",
          ])
          .where("appointments.lead_id", "in", leadIds)
          .where("appointments.status", "in", ["scheduled", "completed"])
          .whereRef("appointments.cycle", "=", "leads.cycle")
          .execute()
      : Promise.resolve([]),
    leadIds.length && needsFollowupCompletions
      ? executor
          .selectFrom("lead_interactions")
          .select([
            "lead_id",
            "cycle",
            "direction",
            "interaction_type",
            "occurred_at",
            "created_by",
          ])
          .where("lead_id", "in", leadIds)
          .where("direction", "=", "Outbound")
          .where("interaction_type", "=", "Follow-Up")
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("order_status_events")
          .select(["order_id", "id", "status", "created_at"])
          .where("order_id", "in", orderIds)
          .orderBy("created_at", "asc")
          .orderBy("id", "asc")
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("order_status_events")
          .select(["order_id", "created_at"])
          .where("order_id", "in", orderIds)
          .where("status", "=", "sent_to_vendor")
          .where("note", "=", MANUAL_VENDOR_SEND_NOTE)
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("manufacture_pos")
          .select(["order_id", "category", "generated_at"])
          .where("order_id", "in", orderIds)
          .where("superseded_at", "is", null)
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("order_shipments")
          .select([
            "order_id",
            "category",
            "not_needed",
            "created_at",
            "local_delivery_number",
            "overseas_freight_number",
            "arrived_checked_at",
            "source",
          ])
          .where("order_id", "in", orderIds)
          .orderBy("category", "asc")
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("reminder_work_shipment_departures")
          .select([
            "id",
            "order_id",
            "category",
            sql<string>`actual_departed_on::text`.as("actual_departed_on"),
            "updated_at",
          ])
          .where("order_id", "in", orderIds)
          .where("superseded_at", "is", null)
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("reminder_work_order_deposit_dates")
          .select([
            "id",
            "order_id",
            "order_payment_id",
            "episode_key",
            sql<string>`actual_received_on::text`.as("actual_received_on"),
            "updated_at",
          ])
          .where("order_id", "in", orderIds)
          .where("superseded_at", "is", null)
          .execute()
      : Promise.resolve([]),
    orderIds.length
      ? executor
          .selectFrom("fulfilment_arrangements")
          .select(["order_id", "created_at"])
          .where("order_id", "in", orderIds)
          .where("cancelled_at", "is", null)
          .execute()
      : Promise.resolve([]),
    loadOrderMoneyMany(executor, orderIds),
  ]);

  const appointmentsByLead = groupBy(appointmentRows, (row) => row.lead_id);
  const followupInteractionsByLead = groupBy(
    followupInteractionRows,
    (row) => row.lead_id,
  );
  const entityIds = [
    ...new Set([
      ...leadIds,
      ...appointmentRows.map((row) => row.id),
      ...orderIds,
    ]),
  ];

  const [evidenceRows, streamRows, taskStateRows] = await Promise.all([
    entityIds.length
      ? executor
          .selectFrom("reminder_work_evidence")
          .select([
            "entity_kind",
            "entity_id",
            "episode_key",
            "milestone",
            "evidence_kind",
            "actor_id",
            "occurred_at",
          ])
          .where("entity_id", "in", entityIds)
          .where("voided_at", "is", null)
          .execute()
      : Promise.resolve([]),
    entityIds.length
      ? executor
          .selectFrom("reminder_work_streams")
          .select([
            "entity_kind",
            "entity_id",
            "episode_key",
            "responsibility",
            "assignment_mode",
            "assignee_profile_id",
            "ownership_version",
          ])
          .where("entity_id", "in", entityIds)
          .execute()
      : Promise.resolve([]),
    entityIds.length
      ? executor
          .selectFrom("reminder_work_task_states")
          .select([
            "id",
            "entity_kind",
            "entity_id",
            "episode_key",
            "milestone",
            "responsibility",
            "assignment_mode",
            "assignee_profile_id",
            "ownership_version",
            "manual_completed_at",
            "manual_completed_by",
            "manual_completion_note",
          ])
          .where("entity_id", "in", entityIds)
          .execute()
      : Promise.resolve([]),
  ]);

  const taskStateIds = taskStateRows.map((row) => row.id);
  const readUserIds = [
    ...new Set(
      [args.session.profile.id, settings.escalationRecipientProfileId].filter(
        (id): id is string => Boolean(id),
      ),
    ),
  ];
  const readRows = taskStateIds.length
    ? await executor
        .selectFrom("reminder_work_task_reads")
        .select([
          "task_state_id",
          "user_id",
          sql<string>`read_on::text`.as("read_on"),
        ])
        .where("user_id", "in", readUserIds)
        .where("task_state_id", "in", taskStateIds)
        .execute()
    : [];

  const followupCompletionsByAppointment = groupBy(
    evidenceRows.filter(
      (row) =>
        row.entity_kind === "appointment" &&
        row.milestone === "appointment_followup" &&
        row.evidence_kind === "followup_logged",
    ),
    (row) => row.entity_id,
  );

  const leads: ReminderWorkLeadInput[] = leadRows.map((row) => {
    const appointments = (appointmentsByLead.get(row.id) ?? []).map((appointment) => ({
      id: appointment.id,
      cycle: appointment.cycle,
      status: appointment.status,
      scheduledAt: appointment.scheduled_at,
    }));
    const latestCompletedAppointment = latestCompletedCurrentCycleAppointment({
      cycle: row.cycle,
      appointments,
    });
    const reminderEvidenceCompletions = latestCompletedAppointment
      ? (followupCompletionsByAppointment.get(latestCompletedAppointment.id) ?? []).map(
          (log) => ({
            at: log.occurred_at,
            actorProfileId: log.actor_id,
          }),
        )
      : [];
    const explicitInteractionCompletions = explicitFollowupCompletionsForLatestVisit({
      lead: { id: row.id, cycle: row.cycle },
      appointment: latestCompletedAppointment,
      interactions: followupInteractionsByLead.get(row.id) ?? [],
    });
    const followupCompletions = latestCompletedAppointment
      ? [...reminderEvidenceCompletions, ...explicitInteractionCompletions]
      : [];
    return {
      id: row.id,
      cycle: row.cycle,
      customerName: row.customer_name,
      reference: row.lead_ref,
      funnelStage: row.funnel_stage,
      lastOutcome: row.last_outcome,
      nextActionDate: row.next_action_date,
      isArchived: false,
      hasDepositOrder: false,
      appointments,
      followupCompletions,
    };
  });

  const eventsByOrder = groupBy(statusEventRows, (row) => row.order_id);
  const vendorEventsByOrder = groupBy(vendorSendRows, (row) => row.order_id);
  const posByOrder = groupBy(poRows, (row) => row.order_id);
  const shipmentsByOrder = groupBy(shipmentRows, (row) => row.order_id);
  const bookingsByOrder = groupBy(bookingRows, (row) => row.order_id);
  const departureByOrderCategory = new Map(
    departureRows.map((row) => [`${row.order_id}|${row.category}`, row]),
  );
  const depositDateByOrderEpisode = new Map(
    depositDateRows.map((row) => [`${row.order_id}|${row.episode_key}`, row]),
  );

  const dateTargets: ReminderWorkDateTarget[] = [];
  const orders: ReminderWorkOrderInput[] = orderRows.map((row) => {
    const events = (eventsByOrder.get(row.id) ?? []).map((event) => ({
      id: event.id,
      status: event.status,
      created_at: event.created_at,
    }));
    const anchor = activeDepositEpisodeAnchor(events);
    const episodeKey = anchor?.eventId ?? `order:${row.id}:post_sales`;
    const historicalAtLaunch =
      !anchor?.at || timeOf(anchor.at) < firstActivationTime;
    const currentStatusEnteredAt = latestGenuineStatusEntryAt(
      events,
      row.current_status,
      anchor?.at ?? null,
    );
    const shippingSgEnteredAt = latestGenuineStatusEntryAt(
      events,
      "shipping_sg",
      anchor?.at ?? null,
    );
    const depositDate = depositDateByOrderEpisode.get(`${row.id}|${episodeKey}`);
    const money = moneyByOrder.get(row.id);
    const liveDeposit = liveDepositRow(money?.payments ?? []);
    const reference = primaryOrderIdentifier(row.order_reference, row.display_id);
    const includeDateTargets = row.current_status !== "completed";

    if (includeDateTargets) {
      dateTargets.push({
        kind: "deposit",
        targetKey: `deposit|${row.id}|${episodeKey}`,
        orderId: row.id,
        reference,
        episodeKey,
        orderPaymentId: liveDeposit?.id ?? depositDate?.order_payment_id ?? null,
        recordId: depositDate?.id ?? null,
        updatedAt: depositDate?.updated_at.toISOString() ?? null,
        actualReceivedOn: depositDate?.actual_received_on ?? null,
        historicalAtLaunch,
      });
    }

    const activeBookings = (bookingsByOrder.get(row.id) ?? [])
      .map((booking) => booking.created_at)
      .sort((a, b) => timeOf(a) - timeOf(b));
    const shipments: ReminderWorkShipmentInput[] = (shipmentsByOrder.get(row.id) ?? []).map(
      (shipment) => {
        const departure = departureByOrderCategory.get(
          `${row.id}|${shipment.category}`,
        );
        if (!shipment.not_needed && includeDateTargets) {
          dateTargets.push({
            kind: "shipment_departure",
            targetKey: `shipment_departure|${row.id}|${shipment.category}`,
            orderId: row.id,
            reference,
            category: shipment.category,
            recordId: departure?.id ?? null,
            updatedAt: departure?.updated_at.toISOString() ?? null,
            actualDepartedOn: departure?.actual_departed_on ?? null,
            historicalAtLaunch,
            orderStatus: row.current_status,
            hasActiveInstallationBooking: activeBookings.length > 0,
          });
        }
        return {
          category: shipment.category,
          required: !shipment.not_needed,
          hasRequiredDetails: shipmentHasRequiredDetails({
            category: shipment.category,
            notNeeded: shipment.not_needed,
            localDeliveryNumber: shipment.local_delivery_number,
            overseasFreightNumber: shipment.overseas_freight_number,
            source: shipment.source,
          }),
          actualDepartedOn: departure?.actual_departed_on ?? null,
          arrivedCheckedAt: shipment.arrived_checked_at,
        };
      },
    );

    const installationCompletedAt =
      statusIndex(row.current_status) >= statusIndex("installation_completed")
        ? latestGenuineStatusEntryAt(
            events,
            "installation_completed",
            anchor?.at ?? null,
          )
        : null;

    const currentPos = posByOrder.get(row.id) ?? [];
    const completePoFiles = currentPoFilesComplete({
      productLine: row.product_line,
      meshPoEnabled: row.mesh_po_enabled,
      currentPos,
    });
    const poFilesProvedPrelaunch =
      currentPos.length > 0 &&
      currentPos.every(
        (po) =>
          po.generated_at !== null &&
          po.generated_at !== undefined &&
          timeOf(po.generated_at) < firstActivationTime,
      );
    const prelaunchPoFilesComplete =
      completePoFiles &&
      ((row.product_line === "mesh" && !row.mesh_po_enabled) ||
        poFilesProvedPrelaunch);
    const handoverBoundary = poHandoverEvidenceBoundary({
      events,
      currentPos,
    });
    const handoverBoundaryTime = handoverBoundary ? timeOf(handoverBoundary) : null;
    const shippingHandoverBoundary = shippingHandoverEvidenceBoundary({
      handoverBoundary,
      shipments: shipmentsByOrder.get(row.id) ?? [],
    });
    const episodeEvidence = (
      kind: string,
      milestone: ReminderWorkMilestone,
      notBefore?: Date | string | null,
    ) => {
      const notBeforeTime = notBefore ? timeOf(notBefore) : null;
      const matches = evidenceRows
        .filter(
          (evidence) =>
            evidence.entity_kind === "order" &&
            evidence.entity_id === row.id &&
            evidence.episode_key === episodeKey &&
            evidence.milestone === milestone &&
            evidence.evidence_kind === kind &&
            (notBeforeTime === null || timeOf(evidence.occurred_at) >= notBeforeTime),
        )
        .map((evidence) => evidence.occurred_at);
      return latestMoment(matches);
    };

    const vendorSendCandidates = (vendorEventsByOrder.get(row.id) ?? [])
      .filter(
        (event) =>
          handoverBoundaryTime === null ||
          timeOf(event.created_at) >= handoverBoundaryTime,
      )
      .map((event) => event.created_at);

    return {
      id: row.id,
      customerName: row.customer_name,
      reference,
      stage: row.stage,
      isDraft: row.is_draft,
      currentStatus: row.current_status,
      currentStatusEnteredAt,
      shippingSgEnteredAt,
      deposit: {
        episodeKey,
        actualReceivedOn: depositDate?.actual_received_on ?? null,
        episodeStartedAt: anchor?.at ?? null,
      },
      currentPoFilesComplete: completePoFiles,
      prelaunchPoFilesComplete,
      evidence: {
        poHandoverAt: episodeEvidence(
          "po_handed_over",
          "deposit_po_handover",
          handoverBoundary,
        ),
        manualVendorSendAt: latestMoment(vendorSendCandidates),
        vendorCheckAt: episodeEvidence("vendor_checked", "vendor_check"),
        shippingArrangementAt: episodeEvidence(
          "shipping_arranged",
          "shipping_arrangement",
        ),
        shippingHandoverAt: episodeEvidence(
          "shipping_handed_over",
          "shipping_handover",
          shippingHandoverBoundary,
        ),
      },
      shipments,
      activeInstallationBookingAt: activeBookings[0] ?? null,
      installationCompletedAt,
      outstandingCents: money?.outstandingCents ?? null,
    };
  });

  const streamStates: ReminderWorkStreamStateInput[] = streamRows.map((row) => ({
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    episodeKey: row.episode_key,
    responsibility: row.responsibility,
    assignmentMode: row.assignment_mode,
    assigneeProfileId: row.assignee_profile_id,
    ownershipVersion: row.ownership_version,
  }));

  const taskStates: ReminderWorkTaskStateInput[] = taskStateRows.map((row) => ({
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    episodeKey: row.episode_key,
    milestone: row.milestone,
    responsibility: row.responsibility,
    assignmentMode: row.assignment_mode,
    assigneeProfileId: row.assignee_profile_id,
    ownershipVersion: row.ownership_version,
    manualCompletion:
      row.manual_completed_at && row.manual_completed_by
        ? {
            at: row.manual_completed_at.toISOString(),
            byProfileId: row.manual_completed_by,
            note: row.manual_completion_note,
          }
        : null,
  }));

  const taskStateById = new Map(taskStateRows.map((row) => [row.id, row]));
  const reads: ReminderWorkReadInput[] = readRows.flatMap((row) => {
    const state = taskStateById.get(row.task_state_id);
    if (!state) return [];
    return [
      {
        stateKey: reminderWorkStateKeyOf({
          entityKind: state.entity_kind,
          entityId: state.entity_id,
          episodeKey: state.episode_key,
          milestone: state.milestone,
        }),
        userId: row.user_id,
        readOn: row.read_on,
      },
    ];
  });

  return {
    active: true,
    previewing,
    launch,
    settings,
    milestones,
    directory,
    coverage,
    streamStates,
    taskStates,
    reads,
    leads,
    orders,
    dateTargets,
  };
}

/**
 * Replacement occurrences whose legacy row must be hidden for the same record.
 * This is deliberately per record: a lead or order without a generated
 * replacement keeps its legacy reminder, and unrelated dated lead work remains
 * visible through its own direct replacement rather than being dropped.
 */
export function deriveLegacyReminderReplacements(args: {
  today: string;
  tasks: readonly ReminderWorkTask[];
  leads: readonly ReminderWorkLeadInput[];
  enabledMilestones: readonly ReminderWorkMilestone[];
  milestoneDefs: readonly Pick<
    ReminderWorkMilestoneDefinition,
    "milestone" | "legacyRuleKey"
  >[];
}): ReminderWorkLegacyReplacement[] {
  const replacements = new Map<string, ReminderWorkLegacyReplacement>();
  const add = (replacement: ReminderWorkLegacyReplacement) => {
    replacements.set(
      `${replacement.ruleKey}|${replacement.entityKind}|${replacement.entityId}`,
      replacement,
    );
  };

  for (const task of args.tasks) {
    if (task.milestone === "lead_scheduled_action" && task.entityKind === "lead") {
      add({
        ruleKey: "lead_next_action",
        entityKind: "lead",
        entityId: task.entityId,
        milestone: task.milestone,
      });
    }
    if (task.entityKind !== "order") continue;
    const definition = args.milestoneDefs.find(
      (row) => row.milestone === task.milestone,
    );
    if (!definition?.legacyRuleKey) continue;
    add({
      ruleKey: definition.legacyRuleKey,
      entityKind: "order",
      entityId: task.entityId,
      milestone: task.milestone,
    });
  }

  const enabled = new Set(args.enabledMilestones);
  const taskKeys = new Set(args.tasks.map((task) => task.stateKey));
  for (const lead of args.leads) {
    if (!lead.nextActionDate) continue;
    const action = deriveActionRequired(
      {
        funnel_stage: lead.funnelStage,
        last_outcome: lead.lastOutcome,
        next_action_date: lead.nextActionDate,
      },
      args.today,
    );

    if (enabled.has("appointment_prepare") && action === "Confirm / Attend Appointment") {
      for (const appointment of lead.appointments) {
        if (
          appointment.cycle !== lead.cycle ||
          appointment.status !== "scheduled"
        ) {
          continue;
        }
        const key = reminderWorkStateKeyOf({
          entityKind: "appointment",
          entityId: appointment.id,
          episodeKey: `cycle:${lead.cycle}`,
          milestone: "appointment_prepare",
        });
        if (!taskKeys.has(key)) continue;
        const appointmentOn = sgDateString(appointment.scheduledAt);
        const confirmOn = addDays(appointmentOn, -1);
        if (
          lead.nextActionDate === appointmentOn ||
          lead.nextActionDate === confirmOn
        ) {
          add({
            ruleKey: "lead_next_action",
            entityKind: "lead",
            entityId: lead.id,
            milestone: "appointment_prepare",
          });
        }
      }
    }

    if (enabled.has("appointment_followup") && action === "Follow-Up") {
      const appointment = latestCompletedCurrentCycleAppointment(lead);
      const matchingCheckpoint = appointment
        ? args.tasks.some(
            (task) =>
              task.entityKind === "appointment" &&
              task.entityId === appointment.id &&
              task.milestone === "appointment_followup" &&
              task.dueOn === lead.nextActionDate,
          )
        : false;
      if (matchingCheckpoint) {
        add({
          ruleKey: "lead_next_action",
          entityKind: "lead",
          entityId: lead.id,
          milestone: "appointment_followup",
        });
      }
    }
  }

  return [...replacements.values()].sort(
    (a, b) =>
      a.ruleKey.localeCompare(b.ruleKey) ||
      a.entityId.localeCompare(b.entityId) ||
      a.milestone.localeCompare(b.milestone),
  );
}
