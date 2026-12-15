import {
  REMINDER_WORK_RESPONSIBILITIES,
  type ReminderWorkDirectoryEntry,
  type ReminderWorkResponsibility,
} from "@/lib/reminders/work-types";

const RESPONSIBILITY_LABELS: Record<ReminderWorkResponsibility, string> = {
  lead_intake: "Lead intake",
  consultation_sales: "Consultation & sales",
  vendor_management: "Vendor management",
  logistics: "Logistics",
  installation: "Installation",
  final_collection: "Final collection",
};

export function responsibilityLabel(responsibility: ReminderWorkResponsibility) {
  return RESPONSIBILITY_LABELS[responsibility];
}

export function ReminderWorkCoverageMatrix({
  directory,
  coverage,
  disabled,
  onToggle,
}: {
  directory: ReminderWorkDirectoryEntry[];
  coverage: readonly string[];
  disabled: boolean;
  onToggle: (
    profileId: string,
    responsibility: ReminderWorkResponsibility,
    enabled: boolean,
  ) => void;
}) {
  return (
    <>
      <div className="mt-5 overflow-x-auto rounded-lg border border-slate-200">
        <table className="w-full min-w-[760px] text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-left">
              <th className="px-3 py-2 text-xs font-medium text-slate-600">Profile</th>
              {REMINDER_WORK_RESPONSIBILITIES.map((responsibility) => (
                <th key={responsibility} className="px-3 py-2 text-xs font-medium text-slate-600">
                  {RESPONSIBILITY_LABELS[responsibility]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {directory.map((entry) => (
              <tr key={entry.profileId} className="border-b border-slate-100 last:border-0">
                <th scope="row" className="px-3 py-2 text-left align-top">
                  <span className="block font-medium text-slate-900">{entry.fullName ?? "Unnamed team member"}</span>
                  <span className="mt-0.5 block text-xs font-normal text-slate-500">{entry.role}</span>
                </th>
                {REMINDER_WORK_RESPONSIBILITIES.map((responsibility) => {
                  const key = `${entry.profileId}|${responsibility}`;
                  const blockedByRole =
                    entry.role === "ops" &&
                    (responsibility === "lead_intake" || responsibility === "consultation_sales");
                  return (
                    <td key={responsibility} className="px-3 py-1 align-top">
                      <label className="flex min-h-11 items-center justify-center rounded focus-within:ring-2 focus-within:ring-teal-500">
                        <input
                          type="checkbox"
                          aria-label={`${entry.fullName ?? "Unnamed team member"} covers ${RESPONSIBILITY_LABELS[responsibility]}`}
                          checked={coverage.includes(key)}
                          disabled={disabled || blockedByRole}
                          onChange={(event) =>
                            onToggle(entry.profileId, responsibility, event.target.checked)
                          }
                          className="h-4 w-4 rounded border-slate-300 accent-teal-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-40"
                        />
                      </label>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Ops team members cannot cover lead intake or consultation and sales, so those boxes are unavailable.
      </p>
    </>
  );
}
