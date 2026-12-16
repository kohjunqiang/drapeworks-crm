"use client";

import type {
  ReminderWorkLoadedTask,
  ReminderWorkReadModel,
  ReminderWorkResponsibility,
  ReminderWorkStage,
} from "@/lib/reminders/work-types";

const STAGE_LABELS: Record<ReminderWorkStage, string> = {
  pre_appointment: "Pre-appointment",
  post_appointment: "Post-appointment",
  post_sales: "Post-sales",
};

const RESPONSIBILITY_LABELS: Record<ReminderWorkResponsibility, string> = {
  lead_intake: "Lead intake",
  consultation_sales: "Consultation & sales",
  vendor_management: "Vendor management",
  logistics: "Logistics",
  installation: "Installation",
  final_collection: "Final collection",
};

type OwnerWorkload = {
  key: string;
  name: string;
  overdue: number;
  today: number;
  upcoming: number;
};

function ownerWorkloads(
  openTasks: readonly ReminderWorkLoadedTask[],
  work: ReminderWorkReadModel,
): OwnerWorkload[] {
  const names = new Map(work.directory.map((entry) => [entry.profileId, entry.fullName]));
  const rows = new Map<string, OwnerWorkload>();

  for (const task of openTasks) {
    const key = task.assignment.assigneeProfileId ?? "unassigned";
    const existing = rows.get(key) ?? {
      key,
      name:
        key === "unassigned"
          ? "Unassigned / shared queue"
          : names.get(key) ?? "Unnamed team member",
      overdue: 0,
      today: 0,
      upcoming: 0,
    };
    existing[task.group] += 1;
    rows.set(key, existing);
  }

  return [...rows.values()].sort((a, b) => {
    if (a.key === "unassigned") return -1;
    if (b.key === "unassigned") return 1;
    return a.name.localeCompare(b.name);
  });
}

