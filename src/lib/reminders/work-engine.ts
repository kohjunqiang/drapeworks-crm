import { deriveActionRequired } from "@/lib/leads/funnel-engine";
import type { ActionRequired } from "@/lib/leads/funnel-types";
import { addDays, diffSgDays, toSgDate, type SgDate } from "@/lib/leads/sg-date";

import type {
  ReminderWorkActivationAnchor,
  ReminderWorkAlertView,
  ReminderWorkAppointmentInput,
  ReminderWorkAssignment,
  ReminderWorkAssignmentEvaluation,
  ReminderWorkAssignmentSource,
  ReminderWorkClaimEvaluation,
  ReminderWorkCompletion,
  ReminderWorkCompletionReadiness,
  ReminderWorkCoverageInput,
  ReminderWorkCurrentStageTiming,
  ReminderWorkCurrentStageTimingBasis,
  ReminderWorkDataQualityFlag,
  ReminderWorkGenerationInput,
  ReminderWorkGenerationResult,
  ReminderWorkLeadInput,
  ReminderWorkMilestone,
  ReminderWorkOrderInput,
  ReminderWorkReadInput,
  ReminderWorkResponsibility,
  ReminderWorkShipmentInput,
  ReminderWorkStage,
  ReminderWorkStreamStateInput,
  ReminderWorkTask,
  ReminderWorkTaskFilter,
  ReminderWorkTaskKey,
  ReminderWorkTaskStateInput,
} from "./work-types";

const FOLLOWUP_OFFSETS = [1, 4, 7, 15, 30] as const;

const POST_SALES_SEQUENCE: readonly ReminderWorkMilestone[] = [
  "deposit_po_handover",
  "vendor_send",
  "vendor_check",
  "shipping_arrangement",
  "shipping_handover",
  "arrival_inspection",
  "installation_booking",
  "final_collection",
];

const DEPOSIT_MILESTONES: ReadonlyArray<{
  milestone: ReminderWorkMilestone;
  responsibility: ReminderWorkResponsibility;
  offsetDays: number;
  action: string;
}> = [
  {
    milestone: "deposit_po_handover",
    responsibility: "consultation_sales",
    offsetDays: 0,
    action: "Generate PO and hand over",
  },
  {
    milestone: "vendor_send",
    responsibility: "vendor_management",
    offsetDays: 1,
    action: "Send PO to vendor",
  },
  {
    milestone: "vendor_check",
    responsibility: "vendor_management",
    offsetDays: 7,
    action: "Check order status",
  },
  {
    milestone: "shipping_arrangement",
    responsibility: "logistics",
    offsetDays: 8,
    action: "Arrange shipping",
  },
  {
    milestone: "shipping_handover",
    responsibility: "logistics",
    offsetDays: 10,
    action: "Update shipping details and hand over",
  },
];

const GROUP_RANK: Record<ReminderWorkTask["group"], number> = {
  overdue: 0,
  today: 1,
  upcoming: 2,
};

/** Stable materialisation identity: entity + episode + milestone only. */
export function reminderWorkStateKeyOf(key: ReminderWorkTaskKey): string {
  return [key.entityKind, key.entityId, key.episodeKey, key.milestone].join("|");
}

/**
 * Stream identity used for ownership handover. Follow-up checkpoints need
 * per-checkpoint task episodes so one checkpoint cannot overwrite another, but
 * their ownership is the appointment's continuous cycle; strip the follow-up
 * checkpoint suffix so preparation and every checkpoint share one handover.
 */
export function reminderWorkStreamEpisodeKeyFor(key: ReminderWorkTaskKey): string {
  if (key.milestone !== "appointment_followup") return key.episodeKey;
  const match = /^(.*):followup:\d{4}-\d{2}-\d{2}$/.exec(key.episodeKey);
  return match?.[1] ?? key.episodeKey;
}

function sgDateOf(value: Date | string): SgDate {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return toSgDate(value instanceof Date ? value : new Date(value));
}

function timeOf(value: Date | string): number {
  return (value instanceof Date ? value : new Date(value)).getTime();
}

