import type { AppointmentStatus, UserRole } from "@/lib/db/schema";
import type {
  ActionRequired,
  FunnelStage,
  LeadOutcome,
} from "@/lib/leads/funnel-types";
import type { SgDate } from "@/lib/leads/sg-date";
import type { ShipmentCategory } from "@/lib/logistics/shipments";

import type { ReminderRuleKey } from "./rules";

// Contracts for the opt-in reminder-work engine. These mirror the additive
// reminder_work_* migration enums by hand for this isolated foundation; after
// codegen the loaders can narrow database rows into these same shapes without
// changing the pure engine or its tests.

export const REMINDER_WORK_STAGES = [
  "pre_appointment",
  "post_appointment",
  "post_sales",
] as const;
export type ReminderWorkStage = (typeof REMINDER_WORK_STAGES)[number];

export const REMINDER_WORK_RESPONSIBILITIES = [
  "lead_intake",
  "consultation_sales",
  "vendor_management",
  "logistics",
  "installation",
  "final_collection",
] as const;
export type ReminderWorkResponsibility =
  (typeof REMINDER_WORK_RESPONSIBILITIES)[number];

export const REMINDER_WORK_ENTITY_KINDS = [
  "lead",
  "appointment",
  "order",
] as const;
export type ReminderWorkEntityKind =
  (typeof REMINDER_WORK_ENTITY_KINDS)[number];

export const REMINDER_WORK_MILESTONES = [
  "lead_scheduled_action",
  "appointment_prepare",
  "appointment_followup",
  "deposit_po_handover",
  "vendor_send",
  "vendor_check",
  "shipping_arrangement",
  "shipping_handover",
  "arrival_inspection",
  "installation_booking",
  "final_collection",
] as const;
export type ReminderWorkMilestone =
  (typeof REMINDER_WORK_MILESTONES)[number];

export type ReminderWorkAssignmentMode = "auto" | "manual" | "shared";

export type ReminderWorkTaskKey = {
  entityKind: ReminderWorkEntityKind;
  entityId: string;
  episodeKey: string;
  milestone: ReminderWorkMilestone;
};

export type ReminderWorkStreamKey = Omit<ReminderWorkTaskKey, "milestone"> & {
  responsibility: ReminderWorkResponsibility;
};

export type ReminderWorkCoverageInput = {
  profileId: string;
  responsibility: ReminderWorkResponsibility;
  /** Inactive rows may be passed while loaders transition; they never route. */
  active?: boolean;
};

export type ReminderWorkStreamStateInput = ReminderWorkStreamKey & {
  assignmentMode: ReminderWorkAssignmentMode;
  assigneeProfileId: string | null;
  ownershipVersion: number;
};

export type ReminderWorkManualCompletionInput = {
  at: string;
  byProfileId: string;
  note: string | null;
};

export type ReminderWorkTaskStateInput = ReminderWorkTaskKey & {
  responsibility: ReminderWorkResponsibility;
  assignmentMode: ReminderWorkAssignmentMode;
  assigneeProfileId: string | null;
  ownershipVersion: number;
  manualCompletion: ReminderWorkManualCompletionInput | null;
};

export type ReminderWorkAppointmentInput = {
  id: string;
  cycle: number | null;
  status: AppointmentStatus;
  scheduledAt: Date | string;
  /** Attendance confirmation time when status is completed, if the loader has it. */
  completedAt?: Date | string | null;
};

export type ReminderWorkFollowupCompletionInput = {
  at: Date | string;
  actorProfileId?: string | null;
};

export type ReminderWorkLeadInput = {
  id: string;
  cycle: number;
  customerName: string;
  reference: string;
  funnelStage: FunnelStage;
  lastOutcome: LeadOutcome | null;
  nextActionDate: SgDate | null;
  isArchived?: boolean | null;
  /** True once any current-cycle order has an actual deposit episode. */
  hasDepositOrder?: boolean;
  appointments: ReminderWorkAppointmentInput[];
  /** Logs for the latest attended current-cycle appointment only; older visits reset the sequence. */
  followupCompletions?: ReminderWorkFollowupCompletionInput[];
};

