"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { saveReminderWorkSettings } from "@/lib/actions/reminder-work";
import { REMINDERS_CHANGED_EVENT } from "@/lib/reminders/rules";
import type {
  ReminderWorkMilestone,
  ReminderWorkReadModel,
  ReminderWorkResponsibility,
} from "@/lib/reminders/work-types";

import { WorkActualDateForm } from "./work-actual-date-form";
import { ReminderWorkCoverageMatrix } from "./work-admin-coverage";
import { ReminderWorkMilestoneSettings } from "./work-admin-milestones";
import { ReminderWorkAdminPreview } from "./work-admin-preview";

const inputClass =
  "min-h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:bg-slate-50 disabled:text-slate-400";
const primaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 disabled:opacity-50";
const secondaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50";

function keyOf(profileId: string, responsibility: ReminderWorkResponsibility) {
  return `${profileId}|${responsibility}`;
}

function sameMembers(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((value) => rightSet.has(value));
}

function savedMilestones(work: ReminderWorkReadModel): ReminderWorkMilestone[] {
  return work.milestones
    .filter((milestone) => milestone.replacementEnabled)
    .map((milestone) => milestone.milestone);
}

function savedCoverage(work: ReminderWorkReadModel): string[] {
  return work.directory.flatMap((entry) =>
    entry.responsibilities.map((responsibility) => keyOf(entry.profileId, responsibility)),
  );
}