function completionTime(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function sourceCompletion(
  at: Date | string | null,
  actorProfileId: string | null = null,
): ReminderWorkCompletion {
  return {
    status: "completed",
    source: "source_evidence",
    at: at === null ? null : completionTime(at),
    actorProfileId,
  };
}

function manualCompletion(
  state: ReminderWorkTaskStateInput | undefined,
): ReminderWorkCompletion | null {
  if (!state?.manualCompletion) return null;
  return {
    status: "completed",
    source: "manual",
    at: state.manualCompletion.at,
    actorProfileId: state.manualCompletion.byProfileId,
  };
}

function completionFor(
  state: ReminderWorkTaskStateInput | undefined,
  evidence: ReminderWorkCompletion | null,
): ReminderWorkCompletion {
  return evidence ?? manualCompletion(state) ?? { status: "open" };
}

function completionReadinessForMilestone(
  milestone: ReminderWorkMilestone,
): ReminderWorkCompletionReadiness {
  const action =
    milestone === "appointment_followup"
      ? "log_followup"
      : milestone === "deposit_po_handover"
        ? "record_po_handover"
        : milestone === "vendor_check"
          ? "record_vendor_check"
          : milestone === "shipping_arrangement"
            ? "record_shipping_arrangement"
            : milestone === "shipping_handover"
              ? "record_shipping_handover"
              : null;
  return {
    action,
    ready: action !== null,
    requirements: [],
    handoverResponsibility:
      milestone === "deposit_po_handover"
        ? "vendor_management"
        : milestone === "shipping_handover"
          ? "installation"
          : null,
  };
}

function orderCompletionReadiness(
  order: ReminderWorkOrderInput,
  milestone: ReminderWorkMilestone,
  requiredShipments: readonly ReminderWorkShipmentInput[],
): ReminderWorkCompletionReadiness {
  const base = completionReadinessForMilestone(milestone);
  if (milestone === "deposit_po_handover") {
    const requirements = [
      {
        key: "current_po_files",
        label: "Current PO files are complete",
        met: order.currentPoFilesComplete,
      },
    ];
    return {
      ...base,
      ready: requirements.every((requirement) => requirement.met),
      requirements,
    };
  }
  if (milestone === "shipping_handover") {
    const requirements = requiredShipments.length
      ? requiredShipments.map((shipment) => ({
          key: `shipment_details:${shipment.category}`,
          label: `${shipment.category} freight details are complete`,
          met: shipment.hasRequiredDetails,
        }))
      : [
          {
            key: "required_shipments",
            label: "At least one required shipment exists",
            met: false,
          },
        ];
    return {
      ...base,
      ready: requirements.every((requirement) => requirement.met),
      requirements,
    };
  }
  return base;
}

type GenerationContext = {
  today: SgDate;
  launch?: ReminderWorkActivationAnchor;
  enabled: ReadonlySet<ReminderWorkMilestone>;
  coverage: readonly ReminderWorkCoverageInput[];
  streamStates: readonly ReminderWorkStreamStateInput[];
  taskStateByKey: ReadonlyMap<string, ReminderWorkTaskStateInput>;
};

function activeEligibleProfiles(
  coverage: readonly ReminderWorkCoverageInput[],
  responsibility: ReminderWorkResponsibility,
): string[] {
  return [
    ...new Set(
      coverage
        .filter(
          (row) => row.responsibility === responsibility && row.active !== false,
        )
        .map((row) => row.profileId),
    ),
  ].sort();
}

function streamStateFor(
  streams: readonly ReminderWorkStreamStateInput[],
  key: ReminderWorkTaskKey,
  responsibility: ReminderWorkResponsibility,
): ReminderWorkStreamStateInput | undefined {
  const exact = streams.find(
    (stream) =>
      stream.entityKind === key.entityKind &&
      stream.entityId === key.entityId &&
      stream.episodeKey === key.episodeKey &&
      stream.responsibility === responsibility,
  );
  if (exact) return exact;
  const streamEpisodeKey = reminderWorkStreamEpisodeKeyFor(key);
  if (streamEpisodeKey === key.episodeKey) return undefined;
  return streams.find(
    (stream) =>
      stream.entityKind === key.entityKind &&
      stream.entityId === key.entityId &&
      stream.episodeKey === streamEpisodeKey &&
      stream.responsibility === responsibility,
  );
}

function persistedAssignment(
  assigneeProfileId: string | null,
  source: ReminderWorkAssignmentSource,
  eligibleProfileIds: string[],
): Pick<
  ReminderWorkAssignment,
  "assigneeProfileId" | "source" | "eligibleProfileIds" | "staffingGap"
> {
  return {
    assigneeProfileId,
    source,
    eligibleProfileIds,
    staffingGap: eligibleProfileIds.length === 0,
  };
}

type ReminderWorkAssignmentRouting = Omit<
  ReminderWorkAssignment,
  "claimInheritsOrderStream"
>;

function withClaimScope(
  key: ReminderWorkTaskKey,
  assignment: ReminderWorkAssignmentRouting,
): ReminderWorkAssignment {
  return {
    ...assignment,
    claimInheritsOrderStream:
      key.entityKind === "order" &&
      assignment.assigneeProfileId === null &&
      (assignment.source === "stream" || assignment.source === "shared_unclaimed"),
  };
}

function resolveAssignment(
  ctx: GenerationContext,
  key: ReminderWorkTaskKey,
  responsibility: ReminderWorkResponsibility,
  taskState: ReminderWorkTaskStateInput | undefined,
): ReminderWorkAssignment {
  const eligibleProfileIds = activeEligibleProfiles(ctx.coverage, responsibility);
  const streamState = streamStateFor(ctx.streamStates, key, responsibility);
  const base = {
    eligibleProfileIds,
    ownershipVersion: taskState?.ownershipVersion ?? 0,
    streamOwnershipVersion: streamState?.ownershipVersion ?? 0,
  };
  const finish = (assignment: ReminderWorkAssignmentRouting) =>
    withClaimScope(key, assignment);

  // Only non-auto persisted rows are overrides. Auto rows are materialisations of
  // the current derivation and must not freeze routing after coverage changes.
  // A manual owner is valid only while the row still belongs to this
  // responsibility and the person remains actively eligible; otherwise the work
  // returns to the team queue without discarding either optimistic token.
  if (
    taskState &&
    taskState.assignmentMode !== "auto" &&
    taskState.responsibility === responsibility
  ) {
    const validManualAssignee =
      taskState.assignmentMode === "manual" &&
      taskState.assigneeProfileId !== null &&
      eligibleProfileIds.includes(taskState.assigneeProfileId);
    return finish({
      ...persistedAssignment(
        validManualAssignee ? taskState.assigneeProfileId : null,
        "task_override",
        eligibleProfileIds,
      ),
      ...base,
    });
  }
  if (
    streamState &&
    streamState.assignmentMode !== "auto" &&
    streamState.responsibility === responsibility
  ) {
    const validManualAssignee =
      streamState.assignmentMode === "manual" &&
      streamState.assigneeProfileId !== null &&
      eligibleProfileIds.includes(streamState.assigneeProfileId);
    return finish({
      ...persistedAssignment(
        validManualAssignee ? streamState.assigneeProfileId : null,
        "stream",
        eligibleProfileIds,
      ),
      ...base,
    });
  }
  if (eligibleProfileIds.length === 1) {
    return finish({
      assigneeProfileId: eligibleProfileIds[0],
      source: "auto_single_coverage",
      staffingGap: false,
      ...base,
    });
  }
  return finish({
    assigneeProfileId: null,
    source: eligibleProfileIds.length === 0 ? "staffing_gap" : "shared_unclaimed",
    staffingGap: eligibleProfileIds.length === 0,
    ...base,
  });
}

function buildTask(args: {
  ctx: GenerationContext;
  key: ReminderWorkTaskKey;
  stage: ReminderWorkStage;
  responsibility: ReminderWorkResponsibility;
  action: string;
  customerName: string;
  reference: string;
  href: string;
  anchorDate: SgDate;
  initialDueOn: SgDate;
  dueOn: SgDate;
  scheduleKind: "fixed_deadline" | "appointment_alerts" | "followup_checkpoint";
  checkpointDates?: SgDate[];
  evidenceCompletion?: ReminderWorkCompletion | null;
  completionReadiness?: ReminderWorkCompletionReadiness;
  currentStageTiming?: ReminderWorkCurrentStageTiming;
}): ReminderWorkTask {
  const stateKey = reminderWorkStateKeyOf(args.key);
  const taskState = args.ctx.taskStateByKey.get(stateKey);
  const elapsedDays = Math.max(0, diffSgDays(args.anchorDate, args.ctx.today));
  const dueElapsed = diffSgDays(args.dueOn, args.ctx.today);
  const overdueDays = Math.max(0, dueElapsed);
  const group = dueElapsed < 0 ? "upcoming" : dueElapsed === 0 ? "today" : "overdue";
  const completionReadiness =
    args.completionReadiness ?? completionReadinessForMilestone(args.key.milestone);
  const handoverResponsibility = completionReadiness.handoverResponsibility;
  const handoverStream = handoverResponsibility
    ? streamStateFor(args.ctx.streamStates, args.key, handoverResponsibility)
    : undefined;
  return {
    ...args.key,
    stateKey,
    stage: args.stage,
    responsibility: args.responsibility,
    action: args.action,
    customerName: args.customerName,
    reference: args.reference,
    href: args.href,
    anchorDate: args.anchorDate,
    initialDueOn: args.initialDueOn,
    dueOn: args.dueOn,
    schedule: {
      kind: args.scheduleKind,
      checkpointDates: args.checkpointDates ?? [args.dueOn],
    },
    elapsedDays,
    overdueDays,
    isDue: dueElapsed >= 0,
    group,
    escalatesOn: addDays(args.dueOn, 3),
    escalated: overdueDays >= 3,
    completion: completionFor(taskState, args.evidenceCompletion ?? null),
    completionReadiness,
    handoverDestination: handoverResponsibility
      ? {
          responsibility: handoverResponsibility,
          streamOwnershipVersion: handoverStream?.ownershipVersion ?? 0,
        }
      : null,
    currentStageTiming: args.currentStageTiming,
    assignment: resolveAssignment(args.ctx, args.key, args.responsibility, taskState),
    blockedBy: [],
  };
}

function isLeadClosedOrDeposited(lead: ReminderWorkLeadInput): boolean {
  return (
    lead.isArchived === true ||
    lead.hasDepositOrder === true ||
    lead.funnelStage === "Won" ||
    lead.funnelStage === "Lost" ||
    lead.funnelStage === "Not Qualified" ||
    lead.lastOutcome === "Customer Declined"
  );
}

function hasActualCurrentCycleBooking(lead: ReminderWorkLeadInput): boolean {
  return (
    lead.lastOutcome === "Appointment Booked" ||
    currentCycleAppointments(lead).some(
      (appointment) =>
        appointment.status === "scheduled" || appointment.status === "completed",
    )
  );
}

function leadActionResponsibility(
  lead: ReminderWorkLeadInput,
): ReminderWorkResponsibility {
  const preBookingStage =
    lead.funnelStage === "Qualify Lead" ||
    lead.funnelStage === "Nurture Lead – Long Term" ||
    lead.funnelStage === "Activate Lead – Short Term" ||
    lead.funnelStage === "Book Appointment";
  return preBookingStage && !hasActualCurrentCycleBooking(lead)
    ? "lead_intake"
    : "consultation_sales";
}

function leadActionStage(
  lead: ReminderWorkLeadInput,
  action: ActionRequired,
): ReminderWorkStage {
  if (action === "Confirm / Attend Appointment") return "pre_appointment";
  if (
    lead.funnelStage === "Send Quotation" ||
    lead.funnelStage === "Collect Deposit" ||
    lead.funnelStage === "Decision Pending"
  ) {
    return "post_appointment";
  }
  if (
    action === "Send Quotation" ||
    action === "Push for Deposit" ||
    action === "Push for Decision" ||
    action === "Resolve Closing Barrier"
  ) {
    return "post_appointment";
  }
  const hasScheduledBooking = currentCycleAppointments(lead).some(
    (appointment) => appointment.status === "scheduled",
  );
  if (!hasScheduledBooking && latestCompletedAppointment(lead)) {
    return "post_appointment";
  }
  return "pre_appointment";
}

function currentCycleAppointments(lead: ReminderWorkLeadInput) {
  return lead.appointments.filter((appointment) => appointment.cycle === lead.cycle);
}

function completionMomentOf(appointment: {
  scheduledAt: Date | string;
  completedAt?: Date | string | null;
}): Date | string {
  // completedAt is the actual attendance moment when the loader has it. Legacy
  // rows only prove completion through the attended appointment's scheduled day.
  return appointment.completedAt ?? appointment.scheduledAt;
}

function latestCompletedAppointment(lead: ReminderWorkLeadInput) {
  const completed = currentCycleAppointments(lead).filter(
    (appointment) => appointment.status === "completed",
  );
  return completed.sort((a, b) => {
    const timeDiff = timeOf(completionMomentOf(a)) - timeOf(completionMomentOf(b));
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  })[completed.length - 1];
}

function appointmentEpisodeKey(lead: ReminderWorkLeadInput): string {
  return `cycle:${lead.cycle}`;
}

function followupEpisodeKey(
  lead: ReminderWorkLeadInput,
  checkpoint: SgDate,
): string {
  return `cycle:${lead.cycle}:followup:${checkpoint}`;
}

function followupScheduleFor(lead: ReminderWorkLeadInput): {
  appointment: ReminderWorkAppointmentInput;
  anchorDate: SgDate;
  checkpointDates: SgDate[];
} | null {
  const appointment = latestCompletedAppointment(lead);
  if (!appointment) return null;
  const anchorDate = sgDateOf(completionMomentOf(appointment));
  return {
    appointment,
    anchorDate,
    checkpointDates: FOLLOWUP_OFFSETS.map((offset) => addDays(anchorDate, offset)),
  };
}

function followupTasks(
  lead: ReminderWorkLeadInput,
  ctx: GenerationContext,
): ReminderWorkTask[] {
  if (!ctx.enabled.has("appointment_followup") || isLeadClosedOrDeposited(lead)) {
    return [];
  }
  const schedule = followupScheduleFor(lead);
  if (!schedule) return [];
  if (
    ctx.launch &&
    schedule.anchorDate < ctx.launch.historicalConsultationCutoffOn
  ) {
    return [];
  }
  const { appointment, anchorDate, checkpointDates } = schedule;

  const logs = (lead.followupCompletions ?? [])
    .map((log) => ({ ...log, date: sgDateOf(log.at) }))
    .filter((log) => log.date >= anchorDate)
    .sort((a, b) => a.date.localeCompare(b.date) || timeOf(a.at) - timeOf(b.at));

  const derived: ReminderWorkTask[] = [];
  let firstOpenIndex = -1;

  checkpointDates.forEach((checkpoint, index) => {
    const key: ReminderWorkTaskKey = {
      entityKind: "appointment",
      entityId: appointment.id,
      episodeKey: followupEpisodeKey(lead, checkpoint),
      milestone: "appointment_followup",
    };
    const state = ctx.taskStateByKey.get(reminderWorkStateKeyOf(key));
    const clearingLog = logs.find((log) => log.date >= checkpoint);
    const evidence = clearingLog
      ? sourceCompletion(clearingLog.at, clearingLog.actorProfileId ?? null)
      : null;
    const completion = completionFor(state, evidence);
    if (completion.status === "open" && firstOpenIndex === -1) {
      firstOpenIndex = index;
    }
    derived.push(
      buildTask({
        ctx,
        key,
        stage: "post_appointment",
        responsibility: "consultation_sales",
        action: "Follow up after consultation",
        customerName: lead.customerName,
        reference: lead.reference,
        href: `/leads/${lead.id}`,
        anchorDate,
        initialDueOn: checkpoint,
        dueOn: checkpoint,
        scheduleKind: "followup_checkpoint",
        checkpointDates,
        evidenceCompletion: evidence,
      }),
    );
  });

  // Only the earliest outstanding checkpoint is active work. Cleared checkpoints
  // stay derivable as completed history; future checkpoints do not pile up.
  const lastIncluded = firstOpenIndex === -1 ? derived.length - 1 : firstOpenIndex;
  return derived.slice(0, lastIncluded + 1);
}

function appointmentTasks(
  lead: ReminderWorkLeadInput,
  ctx: GenerationContext,
): ReminderWorkTask[] {
  if (!ctx.enabled.has("appointment_prepare") || isLeadClosedOrDeposited(lead)) {
    return [];
  }
  return currentCycleAppointments(lead)
    .filter(
      (appointment) =>
        appointment.status === "scheduled" || appointment.status === "completed",
    )
    .map((appointment) => {
      const appointmentOn = sgDateOf(appointment.scheduledAt);
      const confirmOn = addDays(appointmentOn, -1);
      const attendingNow = ctx.today >= appointmentOn;
      const dueOn = attendingNow ? appointmentOn : confirmOn;
      const key: ReminderWorkTaskKey = {
        entityKind: "appointment",
        entityId: appointment.id,
        episodeKey: appointmentEpisodeKey(lead),
        milestone: "appointment_prepare",
      };
      return buildTask({
        ctx,
        key,
        stage: "pre_appointment",
        responsibility: "consultation_sales",
        action: attendingNow ? "Attend appointment" : "Confirm appointment",
        customerName: lead.customerName,
        reference: lead.reference,
        href: `/leads/${lead.id}`,
        anchorDate: appointmentOn,
        initialDueOn: confirmOn,
        dueOn,
        scheduleKind: "appointment_alerts",
        checkpointDates: [confirmOn, appointmentOn],
        evidenceCompletion:
          appointment.status === "completed"
            ? sourceCompletion(completionMomentOf(appointment))
            : null,
      });
    });
}

function leadScheduledActionTask(
  lead: ReminderWorkLeadInput,
  ctx: GenerationContext,
  appointments: ReminderWorkTask[],
  followupCheckpointDates: readonly SgDate[],
): ReminderWorkTask | null {
  if (!ctx.enabled.has("lead_scheduled_action")) return null;
  if (!lead.nextActionDate || isLeadClosedOrDeposited(lead)) return null;

  const action = deriveActionRequired(
    {
      funnel_stage: lead.funnelStage,
      last_outcome: lead.lastOutcome,
      next_action_date: lead.nextActionDate,
    },
    ctx.today,
  );
  if (action === "Closed" || action === "Won") return null;

  const matchingAppointment = currentCycleAppointments(lead)
    .filter((appointment) => appointment.status === "scheduled")
    .some((appointment) => {
      const appointmentOn = sgDateOf(appointment.scheduledAt);
      return (
        lead.nextActionDate === appointmentOn ||
        lead.nextActionDate === addDays(appointmentOn, -1)
      );
    });
  const matchingFollowup =
    (action === "Follow-Up" || action === "Awaiting Customer") &&
    followupCheckpointDates.includes(lead.nextActionDate);

  // Dated lead work remains visible unless the replacement appointment/follow-up
  // task is the same work item. This retains unrelated manual next actions.
  if (
    (action === "Confirm / Attend Appointment" &&
      matchingAppointment &&
      appointments.length > 0) ||
    matchingFollowup
  ) {
    return null;
  }

  const key: ReminderWorkTaskKey = {
    entityKind: "lead",
    entityId: lead.id,
    episodeKey: `cycle:${lead.cycle}`,
    milestone: "lead_scheduled_action",
  };
  return buildTask({
    ctx,
    key,
    stage: leadActionStage(lead, action),
    responsibility: leadActionResponsibility(lead),
    action,
    customerName: lead.customerName,
    reference: lead.reference,
    href: `/leads/${lead.id}`,
    anchorDate: lead.nextActionDate,
    initialDueOn: lead.nextActionDate,
    dueOn: lead.nextActionDate,
    scheduleKind: "fixed_deadline",
  });
}

function generateLeadWork(
  lead: ReminderWorkLeadInput,
  ctx: GenerationContext,
): ReminderWorkTask[] {
  const followups = followupTasks(lead, ctx);
  const appointments = appointmentTasks(lead, ctx);
  const followupSchedule = followupScheduleFor(lead);
  const followupExcludedAtLaunch = Boolean(
    ctx.launch &&
      followupSchedule &&
      followupSchedule.anchorDate < ctx.launch.historicalConsultationCutoffOn,
  );
  const followupCheckpointDates =
    followupSchedule &&
    (ctx.enabled.has("appointment_followup") || followupExcludedAtLaunch)
      ? followupSchedule.checkpointDates
      : [];
  const leadAction = leadScheduledActionTask(
    lead,
    ctx,
    appointments,
    followupCheckpointDates,
  );
  return [
    ...(leadAction ? [leadAction] : []),
    ...appointments,
    ...followups,
  ];
}

function orderEpisodeKey(order: ReminderWorkOrderInput): string {
  return order.deposit?.episodeKey ?? `order:${order.id}:post_sales`;
}

function orderEvidenceCompletion(
  order: ReminderWorkOrderInput,
  milestone: ReminderWorkMilestone,
  requiredShipments: readonly ReminderWorkShipmentInput[],
): ReminderWorkCompletion | null {
  const evidence = order.evidence;
  switch (milestone) {
    case "deposit_po_handover":
      return order.currentPoFilesComplete && evidence.poHandoverAt
        ? sourceCompletion(evidence.poHandoverAt)
        : null;
    case "vendor_send":
      return evidence.manualVendorSendAt
        ? sourceCompletion(evidence.manualVendorSendAt)
        : null;
    case "vendor_check":
      return evidence.vendorCheckAt ? sourceCompletion(evidence.vendorCheckAt) : null;
    case "shipping_arrangement":
      return evidence.shippingArrangementAt
        ? sourceCompletion(evidence.shippingArrangementAt)
        : null;
    case "shipping_handover":
      return evidence.shippingHandoverAt &&
        requiredShipments.every((shipment) => shipment.hasRequiredDetails)
        ? sourceCompletion(evidence.shippingHandoverAt)
        : null;
    default:
      return null;
  }
}

function latestMoment(values: Array<Date | string>): Date | string | null {
  if (values.length === 0) return null;
  return values.reduce((latest, value) =>
    timeOf(value) > timeOf(latest) ? value : latest,
  );
}

function addOrderDataQuality(
  order: ReminderWorkOrderInput,
  requiredShipments: readonly ReminderWorkShipmentInput[],
  dataQuality: ReminderWorkDataQualityFlag[],
  args: { requireDepositDate?: boolean } = {},
): void {
  if (
    args.requireDepositDate !== false &&
    order.deposit &&
    !order.deposit.actualReceivedOn
  ) {
    dataQuality.push({
      kind: "missing_actual_deposit_date",
      entityKind: "order",
      entityId: order.id,
      reference: order.reference,
      message: `Order ${order.reference} has a deposit episode without an actual receipt date.`,
    });
  }

  const statusImpliesDeparture = [
    "shipping_sg",
    "delivered_checked",
    "fulfilment",
    "installation_completed",
    "completed",
  ].includes(order.currentStatus);
  const departureShouldExist =
    statusImpliesDeparture ||
    requiredShipments.some((shipment) => shipment.actualDepartedOn !== null) ||
    Boolean(order.evidence.shippingHandoverAt) ||
    Boolean(order.activeInstallationBookingAt) ||
    Boolean(order.installationCompletedAt) ||
    requiredShipments.some((shipment) => shipment.arrivedCheckedAt);
  if (!departureShouldExist) return;
  for (const shipment of requiredShipments) {
    if (shipment.actualDepartedOn) continue;
    dataQuality.push({
      kind: "missing_actual_departure_date",
      entityKind: "order",
      entityId: order.id,
      reference: order.reference,
      shipmentCategory: shipment.category,
      message: `Order ${order.reference} is missing the actual departure date for ${shipment.category}.`,
    });
  }
}

function applyOrderBlockers(tasks: ReminderWorkTask[]): ReminderWorkTask[] {
  return tasks.map((task) => {
    if (task.completion.status !== "open") {
      return { ...task, blockedBy: [] };
    }
    const sequenceIndex = POST_SALES_SEQUENCE.indexOf(task.milestone);
    const independentOfLogistics =
      task.milestone === "installation_booking" ||
      task.milestone === "final_collection";
    const dependencyBlockers = independentOfLogistics
      ? []
      : tasks
          .filter((candidate) => {
            if (candidate.stateKey === task.stateKey) return false;
            if (candidate.completion.status !== "open") return false;
            const candidateIndex = POST_SALES_SEQUENCE.indexOf(candidate.milestone);
            return candidateIndex >= 0 && candidateIndex < sequenceIndex;
          })
          .map((candidate) => ({
            stateKey: candidate.stateKey,
            milestone: candidate.milestone,
            reason: `${candidate.action} is still open`,
          }));
    return { ...task, blockedBy: dependencyBlockers };
  });
}

function orderTaskKey(
  order: ReminderWorkOrderInput,
  episodeKey: string,
  milestone: ReminderWorkMilestone,
): ReminderWorkTaskKey {
  return {
    entityKind: "order",
    entityId: order.id,
    episodeKey,
    milestone,
  };
}

function orderMilestoneCompletion(
  order: ReminderWorkOrderInput,
  ctx: GenerationContext,
  episodeKey: string,
  milestone: ReminderWorkMilestone,
  requiredShipments: readonly ReminderWorkShipmentInput[],
): { key: ReminderWorkTaskKey; completion: ReminderWorkCompletion } {
  const key = orderTaskKey(order, episodeKey, milestone);
  const state = ctx.taskStateByKey.get(reminderWorkStateKeyOf(key));
  return {
    key,
    completion: completionFor(
      state,
      orderEvidenceCompletion(order, milestone, requiredShipments),
    ),
  };
}

function isHistoricalOrderAtLaunch(
  order: ReminderWorkOrderInput,
  ctx: GenerationContext,
): boolean {
  if (!ctx.launch) return false;
  const episodeStartedAt = order.deposit?.episodeStartedAt;
  if (episodeStartedAt === undefined) return false;
  if (episodeStartedAt === null) return true;
  return timeOf(episodeStartedAt) < timeOf(ctx.launch.firstActivationAt);
}

function installationAlreadyCompleted(order: ReminderWorkOrderInput): boolean {
  return (
    order.currentStatus === "installation_completed" ||
    Boolean(order.installationCompletedAt)
  );
}

function completionIsPostLaunch(
  completion: ReminderWorkCompletion,
  firstActivationTime: number,
): boolean {
  return (
    completion.status === "completed" &&
    completion.at !== null &&
    timeOf(completion.at) >= firstActivationTime
  );
}

function laterSgDate(left: SgDate, right: SgDate): SgDate {
  return left >= right ? left : right;
}

function launchStageTiming(
  order: ReminderWorkOrderInput,
  launch: ReminderWorkActivationAnchor,
): ReminderWorkCurrentStageTiming {
  const firstActivationTime = timeOf(launch.firstActivationAt);
  const enteredAt = order.currentStatusEnteredAt ?? null;
  const enteredOn = enteredAt ? sgDateOf(enteredAt) : null;
  const genuineEntryAfterActivation =
    enteredAt !== null && timeOf(enteredAt) >= firstActivationTime;
  const basis: ReminderWorkCurrentStageTimingBasis = genuineEntryAfterActivation
    ? "genuine_status_entry"
    : "first_activation";
  const basisOn =
    genuineEntryAfterActivation && enteredOn
      ? laterSgDate(launch.firstActivationOn, enteredOn)
      : launch.firstActivationOn;
  return {
    operationalStatus: order.currentStatus,
    statusEnteredAt: enteredAt ? completionTime(enteredAt) : null,
    statusEnteredOn: enteredOn,
    inheritedAtLaunch: !genuineEntryAfterActivation,
    basis,
    basisOn,
  };
}

function generateHistoricalOrderWork(
  order: ReminderWorkOrderInput,
  ctx: GenerationContext,
  dataQuality: ReminderWorkDataQualityFlag[],
  requiredShipments: readonly ReminderWorkShipmentInput[],
  episodeKey: string,
): ReminderWorkTask[] {
  const launch = ctx.launch!;
  const firstActivationTime = timeOf(launch.firstActivationAt);
  const stageTiming = launchStageTiming(order, launch);
  const tasks: ReminderWorkTask[] = [];
  addOrderDataQuality(order, requiredShipments, dataQuality, {
    requireDepositDate: false,
  });

  const pushTask = (args: {
    milestone: ReminderWorkMilestone;
    responsibility: ReminderWorkResponsibility;
    action: string;
    dueOn: SgDate;
    anchorDate?: SgDate;
    basis: ReminderWorkCurrentStageTimingBasis;
    evidenceCompletion?: ReminderWorkCompletion | null;
  }) => {
    if (!ctx.enabled.has(args.milestone)) return;
    tasks.push(
      buildTask({
        ctx,
        key: orderTaskKey(order, episodeKey, args.milestone),
        stage: "post_sales",
        responsibility: args.responsibility,
        action: args.action,
        customerName: order.customerName,
        reference: order.reference,
        href: `/orders/${order.id}`,
        anchorDate: args.anchorDate ?? args.dueOn,
        initialDueOn: args.dueOn,
        dueOn: args.dueOn,
        scheduleKind: "fixed_deadline",
        evidenceCompletion: args.evidenceCompletion ?? null,
        completionReadiness: orderCompletionReadiness(
          order,
          args.milestone,
          requiredShipments,
        ),
        currentStageTiming: {
          ...stageTiming,
          basis: args.basis,
          basisOn: args.anchorDate ?? args.dueOn,
        },
      }),
    );
  };

  const completionForMilestone = (milestone: ReminderWorkMilestone) =>
    orderMilestoneCompletion(order, ctx, episodeKey, milestone, requiredShipments)
      .completion;
  const depositDefinition = (milestone: ReminderWorkMilestone) =>
    DEPOSIT_MILESTONES.find((definition) => definition.milestone === milestone)!;
  const pushShippingHandoverTask = (args: {
    dueOn: SgDate;
    basis: ReminderWorkCurrentStageTimingBasis;
  }) => {
    const handoverCompletion = completionForMilestone("shipping_handover");
    const handoverPostLaunch = completionIsPostLaunch(
      handoverCompletion,
      firstActivationTime,
    );
    if (handoverCompletion.status !== "completed" || handoverPostLaunch) {
      const definition = depositDefinition("shipping_handover");
      pushTask({
        milestone: definition.milestone,
        responsibility: definition.responsibility,
        action: definition.action,
        dueOn: args.dueOn,
        basis: args.basis,
        evidenceCompletion:
          handoverCompletion.status === "completed" ? handoverCompletion : null,
      });
    }
  };

  if (order.currentStatus === "deposit_received" || order.currentStatus === "po_ready") {
    const poCompletion = completionForMilestone("deposit_po_handover");
    const statusEnteredBeforeActivation =
      order.currentStatusEnteredAt !== null &&
      order.currentStatusEnteredAt !== undefined &&
      timeOf(order.currentStatusEnteredAt) < firstActivationTime;
    const poGrandfathered =
      order.currentStatus === "po_ready" &&
      statusEnteredBeforeActivation &&
      (order.prelaunchPoFilesComplete ?? order.currentPoFilesComplete);
    const poPostLaunch = completionIsPostLaunch(poCompletion, firstActivationTime);

    if (!poGrandfathered && poCompletion.status !== "completed") {
      const definition = depositDefinition("deposit_po_handover");
      pushTask({
        milestone: definition.milestone,
        responsibility: definition.responsibility,
        action: definition.action,
        dueOn: stageTiming.basisOn,
        basis: stageTiming.basis,
      });
    } else {
      if (poPostLaunch) {
        const definition = depositDefinition("deposit_po_handover");
        pushTask({
          milestone: definition.milestone,
          responsibility: definition.responsibility,
          action: definition.action,
          dueOn: stageTiming.basisOn,
          basis: stageTiming.basis,
          evidenceCompletion: poCompletion,
        });
      }

      const vendorCompletion = completionForMilestone("vendor_send");
      const vendorPostLaunch = completionIsPostLaunch(
        vendorCompletion,
        firstActivationTime,
      );
      const vendorBasisOn =
        poPostLaunch && poCompletion.status === "completed" && poCompletion.at !== null
          ? laterSgDate(stageTiming.basisOn, sgDateOf(poCompletion.at))
          : stageTiming.basisOn;
      const vendorBasis: ReminderWorkCurrentStageTimingBasis = poPostLaunch
        ? "evidence_progression"
        : stageTiming.basis;
      if (vendorCompletion.status !== "completed" || vendorPostLaunch) {
        const definition = depositDefinition("vendor_send");
        pushTask({
          milestone: definition.milestone,
          responsibility: definition.responsibility,
          action: definition.action,
          dueOn: vendorBasisOn,
          basis: vendorBasis,
          evidenceCompletion:
            vendorCompletion.status === "completed" ? vendorCompletion : null,
        });
      }
    }
  } else if (order.currentStatus === "sent_to_vendor") {
    const vendorCheckCompletion = completionForMilestone("vendor_check");
    const vendorCheckPostLaunch = completionIsPostLaunch(
      vendorCheckCompletion,
      firstActivationTime,
    );
    if (vendorCheckCompletion.status !== "completed" || vendorCheckPostLaunch) {
      const definition = depositDefinition("vendor_check");
      pushTask({
        milestone: definition.milestone,
        responsibility: definition.responsibility,
        action: definition.action,
        dueOn: stageTiming.basisOn,
        basis: stageTiming.basis,
        evidenceCompletion:
          vendorCheckCompletion.status === "completed" ? vendorCheckCompletion : null,
      });
    }
  } else if (order.currentStatus === "sent_logistic") {
    const arrangementCompletion = completionForMilestone("shipping_arrangement");
    const arrangementPostLaunch = completionIsPostLaunch(
      arrangementCompletion,
      firstActivationTime,
    );
    if (arrangementCompletion.status !== "completed") {
      const definition = depositDefinition("shipping_arrangement");
      pushTask({
        milestone: definition.milestone,
        responsibility: definition.responsibility,
        action: definition.action,
        dueOn: stageTiming.basisOn,
        basis: stageTiming.basis,
      });
    } else {
      if (arrangementPostLaunch) {
        const definition = depositDefinition("shipping_arrangement");
        pushTask({
          milestone: definition.milestone,
          responsibility: definition.responsibility,
          action: definition.action,
          dueOn: stageTiming.basisOn,
          basis: stageTiming.basis,
          evidenceCompletion: arrangementCompletion,
        });
      }
      const handoverBasisOn =
        arrangementPostLaunch &&
        arrangementCompletion.status === "completed" &&
        arrangementCompletion.at !== null
          ? laterSgDate(stageTiming.basisOn, sgDateOf(arrangementCompletion.at))
          : stageTiming.basisOn;
      const handoverBasis: ReminderWorkCurrentStageTimingBasis = arrangementPostLaunch
        ? "evidence_progression"
        : stageTiming.basis;
      pushShippingHandoverTask({ dueOn: handoverBasisOn, basis: handoverBasis });
    }
  } else if (order.currentStatus === "shipping_sg" && requiredShipments.length > 0) {
    const arrivals = requiredShipments
      .map((shipment) => shipment.arrivedCheckedAt)
      .filter((at): at is Date | string => at !== null);
    const allArrived = arrivals.length === requiredShipments.length;
    const lastArrival = allArrived ? latestMoment(arrivals) : null;
    const evidence = allArrived && lastArrival ? sourceCompletion(lastArrival) : null;
    const key = orderTaskKey(order, episodeKey, "arrival_inspection");
    const state = ctx.taskStateByKey.get(reminderWorkStateKeyOf(key));
    const arrivalCompletion = completionFor(state, evidence);
    const arrivalPostLaunch = completionIsPostLaunch(
      arrivalCompletion,
      firstActivationTime,
    );
    if (arrivalCompletion.status !== "completed" || arrivalPostLaunch) {
      pushTask({
        milestone: "arrival_inspection",
        responsibility: "logistics",
        action: "Check arrival and inspect",
        dueOn: stageTiming.basisOn,
        basis: stageTiming.basis,
        evidenceCompletion:
          arrivalCompletion.status === "completed" ? arrivalCompletion : null,
      });
    }
  }

  const shippingSgEnteredAt =
    order.shippingSgEnteredAt !== undefined
      ? order.shippingSgEnteredAt
      : order.currentStatus === "shipping_sg"
        ? (order.currentStatusEnteredAt ?? null)
        : null;
  const carriesShippingHandover =
    (order.currentStatus === "shipping_sg" ||
      order.currentStatus === "delivered_checked" ||
      order.currentStatus === "fulfilment") &&
    !installationAlreadyCompleted(order) &&
    shippingSgEnteredAt !== null &&
    timeOf(shippingSgEnteredAt) >= firstActivationTime;
  if (carriesShippingHandover) {
    const arrangementCompletion = completionForMilestone("shipping_arrangement");
    const postLaunchArrangementAt =
      arrangementCompletion.status === "completed" &&
      arrangementCompletion.at !== null &&
      timeOf(arrangementCompletion.at) >= firstActivationTime
        ? arrangementCompletion.at
        : null;
    pushShippingHandoverTask({
      dueOn: postLaunchArrangementAt
        ? sgDateOf(postLaunchArrangementAt)
        : sgDateOf(shippingSgEnteredAt),
      basis: postLaunchArrangementAt ? "evidence_progression" : "genuine_status_entry",
    });
  }

  if (
    requiredShipments.length > 0 &&
    !installationAlreadyCompleted(order) &&
    requiredShipments.every((shipment) => shipment.actualDepartedOn !== null)
  ) {
    const departures = requiredShipments
      .map((shipment) => shipment.actualDepartedOn)
      .filter((date): date is SgDate => date !== null)
      .sort();
    const lastDeparture = departures[departures.length - 1];
    const dueOn = addDays(lastDeparture, 4);
    const key = orderTaskKey(order, episodeKey, "installation_booking");
    const state = ctx.taskStateByKey.get(reminderWorkStateKeyOf(key));
    const activeBookingAt = order.activeInstallationBookingAt ?? null;
    const activeBookingPostLaunch =
      activeBookingAt !== null && timeOf(activeBookingAt) >= firstActivationTime;
    const installationCompletion = completionFor(
      state,
      activeBookingPostLaunch && activeBookingAt !== null
        ? sourceCompletion(activeBookingAt)
        : null,
    );
    const installationPostLaunch = completionIsPostLaunch(
      installationCompletion,
      firstActivationTime,
    );
    const shouldEmit = activeBookingAt
      ? installationCompletion.status === "completed" && installationPostLaunch
      : installationCompletion.status !== "completed" || installationPostLaunch;
    if (shouldEmit) {
      pushTask({
        milestone: "installation_booking",
        responsibility: "installation",
        action: "Arrange installation",
        dueOn,
        anchorDate: lastDeparture,
        basis: "actual_event",
        evidenceCompletion:
          installationCompletion.status === "completed" ? installationCompletion : null,
      });
    }
  }

  if (
    order.currentStatus === "installation_completed" &&
    order.installationCompletedAt &&
    (order.outstandingCents === null ||
      order.outstandingCents === undefined ||
      order.outstandingCents > 0)
  ) {
    const installedOn = sgDateOf(order.installationCompletedAt);
    pushTask({
      milestone: "final_collection",
      responsibility: "final_collection",
      action: "Review outstanding balance",
      dueOn: installedOn,
      basis: "actual_event",
    });
  }

  return tasks;
}

function generateOrderWork(
  order: ReminderWorkOrderInput,
  ctx: GenerationContext,
  dataQuality: ReminderWorkDataQualityFlag[],
): ReminderWorkTask[] {
  if (order.stage !== "order" || order.isDraft) return [];
  if (order.currentStatus === "completed") return [];

  const tasks: ReminderWorkTask[] = [];
  const requiredShipments = order.shipments.filter((shipment) => shipment.required);
  const episodeKey = orderEpisodeKey(order);
  if (isHistoricalOrderAtLaunch(order, ctx)) {
    return generateHistoricalOrderWork(
      order,
      ctx,
      dataQuality,
      requiredShipments,
      episodeKey,
    );
  }
  addOrderDataQuality(order, requiredShipments, dataQuality);

  if (order.deposit?.actualReceivedOn) {
    const depositDate = order.deposit.actualReceivedOn;
    for (const definition of DEPOSIT_MILESTONES) {
      if (!ctx.enabled.has(definition.milestone)) continue;
      const dueOn = addDays(depositDate, definition.offsetDays);
      const key: ReminderWorkTaskKey = {
        entityKind: "order",
        entityId: order.id,
        episodeKey,
        milestone: definition.milestone,
      };
      tasks.push(
        buildTask({
          ctx,
          key,
          stage: "post_sales",
          responsibility: definition.responsibility,
          action: definition.action,
          customerName: order.customerName,
          reference: order.reference,
          href: `/orders/${order.id}`,
          anchorDate: depositDate,
          initialDueOn: dueOn,
          dueOn,
          scheduleKind: "fixed_deadline",
          evidenceCompletion: orderEvidenceCompletion(
            order,
            definition.milestone,
            requiredShipments,
          ),
          completionReadiness: orderCompletionReadiness(
            order,
            definition.milestone,
            requiredShipments,
          ),
        }),
      );
    }
  }

  if (ctx.enabled.has("arrival_inspection") && requiredShipments.length > 0) {
    const departureDates = requiredShipments
      .map((shipment) => shipment.actualDepartedOn)
      .filter((date): date is SgDate => date !== null)
      .sort();
    if (departureDates.length > 0) {
      const firstDeparture = departureDates[0];
      const arrivals = requiredShipments
        .map((shipment) => shipment.arrivedCheckedAt)
        .filter((at): at is Date | string => at !== null);
      const allArrived = arrivals.length === requiredShipments.length;
      const lastArrival = allArrived ? latestMoment(arrivals) : null;
      const key: ReminderWorkTaskKey = {
        entityKind: "order",
        entityId: order.id,
        episodeKey,
        milestone: "arrival_inspection",
      };
      tasks.push(
        buildTask({
          ctx,
          key,
          stage: "post_sales",
          responsibility: "logistics",
          action: "Check arrival and inspect",
          customerName: order.customerName,
          reference: order.reference,
          href: `/orders/${order.id}`,
          anchorDate: firstDeparture,
          initialDueOn: firstDeparture,
          dueOn: firstDeparture,
          scheduleKind: "fixed_deadline",
          evidenceCompletion:
            allArrived && lastArrival ? sourceCompletion(lastArrival) : null,
        }),
      );
    }
  }

  if (
    ctx.enabled.has("installation_booking") &&
    requiredShipments.length > 0 &&
    !installationAlreadyCompleted(order) &&
    requiredShipments.every((shipment) => shipment.actualDepartedOn !== null)
  ) {
    const departures = requiredShipments
      .map((shipment) => shipment.actualDepartedOn)
      .filter((date): date is SgDate => date !== null)
      .sort();
    const lastDeparture = departures[departures.length - 1];
    const dueOn = addDays(lastDeparture, 4);
    const key: ReminderWorkTaskKey = {
      entityKind: "order",
      entityId: order.id,
      episodeKey,
      milestone: "installation_booking",
    };
    tasks.push(
      buildTask({
        ctx,
        key,
        stage: "post_sales",
        responsibility: "installation",
        action: "Arrange installation",
        customerName: order.customerName,
        reference: order.reference,
        href: `/orders/${order.id}`,
        anchorDate: lastDeparture,
        initialDueOn: dueOn,
        dueOn,
        scheduleKind: "fixed_deadline",
        evidenceCompletion: order.activeInstallationBookingAt
          ? sourceCompletion(order.activeInstallationBookingAt)
          : null,
      }),
    );
  }

  if (ctx.enabled.has("final_collection") && order.installationCompletedAt) {
    const installedOn = sgDateOf(order.installationCompletedAt);
    const paidInFull = order.outstandingCents !== null &&
      order.outstandingCents !== undefined &&
      order.outstandingCents <= 0;
    const key: ReminderWorkTaskKey = {
      entityKind: "order",
      entityId: order.id,
      episodeKey,
      milestone: "final_collection",
    };
    tasks.push(
      buildTask({
        ctx,
        key,
        stage: "post_sales",
        responsibility: "final_collection",
        action: "Review outstanding balance",
        customerName: order.customerName,
        reference: order.reference,
        href: `/orders/${order.id}`,
        anchorDate: installedOn,
        initialDueOn: installedOn,
        dueOn: installedOn,
        scheduleKind: "fixed_deadline",
        evidenceCompletion: paidInFull ? sourceCompletion(null) : null,
      }),
    );
  }

  return applyOrderBlockers(tasks);
}

/** Deterministic urgency ordering for every generated work list. */
export function sortReminderWorkTasks<T extends ReminderWorkTask>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      GROUP_RANK[a.group] - GROUP_RANK[b.group] ||
      a.dueOn.localeCompare(b.dueOn) ||
      a.initialDueOn.localeCompare(b.initialDueOn) ||
      a.reference.localeCompare(b.reference) ||
      a.stateKey.localeCompare(b.stateKey),
  );
}