export type ReminderWorkDepositInput = {
  /** Stable active deposit episode, normally the first deposit status event id. */
  episodeKey: string;
  /** Explicit operator-captured receipt date. Null is a data-quality gap. */
  actualReceivedOn: SgDate | null;
  episodeStartedAt?: Date | string | null;
};

export type ReminderWorkOrderEvidenceInput = {
  poHandoverAt?: Date | string | null;
  /** Only the explicit human vendor-send confirmation; never an inferred status. */
  manualVendorSendAt?: Date | string | null;
  vendorCheckAt?: Date | string | null;
  shippingArrangementAt?: Date | string | null;
  shippingHandoverAt?: Date | string | null;
};

export type ReminderWorkShipmentInput = {
  category: ShipmentCategory;
  /** Loader passes !not_needed. Not-needed shipments never affect deadlines. */
  required: boolean;
  /** Loader evaluates the existing exact shipment-number requirements. */
  hasRequiredDetails: boolean;
  /** Explicit actual overseas departure, not freight-entry or status time. */
  actualDepartedOn: SgDate | null;
  arrivedCheckedAt: Date | string | null;
};

export type ReminderWorkOrderInput = {
  id: string;
  customerName: string;
  reference: string;
  stage: "quote" | "order" | "declined";
  isDraft: boolean;
  currentStatus: string;
  currentStatusEnteredAt?: Date | string | null;
  /** Latest genuine shipping_sg entry in the active deposit episode, including when the order has since advanced. */
  shippingSgEnteredAt?: Date | string | null;
  deposit: ReminderWorkDepositInput | null;
  currentPoFilesComplete: boolean;
  prelaunchPoFilesComplete?: boolean;
  evidence: ReminderWorkOrderEvidenceInput;
  shipments: ReminderWorkShipmentInput[];
  activeInstallationBookingAt?: Date | string | null;
  /** Human confirmation time for installation completion, when known. */
  installationCompletedAt?: Date | string | null;
  /** Null means the money loader could not establish the outstanding balance. */
  outstandingCents?: number | null;
};

export type ReminderWorkCompletion =
  | { status: "open" }
  | {
      status: "completed";
      source: "source_evidence" | "manual";
      at: string | null;
      actorProfileId: string | null;
    };

export type ReminderWorkAssignmentSource =
  | "task_override"
  | "stream"
  | "auto_single_coverage"
  | "shared_unclaimed"
  | "staffing_gap";

export type ReminderWorkAssignment = {
  assigneeProfileId: string | null;
  source: ReminderWorkAssignmentSource;
  /** True when claiming also routes this order episode's unclaimed same-responsibility stream to the claimant. */
  claimInheritsOrderStream: boolean;
  eligibleProfileIds: string[];
  staffingGap: boolean;
  /** Task-row optimistic-concurrency token; zero until the row is materialised. */
  ownershipVersion: number;
  /** Stream-row token, exposed for claims and handovers that affect sibling/future tasks. */
  streamOwnershipVersion: number;
};

export type ReminderWorkHandoverDestination = {
  responsibility: ReminderWorkResponsibility;
  /** Receiving stream token, zero until that stream row is materialised. */
  streamOwnershipVersion: number;
};

export type ReminderWorkActivationBasis =
  | "recorded_activation"
  | "preview_hypothetical"
  | "unaudited_enabled_fallback";

export type ReminderWorkActivationAnchor = {
  firstActivationAt: string;
  firstActivationOn: SgDate;
  historicalConsultationCutoffOn: SgDate;
  basis: ReminderWorkActivationBasis;
};

export type ReminderWorkCurrentStageTimingBasis =
  | "first_activation"
  | "genuine_status_entry"
  | "evidence_progression"
  | "actual_event";