export function ReminderWorkAdminSettings({
  work,
}: {
  work: ReminderWorkReadModel | null;
}) {
  const router = useRouter();
  const version = work?.settings.version ?? 0;
  const [settingsVersion, setSettingsVersion] = useState(version);
  const [pilotDraft, setPilotDraft] = useState(work?.settings.pilotEnabled ?? false);
  const [enabledDraft, setEnabledDraft] = useState<ReminderWorkMilestone[]>(() =>
    work ? savedMilestones(work) : [],
  );
  const [coverageDraft, setCoverageDraft] = useState<string[]>(() =>
    work ? savedCoverage(work) : [],
  );
  const [escalationDraft, setEscalationDraft] = useState(
    work?.settings.escalationRecipientProfileId ?? "",
  );
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  const milestoneCounts = useMemo(() => {
    const openTasks = (work?.tasks ?? []).filter((task) => task.completion.status === "open");
    return new Map<ReminderWorkMilestone, number>(
      (work?.milestones ?? []).map((milestone) => [
        milestone.milestone,
        openTasks.filter((task) => task.milestone === milestone.milestone).length,
      ]),
    );
  }, [work?.milestones, work?.tasks]);

  if (!work) {
    return (
      <section className="mb-8 rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="work-settings-unavailable">
        <h2 id="work-settings-unavailable" className="text-lg font-semibold text-slate-900">
          Reminder work queue
        </h2>
        <p className="mt-2 text-sm text-slate-600">
          The reminder work queue is not available in this environment, so only the previous reminder controls below can be used.
        </p>
      </section>
    );
  }

  const currentWork = work;
  const activeAdmins = currentWork.directory.filter((entry) => entry.role === "admin");
  const currentCoverage = savedCoverage(currentWork);
  const currentMilestones = savedMilestones(currentWork);
  const coverageDirty = !sameMembers(coverageDraft, currentCoverage);
  const enabledDirty = !sameMembers(enabledDraft, currentMilestones);
  const escalationDirty = escalationDraft !== (work.settings.escalationRecipientProfileId ?? "");
  const pilotDirty = pilotDraft !== work.settings.pilotEnabled;
  const dirty = coverageDirty || enabledDirty || escalationDirty || pilotDirty;
  const saveLabel = pilotDirty
    ? pilotDraft
      ? "Save settings and activate pilot"
      : "Save settings and turn pilot off"
    : "Save settings";

  function toggleMilestone(milestone: ReminderWorkMilestone, enabled: boolean) {
    setEnabledDraft((current) =>
      enabled
        ? [...new Set([...current, milestone])]
        : current.filter((value) => value !== milestone),
    );
    setMessage(null);
  }

  function toggleCoverage(
    profileId: string,
    responsibility: ReminderWorkResponsibility,
    enabled: boolean,
  ) {
    const key = keyOf(profileId, responsibility);
    setCoverageDraft((current) =>
      enabled
        ? [...new Set([...current, key])]
        : current.filter((value) => value !== key),
    );
    setMessage(null);
  }

  function revertDraft() {
    setPilotDraft(currentWork.settings.pilotEnabled);
    setEnabledDraft(savedMilestones(currentWork));
    setCoverageDraft(savedCoverage(currentWork));
    setEscalationDraft(currentWork.settings.escalationRecipientProfileId ?? "");
    setMessage(null);
    setConflict(false);
  }

  async function saveSettings() {
    if (pending || !dirty) return;
    setPending(true);
    setMessage(null);
    setConflict(false);
    try {
      const result = await saveReminderWorkSettings({
        expectedVersion: settingsVersion,
        pilotEnabled: pilotDraft,
        enabledMilestones: [...enabledDraft].sort(),
        coverage: coverageDraft
          .map((key) => {
            const [profileId, responsibility] = key.split("|");
            return {
              profileId,
              responsibility: responsibility as ReminderWorkResponsibility,
            };
          })
          .sort((a, b) =>
            a.profileId.localeCompare(b.profileId) ||
            a.responsibility.localeCompare(b.responsibility),
          ),
        escalationRecipientProfileId: escalationDraft || null,
      });
      if (result.ok) {
        setSettingsVersion(result.version);
        setMessage("Saved. The preview and live queue will refresh from the saved configuration.");
        toast.success("Reminder work settings saved");
        window.dispatchEvent(new CustomEvent(REMINDERS_CHANGED_EVENT));
        router.refresh();
      } else {
        setConflict(result.code === "conflict" || result.code === "stale");
        setMessage(result.error);
        toast.error(result.error);
      }
    } catch {
      setMessage("The save did not complete. Nothing was confirmed; retry when ready.");
      toast.error("Reminder work settings did not save");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mb-10 space-y-6">
      <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="pilot-settings-title">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl">
            <h2 id="pilot-settings-title" className="text-lg font-semibold text-slate-900">
              Reminder work queue pilot
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              {work.settings.pilotEnabled
                ? "The pilot is live for enabled milestones. To turn it off, prepare rollback, review the change, then save."
                : "The pilot is off. Save milestone and coverage changes while off, review the saved-configuration preview, then prepare activation and save again."}
            </p>
          </div>
          <div className="shrink-0">
            {pilotDirty ? (
              <button type="button" onClick={() => setPilotDraft(work.settings.pilotEnabled)} className={secondaryButtonClass}>
                Cancel pilot change
              </button>
            ) : work.settings.pilotEnabled ? (
              <button type="button" onClick={() => setPilotDraft(false)} className={secondaryButtonClass}>
                Prepare to turn pilot off
              </button>
            ) : (
              <button type="button" onClick={() => setPilotDraft(true)} className={secondaryButtonClass}>
                Prepare activation
              </button>
            )}
          </div>
        </div>
        {pilotDirty && (
          <div role="status" className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            <p className="font-medium text-slate-900">
              {pilotDraft ? "Activation prepared — not live yet." : "Pilot-off change prepared — pilot remains live until saved."}
            </p>
            <p className="mt-1">
              Review the preview and press “{saveLabel}” to apply exactly these changes. Cancelling is safe and changes nothing.
            </p>
          </div>
        )}
        {message && (
          <div role={conflict ? "alert" : "status"} className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            <p>{message}</p>
            {conflict && (
              <div className="mt-3">
                <button type="button" onClick={() => router.refresh()} className={secondaryButtonClass}>
                  Reload latest settings
                </button>
                <p className="mt-2 text-xs text-slate-500">
                  Reloading may replace this draft with the latest saved settings. Review before saving again.
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      <ReminderWorkAdminPreview work={work} />

      <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="milestone-settings-title">
        <h2 id="milestone-settings-title" className="text-lg font-semibold text-slate-900">
          Work queue milestones
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Toggles are drafts until Save settings. Counts are from the saved configuration, not this unsaved draft. To preview a newly enabled milestone, keep the pilot off, save, review the preview, then prepare activation.
        </p>
        <ReminderWorkMilestoneSettings
          milestones={work.milestones}
          enabled={enabledDraft}
          counts={milestoneCounts}
          disabled={pending}
          onToggle={toggleMilestone}
        />
      </section>

      <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="coverage-settings-title">
        <h2 id="coverage-settings-title" className="text-lg font-semibold text-slate-900">
          Responsibility coverage and escalation
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Coverage is per active team member and responsibility, not by department. One person can hold several responsibilities, and each responsibility can have many people.
        </p>
        <label htmlFor="escalation-recipient" className="mt-4 block max-w-md">
          <span className="mb-1 block text-sm font-medium text-slate-900">Escalation recipient</span>
          <select
            id="escalation-recipient"
            value={escalationDraft}
            disabled={pending}
            onChange={(event) => {
              setEscalationDraft(event.target.value);
              setMessage(null);
            }}
            className={inputClass}
          >
            <option value="">No escalation recipient</option>
            {activeAdmins.map((entry) => (
              <option key={entry.profileId} value={entry.profileId}>
                {entry.fullName ?? "Unnamed team member"}
              </option>
            ))}
          </select>
        </label>
        <p className="mt-1 text-xs text-slate-500">
          Only active admins are eligible. Escalations begin after three overdue days and remain visible until personally read.
        </p>
        <ReminderWorkCoverageMatrix
          directory={work.directory}
          coverage={coverageDraft}
          disabled={pending}
          onToggle={toggleCoverage}
        />
      </section>

      <section id="actual-dates" className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6" aria-labelledby="actual-dates-title">
        <h2 id="actual-dates-title" className="text-lg font-semibold text-slate-900">
          Actual receipt and shipment departure dates
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          These controls are available even when a missing date means no reminder exists yet. Deposit receipt dates drive the deposit deadlines; shipment departures drive arrival work and the installation deadline four days after the last required departure.
        </p>
        {work.dateTargets.length === 0 ? (
          <p className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            No order dates are available for correction. Enable and save at least one post-sales milestone while the pilot is off, then review this section again before activation.
          </p>
        ) : (
          <div className="mt-4 space-y-4">
            {[...work.dateTargets]
              .sort((a, b) =>
                a.reference.localeCompare(b.reference) ||
                a.kind.localeCompare(b.kind) ||
                (a.kind === "shipment_departure" && b.kind === "shipment_departure"
                  ? a.category.localeCompare(b.category)
                  : 0),
              )
              .map((target) => (
                <WorkActualDateForm
                  key={target.targetKey}
                  target={target}
                  today={work.today}
                  tasks={work.tasks}
                  dateTargets={work.dateTargets}
                  milestones={work.milestones}
                />
              ))}
          </div>
        )}
      </section>

      <div className="sticky bottom-0 -mx-4 border-t border-slate-200 bg-white px-4 py-3 sm:-mx-6 sm:px-6">
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
          <button type="button" disabled={pending || !dirty} onClick={revertDraft} className={secondaryButtonClass}>
            Cancel unsaved changes
          </button>
          <button type="button" disabled={pending || !dirty} onClick={() => void saveSettings()} className={primaryButtonClass}>
            {pending ? "Saving…" : saveLabel}
          </button>
        </div>
        <p className="mt-2 text-center text-xs text-slate-500 sm:text-right">
          Nothing applies automatically. Turning the pilot on or off both require this explicit save.
        </p>
      </div>
    </div>
  );
}