/**
 * Derive all replacement work from loader-shaped inputs. This function is pure:
 * no status row is treated as evidence, dates are Singapore calendar dates, and
 * fixed post-sales deadlines never shift when intermediate statuses advance.
 */
export function generateReminderWork(
  input: ReminderWorkGenerationInput,
): ReminderWorkGenerationResult {
  if (!input.pilotEnabled) return { tasks: [], dataQuality: [] };
  const taskStateByKey = new Map(
    (input.taskStates ?? []).map((state) => [reminderWorkStateKeyOf(state), state]),
  );
  const ctx: GenerationContext = {
    today: input.today,
    launch: input.launch,
    enabled: new Set(input.enabledMilestones),
    coverage: input.coverage,
    streamStates: input.streamStates ?? [],
    taskStateByKey,
  };
  const tasks: ReminderWorkTask[] = [];
  const dataQuality: ReminderWorkDataQualityFlag[] = [];
  for (const lead of input.leads ?? []) {
    tasks.push(...generateLeadWork(lead, ctx));
  }
  for (const order of input.orders ?? []) {
    tasks.push(...generateOrderWork(order, ctx, dataQuality));
  }
  return { tasks: sortReminderWorkTasks(tasks), dataQuality };
}

/**
 * Visibility is responsibility-based: a viewer sees work they own or work whose
 * responsibility they actively cover. In particular, ops users with no lead
 * coverage cannot see shared lead work merely because it is unassigned.
 */