export type ReminderWorkCurrentStageTiming = {
  operationalStatus: string;
  statusEnteredAt: string | null;
  statusEnteredOn: SgDate | null;
  inheritedAtLaunch: boolean;
  basis: ReminderWorkCurrentStageTimingBasis;
  basisOn: SgDate;
};

export type ReminderWorkBlocker = {
  stateKey: string;
  milestone: ReminderWorkMilestone;
  reason: string;
};

export type ReminderWorkCompletionActionKind =
  | "log_followup"
  | "record_po_handover"
  | "record_vendor_check"
  | "record_shipping_arrangement"
  | "record_shipping_handover";

export type ReminderWorkCompletionRequirement = {
  key: string;
  label: string;
  met: boolean;
};

/**
 * Server-derived capability for the one explicit completion action a task may
 * expose. Tasks whose completion belongs to the operational source of truth
 * have a null action and remain open links rather than manual checkboxes.
 */
export type ReminderWorkCompletionReadiness = {
  action: ReminderWorkCompletionActionKind | null;
  ready: boolean;
  requirements: ReminderWorkCompletionRequirement[];
  /** Responsibility receiving a handover completion, when the action has one. */
  handoverResponsibility: ReminderWorkResponsibility | null;
};

export type ReminderWorkTask = ReminderWorkTaskKey & {
  stateKey: string;
  stage: ReminderWorkStage;
  responsibility: ReminderWorkResponsibility;
  action: string;
  customerName: string;
  reference: string;
  href: string;
  anchorDate: SgDate;
  /** First deadline in this episode, retained for timeline/audit context. */
  initialDueOn: SgDate;
  /** Current operative deadline. Fixed post-sales deadlines never move. */
  dueOn: SgDate;
  schedule: {
    kind: "fixed_deadline" | "appointment_alerts" | "followup_checkpoint";
    checkpointDates: SgDate[];
  };
  elapsedDays: number;
  overdueDays: number;
  isDue: boolean;
  group: "overdue" | "today" | "upcoming";
  /** First Singapore date on which the once-only escalation is visible. */
  escalatesOn: SgDate;
  escalated: boolean;
  completion: ReminderWorkCompletion;
  completionReadiness: ReminderWorkCompletionReadiness;
  /** Receiving stream token for cross-responsibility handovers, even before the next task exists. */
  handoverDestination?: ReminderWorkHandoverDestination | null;
  currentStageTiming?: ReminderWorkCurrentStageTiming;
  assignment: ReminderWorkAssignment;
  blockedBy: ReminderWorkBlocker[];
};

export type ReminderWorkDataQualityFlag = {
  kind: "missing_actual_deposit_date" | "missing_actual_departure_date";
  entityKind: "order";
  entityId: string;
  reference: string;
  shipmentCategory?: ShipmentCategory;
  message: string;
};

export type ReminderWorkGenerationInput = {
  today: SgDate;
  /** Master pilot switch. False returns no replacement work and leaves legacy alone. */
  pilotEnabled: boolean;
  launch?: ReminderWorkActivationAnchor;
  enabledMilestones: readonly ReminderWorkMilestone[];
  coverage: readonly ReminderWorkCoverageInput[];
  streamStates?: readonly ReminderWorkStreamStateInput[];
  taskStates?: readonly ReminderWorkTaskStateInput[];
  leads?: readonly ReminderWorkLeadInput[];
  orders?: readonly ReminderWorkOrderInput[];
};

export type ReminderWorkGenerationResult = {
  tasks: ReminderWorkTask[];
  dataQuality: ReminderWorkDataQualityFlag[];
};

export type ReminderWorkTaskFilter = {
  stage?: ReminderWorkStage | "all";
  ownership?: "all" | "mine" | "unassigned" | "assignee";
  viewerProfileId?: string;
  assigneeProfileId?: string;
  includeCompleted?: boolean;
};

export type ReminderWorkReadInput = {
  stateKey: string;
  userId: string;
  /** Singapore date of the daily alert this receipt clears. */
  readOn: SgDate;
};

