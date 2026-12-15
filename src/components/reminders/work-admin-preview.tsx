import type {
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

export function ReminderWorkAdminPreview({
  work,
}: {
  work: ReminderWorkReadModel;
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
    if (
      !work.directory.some((entry) =>
        entry.responsibilities.includes(milestone.responsibility as ReminderWorkResponsibility),
      )
    ) {
      uncovered.add(milestone.responsibility);
    }
  }
  const savedEnabled = work.milestones.filter((milestone) => milestone.replacementEnabled);

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="preview-title">
      <h2 id="preview-title" className="text-lg font-semibold text-slate-900">
        Saved-configuration preview
      </h2>
      {work.previewing && (
        <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          Preview only: these counts come from saved enabled milestones while the pilot remains off.
        </p>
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
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <p className="text-sm font-medium text-slate-900">Missing actual dates</p>
            <ul className="mt-2 list-disc pl-5 text-sm text-slate-700">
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
        ) : (
          <p className="text-sm text-slate-600">
            No missing actual deposit or shipment-departure dates were detected in the saved work preview.
          </p>
        )}
        {savedEnabled.length === 0 && (
          <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            No work queue milestones are enabled yet. Enable milestones below and press Save settings while the pilot remains off; the saved-configuration preview will then show counts and missing dates before activation.
          </p>
        )}
      </div>
    </section>
  );
}
