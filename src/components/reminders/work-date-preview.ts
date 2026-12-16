import { addDays, type SgDate } from "@/lib/leads/sg-date";
import { SHIPMENT_CATEGORY_LABELS } from "@/lib/logistics/shipments";
import type {
  ReminderWorkDateTarget,
  ReminderWorkLoadedTask,
  ReminderWorkMilestone,
  ReminderWorkMilestoneDefinition,
  ReminderWorkShipmentDepartureDateTarget,
} from "@/lib/reminders/work-types";

export type WorkDatePreviewRow = {
  milestone: ReminderWorkMilestone;
  label: string;
  currentDueOn: SgDate | null;
  nextDueOn: SgDate | null;
  state: "open" | "completed" | "unscheduled";
  changed: boolean;
  missingCurrent: string[];
  missingNext: string[];
};

const DEPOSIT_STEPS: ReadonlyArray<{
  milestone: ReminderWorkMilestone;
  offsetDays: number;
  label: string;
}> = [
  { milestone: "deposit_po_handover", offsetDays: 0, label: "Generate PO and hand over" },
  { milestone: "vendor_send", offsetDays: 1, label: "Send PO to vendor" },
  { milestone: "vendor_check", offsetDays: 7, label: "Check order status" },
  { milestone: "shipping_arrangement", offsetDays: 8, label: "Arrange shipping" },
  { milestone: "shipping_handover", offsetDays: 10, label: "Update shipping details and hand over" },
];

const SHIPMENT_STEPS: ReadonlyArray<{
  milestone: ReminderWorkMilestone;
  label: string;
}> = [
  { milestone: "arrival_inspection", label: "Check arrival and inspect" },
  { milestone: "installation_booking", label: "Arrange installation" },
];

function rowState(task: ReminderWorkLoadedTask | undefined): WorkDatePreviewRow["state"] {
  if (!task) return "unscheduled";
  return task.completion.status === "completed" ? "completed" : "open";
}

function taskFor(
  tasks: readonly ReminderWorkLoadedTask[],
  orderId: string,
  milestone: ReminderWorkMilestone,
) {
  return tasks.find(
    (task) =>
      task.entityKind === "order" &&
      task.entityId === orderId &&
      task.milestone === milestone,
  );
}

function finishRow(row: Omit<WorkDatePreviewRow, "changed">): WorkDatePreviewRow {
  return { ...row, changed: row.currentDueOn !== row.nextDueOn };
}

function shipmentTargetsFor(
  dateTargets: readonly ReminderWorkDateTarget[],
  orderId: string,
): ReminderWorkShipmentDepartureDateTarget[] {
  return dateTargets.filter(
    (target): target is ReminderWorkShipmentDepartureDateTarget =>
      target.kind === "shipment_departure" && target.orderId === orderId,
  );
}

function earliest(dates: readonly SgDate[]): SgDate | null {
  return dates.length ? [...dates].sort()[0] : null;
}

function latest(dates: readonly SgDate[]): SgDate | null {
  return dates.length ? [...dates].sort()[dates.length - 1] : null;
}