export function isReminderWorkTaskRelevantToViewer(
  task: ReminderWorkTask,
  viewerProfileId: string | null | undefined,
): boolean {
  if (!viewerProfileId) return true;
  return (
    task.assignment.assigneeProfileId === viewerProfileId ||
    task.assignment.eligibleProfileIds.includes(viewerProfileId)
  );
}

export function filterReminderWorkTasks(
  tasks: readonly ReminderWorkTask[],
  filter: ReminderWorkTaskFilter = {},
): ReminderWorkTask[] {
  return tasks.filter((task) => {
    if (filter.stage && filter.stage !== "all" && task.stage !== filter.stage) {
      return false;
    }
    if (filter.includeCompleted !== true && task.completion.status !== "open") {
      return false;
    }
    if (
      filter.viewerProfileId &&
      !isReminderWorkTaskRelevantToViewer(task, filter.viewerProfileId)
    ) {
      return false;
    }
    switch (filter.ownership ?? "all") {
      case "all":
        return true;
      case "mine":
        return task.assignment.assigneeProfileId === filter.viewerProfileId;
      case "unassigned":
        return task.assignment.assigneeProfileId === null;
      case "assignee":
        return task.assignment.assigneeProfileId === filter.assigneeProfileId;
    }
  });
}

/**
 * Daily read/escalation view. A receipt clears only its own Singapore date, so
 * an open due task becomes unread again tomorrow. Escalation is different: it
 * is one recipient-owned episode that starts on overdue day three and remains
 * pending until the recipient reads on or after that date. This carries the
 * escalation forward if the recipient is absent on day three, while any
 * recipient receipt suppresses later repeats. Daily ownership alerts remain
 * user-specific and distinct from the recipient's escalation receipt.
 */