export function ReminderWorkAdminPreview({
  work,
  reviewRequired = false,
  reviewConfirmed = false,
  reviewDisabled = false,
  onReviewConfirmedChange,
}: {
  work: ReminderWorkReadModel;
  reviewRequired?: boolean;
  reviewConfirmed?: boolean;
  reviewDisabled?: boolean;
  onReviewConfirmedChange?: (confirmed: boolean) => void;
}) {
  const openTasks = work.tasks.filter((task) => task.completion.status === "open");
  const countFor = (stage: ReminderWorkStage) =>
    openTasks.filter((task) => task.stage === stage).length;
  const groupCount = (group: "overdue" | "today" | "upcoming") =>
    openTasks.filter((task) => task.group === group).length;
  const staffingGapCount = new Set(
    openTasks.filter((task) => task.assignment.staffingGap).map((task) => task.stateKey),
  ).size;
  const uncovered = new Set<ReminderWorkResponsibility>();
  for (const milestone of work.milestones) {
    if (!milestone.replacementEnabled || !milestone.responsibility) continue;
    const responsibility = milestone.responsibility;
    if (
      !work.directory.some((entry) =>
        entry.responsibilities.includes(responsibility),
      )
    ) {
      uncovered.add(responsibility);
    }
  }
  const savedEnabled = work.milestones.filter((milestone) => milestone.replacementEnabled);
  const unassignedCount = openTasks.filter((task) => task.assignment.assigneeProfileId === null).length;
  const escalatedCount = openTasks.filter((task) => task.escalated).length;
  const currentStageOrderCount = new Set(
    openTasks
      .filter((task) => task.entityKind === "order" && task.currentStageTiming)
      .map((task) => task.entityId),
  ).size;
  const includedFollowupCount = work.tasks.filter(
    (task) => task.milestone === "appointment_followup",
  ).length;
  const openIncludedFollowupCount = openTasks.filter(
    (task) => task.milestone === "appointment_followup",
  ).length;
  const owners = ownerWorkloads(openTasks, work);
  const launch = work.launch;
  const activationState = launch?.basis === "recorded_activation"
    ? "fixed"
    : launch?.basis === "preview_hypothetical"
      ? "preview date — fixed when activation is first saved"
      : "not fixed yet";

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="preview-title">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="preview-title" className="text-lg font-semibold text-slate-900">
              Saved-configuration preview
            </h2>
            <span className={`inline-flex rounded-full px-2 py-1 text-xs font-semibold ${work.pilotEnabled ? "bg-teal-50 text-teal-700" : "bg-slate-100 text-slate-700"}`}>
              {work.pilotEnabled ? "Active" : "Paused"}
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600">
            Counts use only saved milestones and coverage. Unsaved edits below do not change this preview.
          </p>
        </div>
      </div>

      {work.previewing && (
        <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          Preview only: the queue is paused, so these reminders are not live yet.
        </p>
      )}

      {launch && (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <h3 className="text-sm font-semibold text-slate-900">Preview basis</h3>
          <dl className="mt-2 grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-slate-500">First activation</dt>
              <dd className="font-medium text-slate-800">
                {launch.firstActivationOn} <span className="font-normal text-slate-500">({activationState})</span>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Consultation history included</dt>
              <dd className="font-medium text-slate-800">
                {launch.historicalConsultationCutoffOn} and later, inclusive
              </dd>
            </div>
          </dl>
          <p className="mt-2 text-xs text-slate-500">
            The first activation date is fixed when activation is first saved and does not move if the queue is later paused or reactivated.
          </p>
        </div>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        {(["pre_appointment", "post_appointment", "post_sales"] as const).map((stage) => (
          <div key={stage} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <p className="text-xs font-medium text-slate-500">{STAGE_LABELS[stage]}</p>
            <p className="mt-1 text-2xl font-semibold text-slate-900">{countFor(stage)}</p>
            <p className="text-xs text-slate-500">open tasks</p>
          </div>
        ))}
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Overdue</p>
          <p className={`mt-1 text-lg font-semibold ${groupCount("overdue") > 0 ? "text-red-600" : "text-slate-900"}`}>
            {groupCount("overdue")}
          </p>
        </div>
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Today</p>
          <p className="mt-1 text-lg font-semibold text-slate-900">{groupCount("today")}</p>
        </div>
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Upcoming</p>
          <p className="mt-1 text-lg font-semibold text-slate-900">{groupCount("upcoming")}</p>
        </div>
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Unassigned open tasks</p>
          <p className={`mt-1 text-lg font-semibold ${unassignedCount > 0 ? "text-amber-700" : "text-slate-900"}`}>
            {unassignedCount}
          </p>
          <p className="text-xs text-slate-500">shared queue or staffing gap</p>
        </div>
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Escalated 3+ days</p>
          <p className={`mt-1 text-lg font-semibold ${escalatedCount > 0 ? "text-red-600" : "text-slate-900"}`}>
            {escalatedCount}
          </p>
          <p className="text-xs text-slate-500">open tasks</p>
        </div>
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Open current-stage orders</p>
          <p className="mt-1 text-lg font-semibold text-slate-900">{currentStageOrderCount}</p>
          <p className="text-xs text-slate-500">already in progress at activation</p>
        </div>
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-xs font-medium text-slate-500">Included follow-ups</p>
          <p className="mt-1 text-lg font-semibold text-slate-900">{includedFollowupCount}</p>
          <p className="text-xs text-slate-500">{openIncludedFollowupCount} open in window</p>
        </div>
      </div>

      <div className="mt-4 rounded-lg border border-slate-200">
        <div className="border-b border-slate-200 px-3 py-2">
          <h3 className="text-sm font-semibold text-slate-900">Open work by owner</h3>
        </div>
        {owners.length === 0 ? (
          <p className="px-3 py-3 text-sm text-slate-600">No open work in the saved configuration.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {owners.map((owner) => (
              <li key={owner.key} className="flex flex-col gap-1 px-3 py-2 text-sm sm:flex-row sm:items-center sm:justify-between">
                <span className="min-w-0 truncate font-medium text-slate-800">{owner.name}</span>
                <span className="text-slate-600 sm:shrink-0">
                  Overdue {owner.overdue} · Today {owner.today} · Upcoming {owner.upcoming}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-4 space-y-3">
        {staffingGapCount > 0 && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            Staffing gap: {staffingGapCount} open {staffingGapCount === 1 ? "task has" : "tasks have"} no active team member responsible.
          </p>
        )}
        {uncovered.size > 0 && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            No active coverage configured for: {[...uncovered].map((item) => RESPONSIBILITY_LABELS[item]).join(", ")}.
          </p>
        )}
        {work.dataQuality.length > 0 ? (
          <details className="rounded-lg border border-slate-200 bg-slate-50">
            <summary className="flex min-h-11 cursor-pointer list-none items-center px-3 text-sm font-medium text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 [&::-webkit-details-marker]:hidden">
              Missing actual dates ({work.dataQuality.length})
            </summary>
            <div className="border-t border-slate-200 p-3">
              <ul className="list-disc pl-5 text-sm text-slate-700">
                {work.dataQuality.map((gap) => (
                  <li key={`${gap.kind}|${gap.entityId}|${gap.shipmentCategory ?? "deposit"}`}>
                    {gap.message}{" "}
                    <a href="#actual-dates" className="font-medium text-teal-700 underline">
                      Record or correct it below
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </details>
        ) : (
          <p className="text-sm text-slate-600">
            No missing actual deposit or shipment-departure dates were detected in the saved work preview.
          </p>
        )}
        {savedEnabled.length === 0 && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            No work queue milestones are enabled yet. Enable milestones below and press Save settings while the queue remains paused; this preview will then show counts and missing dates before activation.
          </p>
        )}
      </div>

      {reviewRequired && onReviewConfirmedChange && (
        <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50/50 p-3">
          <label className="flex min-h-11 cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={reviewConfirmed}
              disabled={reviewDisabled}
              onChange={(event) => onReviewConfirmedChange(event.target.checked)}
              className="mt-1 h-4 w-4 rounded border-slate-300 accent-teal-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-40"
            />
            <span className="text-sm text-slate-800">
              <span className="font-medium text-slate-900">I reviewed this saved-configuration preview.</span>
              <span className="mt-1 block text-slate-600">
                Activation will use the saved settings shown here. Unsaved edits are not included.
              </span>
            </span>
          </label>
          {reviewDisabled && !reviewConfirmed && (
            <p className="mt-2 text-xs text-slate-600">
              Save or cancel the unsaved settings changes before confirming this preview.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