export function previewWorkDateCorrection({
  target,
  nextDate,
  tasks,
  dateTargets,
  milestones,
}: {
  target: ReminderWorkDateTarget;
  nextDate: SgDate;
  tasks: readonly ReminderWorkLoadedTask[];
  dateTargets: readonly ReminderWorkDateTarget[];
  milestones: readonly ReminderWorkMilestoneDefinition[];
}): WorkDatePreviewRow[] {
  const enabled = new Set(
    milestones
      .filter((milestone) => milestone.replacementEnabled)
      .map((milestone) => milestone.milestone),
  );

  if (target.kind === "deposit") {
    if (target.historicalAtLaunch) {
      return DEPOSIT_STEPS.filter((step) => enabled.has(step.milestone)).flatMap((step) => {
        const task = taskFor(tasks, target.orderId, step.milestone);
        if (!task) return [];
        return [
          finishRow({
            milestone: step.milestone,
            label: task.action,
            currentDueOn: task.dueOn,
            nextDueOn: task.dueOn,
            state: rowState(task),
            missingCurrent: [],
            missingNext: [],
          }),
        ];
      });
    }

    return DEPOSIT_STEPS.filter((step) => enabled.has(step.milestone)).map((step) => {
      const task = taskFor(tasks, target.orderId, step.milestone);
      const generatedCurrent = target.actualReceivedOn
        ? addDays(target.actualReceivedOn, step.offsetDays)
        : null;
      const generatedNext = addDays(nextDate, step.offsetDays);
      return finishRow({
        milestone: step.milestone,
        label: task?.action ?? step.label,
        currentDueOn: task?.dueOn ?? generatedCurrent,
        nextDueOn:
          task?.completion.status === "completed" ? task.dueOn : generatedNext,
        state: rowState(task),
        missingCurrent: target.actualReceivedOn ? [] : ["deposit receipt date"],
        missingNext: [],
      });
    });
  }

  const shipmentTargets = shipmentTargetsFor(dateTargets, target.orderId);
  const categories = shipmentTargets.map((shipment) => shipment.category);
  const currentDates = new Map(
    shipmentTargets.map((shipment) => [shipment.category, shipment.actualDepartedOn]),
  );
  const nextDates = new Map(currentDates);
  nextDates.set(target.category, nextDate);

  const currentDepartureValues = categories
    .map((category) => currentDates.get(category) ?? null)
    .filter((date): date is SgDate => date !== null);
  const nextDepartureValues = categories
    .map((category) => nextDates.get(category) ?? null)
    .filter((date): date is SgDate => date !== null);
  const missingDepartureCurrent = categories
    .filter((category) => !currentDates.get(category))
    .map((category) => SHIPMENT_CATEGORY_LABELS[category]);
  const missingDepartureNext = categories
    .filter((category) => !nextDates.get(category))
    .map((category) => SHIPMENT_CATEGORY_LABELS[category]);

  const currentEarliest = earliest(currentDepartureValues);
  const nextEarliest = earliest(nextDepartureValues);
  const currentLatest = missingDepartureCurrent.length === 0
    ? latest(currentDepartureValues)
    : null;
  const nextLatest = missingDepartureNext.length === 0
    ? latest(nextDepartureValues)
    : null;

  const historicalAtLaunch = target.historicalAtLaunch === true;
  const installationAlreadyHandled = shipmentTargets.some(
    (shipment) =>
      shipment.hasActiveInstallationBooking === true ||
      shipment.orderStatus === "installation_completed" ||
      shipment.orderStatus === "completed",
  );
  return SHIPMENT_STEPS.filter((step) => enabled.has(step.milestone)).flatMap((step) => {
    const task = taskFor(tasks, target.orderId, step.milestone);
    const installation = step.milestone === "installation_booking";
    if (installation && installationAlreadyHandled) return [];
    const generatedCurrent = installation
      ? currentLatest
        ? addDays(currentLatest, 4)
        : null
      : currentEarliest;
    const generatedNext = installation
      ? nextLatest
        ? addDays(nextLatest, 4)
        : null
      : nextEarliest;

    if (historicalAtLaunch && !installation && !task) return [];
    if (
      historicalAtLaunch &&
      installation &&
      !task &&
      taskFor(tasks, target.orderId, "final_collection")
    ) {
      return [];
    }

    const completed = task?.completion.status === "completed";
    const currentStageOnly = historicalAtLaunch && !installation;
    const currentDueOn = task?.dueOn ?? (currentStageOnly ? null : generatedCurrent);
    const nextDueOn = task?.completion.status === "completed"
      ? task.dueOn
      : currentStageOnly
        ? (task?.dueOn ?? null)
        : generatedNext;
    const missingCurrent = currentStageOnly
      ? []
      : installation
        ? missingDepartureCurrent
        : currentEarliest
          ? []
          : missingDepartureCurrent;
    const missingNext = completed || currentStageOnly
      ? []
      : installation
        ? missingDepartureNext
        : nextEarliest
          ? []
          : missingDepartureNext;

    return [
      finishRow({
        milestone: step.milestone,
        label: task?.action ?? step.label,
        currentDueOn,
        nextDueOn,
        state: rowState(task),
        missingCurrent,
        missingNext,
      }),
    ];
  });
}
