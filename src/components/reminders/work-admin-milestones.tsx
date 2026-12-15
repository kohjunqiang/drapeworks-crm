import type {
  ReminderWorkMilestone,
  ReminderWorkMilestoneDefinition,
  ReminderWorkStage,
} from "@/lib/reminders/work-types";
import { responsibilityLabel } from "./work-admin-coverage";

const STAGE_LABELS: Record<ReminderWorkStage, string> = {
  pre_appointment: "Pre-appointment",
  post_appointment: "Post-appointment",
  post_sales: "Post-sales",
};

function scheduleLabel(milestone: ReminderWorkMilestone, offsetDays: number | null) {
  if (milestone === "installation_booking") return "4 days after the last required shipment departure";
  if (milestone === "arrival_inspection") return "Starts on the first actual shipment departure";
  if (offsetDays !== null) return `${offsetDays} ${offsetDays === 1 ? "day" : "days"} after deposit receipt`;
  if (milestone === "appointment_followup") return "1, 4, 7, 15 and 30 days after attendance";
  if (milestone === "appointment_prepare") return "Day before and day of appointment";
  return "Lead scheduled action date";
}

export function ReminderWorkMilestoneSettings({
  milestones,
  enabled,
  counts,
  disabled,
  onToggle,
}: {
  milestones: ReminderWorkMilestoneDefinition[];
  enabled: readonly ReminderWorkMilestone[];
  counts: ReadonlyMap<ReminderWorkMilestone, number>;
  disabled: boolean;
  onToggle: (milestone: ReminderWorkMilestone, enabled: boolean) => void;
}) {
  return (
    <div className="mt-4 space-y-3">
      {milestones.map((milestone) => {
        const checked = enabled.includes(milestone.milestone);
        const persisted = milestone.replacementEnabled;
        const count = counts.get(milestone.milestone) ?? 0;
        return (
          <div key={milestone.milestone} className="rounded-lg border border-slate-200 p-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <label className="flex min-h-11 flex-1 cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={(event) => onToggle(milestone.milestone, event.target.checked)}
                  className="mt-1 h-4 w-4 rounded border-slate-300 accent-teal-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                />
                <span>
                  <span className="block text-sm font-semibold text-slate-900">{milestone.label}</span>
                  <span className="mt-1 block text-xs text-slate-500">
                    {STAGE_LABELS[milestone.stage]}
                    {milestone.responsibility
                      ? ` · ${responsibilityLabel(milestone.responsibility)}`
                      : " · responsibility follows the lead stage"}
                    {" · "}{scheduleLabel(milestone.milestone, milestone.offsetDays)}
                  </span>
                </span>
              </label>
              <p className="shrink-0 text-sm text-slate-600">
                {persisted ? (
                  <span><span className="font-semibold text-slate-900">{count}</span> open in saved configuration</span>
                ) : checked ? (
                  "Save while pilot is off to preview"
                ) : (
                  "Not enabled"
                )}
              </p>
            </div>
            <p className="mt-2 text-sm leading-6 text-slate-600">{milestone.description}</p>
            {milestone.legacyRuleKey && (
              <p className="mt-1 text-xs text-slate-500">
                Older reminders for the same record are hidden while this milestone is active.
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