export function deriveReminderWorkAlert(args: {
  task: ReminderWorkTask;
  today: SgDate;
  viewerProfileId?: string | null;
  reads?: readonly ReminderWorkReadInput[];
  escalationRecipientProfileId?: string | null;
}): ReminderWorkAlertView {
  const relevantToViewer = isReminderWorkTaskRelevantToViewer(
    args.task,
    args.viewerProfileId,
  );
  const ownershipRelevantToViewer = Boolean(
    args.viewerProfileId &&
      (args.task.assignment.assigneeProfileId === args.viewerProfileId ||
        (args.task.assignment.assigneeProfileId === null &&
          args.task.assignment.eligibleProfileIds.includes(args.viewerProfileId))),
  );
  const readToday = args.viewerProfileId
    ? (args.reads ?? []).some(
        (read) =>
          read.stateKey === args.task.stateKey &&
          read.userId === args.viewerProfileId &&
          read.readOn === args.today,
      )
    : false;
  const recipientHasReadEscalation = Boolean(
    args.escalationRecipientProfileId &&
      (args.reads ?? []).some(
        (read) =>
          read.stateKey === args.task.stateKey &&
          read.userId === args.escalationRecipientProfileId &&
          read.readOn >= args.task.escalatesOn,
      ),
  );
  const escalationVisible =
    args.task.completion.status === "open" &&
    args.task.escalated &&
    Boolean(args.escalationRecipientProfileId) &&
    !recipientHasReadEscalation;
  return {
    stateKey: args.task.stateKey,
    relevantToViewer,
    ownershipRelevantToViewer,
    unreadDue:
      ownershipRelevantToViewer &&
      args.task.completion.status === "open" &&
      args.task.isDue &&
      !readToday,
    escalationVisible,
    escalationRelevantToViewer:
      escalationVisible &&
      Boolean(args.viewerProfileId) &&
      args.viewerProfileId === args.escalationRecipientProfileId,
    readOn: readToday ? args.today : null,
  };
}