export type ReminderWorkAlertView = {
  stateKey: string;
  /** Whether the viewer may see the task in their work list. */
  relevantToViewer: boolean;
  /** Whether the viewer is the assignee, or eligible for the unassigned shared task. */
  ownershipRelevantToViewer: boolean;
  unreadDue: boolean;
  escalationVisible: boolean;
  escalationRelevantToViewer: boolean;
  readOn: SgDate | null;
};

export type ReminderWorkSettingsView = {
  pilotEnabled: boolean;
  escalationRecipientProfileId: string | null;
  /** Optimistic-concurrency token for settings writes. */
  version: number;
};

export type ReminderWorkMilestoneDefinition = {
  milestone: ReminderWorkMilestone;
  stage: ReminderWorkStage;
  responsibility: ReminderWorkResponsibility | null;
  label: string;
  description: string;
  offsetDays: number | null;
  replacementEnabled: boolean;
  legacyRuleKey: ReminderRuleKey | null;
  sortPosition: number;
};

export type ReminderWorkDirectoryEntry = {
  profileId: string;
  fullName: string | null;
  role: UserRole;
  responsibilities: ReminderWorkResponsibility[];
};

export type ReminderWorkLoadedTask = ReminderWorkTask & {
  alert: ReminderWorkAlertView;
};

export type ReminderWorkDepositDateTarget = {
  kind: "deposit";
  /** Stable correction target even before an explicit date row exists. */
  targetKey: string;
  orderId: string;
  reference: string;
  episodeKey: string;
  orderPaymentId: string | null;
  /** Existing explicit date row id; null means correction creates it. */
  recordId: string | null;
  /** Existing row's optimistic correction token; null when the row does not exist. */
  updatedAt: string | null;
  actualReceivedOn: SgDate | null;
  historicalAtLaunch?: boolean;
};

export type ReminderWorkShipmentDepartureDateTarget = {
  kind: "shipment_departure";
  /** Stable correction target even before an explicit departure row exists. */
  targetKey: string;
  orderId: string;
  reference: string;
  category: ShipmentCategory;
  /** Existing explicit departure row id; null means correction creates it. */
  recordId: string | null;
  /** Existing row's optimistic correction token; null when the row does not exist. */
  updatedAt: string | null;
  actualDepartedOn: SgDate | null;
  historicalAtLaunch?: boolean;
  orderStatus?: string;
  hasActiveInstallationBooking?: boolean;
};

export type ReminderWorkDateTarget =
  | ReminderWorkDepositDateTarget
  | ReminderWorkShipmentDepartureDateTarget;

/**
 * Serializable server read model for the opt-in queue. Payment ledger rows,
 * customer contact details and audit payloads are deliberately absent.
 */
export type ReminderWorkReadModel = {
  today: SgDate;
  generatedAt: string;
  pilotEnabled: boolean;
  /** True when an admin is previewing proposed work while the pilot remains off. */
  previewing: boolean;
  launch?: ReminderWorkActivationAnchor;
  settings: ReminderWorkSettingsView;
  milestones: ReminderWorkMilestoneDefinition[];
  directory: ReminderWorkDirectoryEntry[];
  tasks: ReminderWorkLoadedTask[];
  /** Unique open tasks alerting this viewer through either daily ownership or escalation. */
  unreadDueCount: number;
  dataQuality: ReminderWorkDataQualityFlag[];
  dateTargets: ReminderWorkDateTarget[];
};

export type ReminderWorkClaimEvaluation =
  | { status: "claim"; nextVersion: number }
  | { status: "already_claimed"; nextVersion: number }
  | {
      status: "conflict" | "not_eligible" | "not_open";
      currentAssigneeProfileId: string | null;
      currentVersion: number;
    };

export type ReminderWorkAssignmentEvaluation =
  | { status: "assign" | "share"; nextVersion: number }
  | { status: "no_op"; nextVersion: number }
  | {
      status: "conflict" | "not_eligible" | "not_open";
      currentAssigneeProfileId: string | null;
      currentVersion: number;
    };

export type { ActionRequired };