export function evaluateReminderWorkClaim(args: {
  task: ReminderWorkTask;
  profileId: string;
  expectedVersion: number;
}): ReminderWorkClaimEvaluation {
  const assignment = args.task.assignment;
  const failure = {
    currentAssigneeProfileId: assignment.assigneeProfileId,
    currentVersion: assignment.ownershipVersion,
  };
  if (args.task.completion.status !== "open") {
    return { status: "not_open", ...failure };
  }
  if (!assignment.eligibleProfileIds.includes(args.profileId)) {
    return { status: "not_eligible", ...failure };
  }
  if (args.expectedVersion !== assignment.ownershipVersion) {
    return { status: "conflict", ...failure };
  }
  if (assignment.assigneeProfileId === args.profileId) {
    return { status: "already_claimed", nextVersion: assignment.ownershipVersion };
  }
  if (assignment.assigneeProfileId !== null) {
    return { status: "conflict", ...failure };
  }
  return { status: "claim", nextVersion: assignment.ownershipVersion + 1 };
}

export function evaluateReminderWorkAssignment(args: {
  task: ReminderWorkTask;
  /** Null explicitly returns the task to the shared queue. */
  assigneeProfileId: string | null;
  expectedVersion: number;
}): ReminderWorkAssignmentEvaluation {
  const assignment = args.task.assignment;
  const failure = {
    currentAssigneeProfileId: assignment.assigneeProfileId,
    currentVersion: assignment.ownershipVersion,
  };
  if (args.task.completion.status !== "open") {
    return { status: "not_open", ...failure };
  }
  if (args.expectedVersion !== assignment.ownershipVersion) {
    return { status: "conflict", ...failure };
  }
  if (
    args.assigneeProfileId !== null &&
    !assignment.eligibleProfileIds.includes(args.assigneeProfileId)
  ) {
    return { status: "not_eligible", ...failure };
  }
  if (assignment.assigneeProfileId === args.assigneeProfileId) {
    return { status: "no_op", nextVersion: assignment.ownershipVersion };
  }
  return {
    status: args.assigneeProfileId === null ? "share" : "assign",
    nextVersion: assignment.ownershipVersion + 1,
  };
}
