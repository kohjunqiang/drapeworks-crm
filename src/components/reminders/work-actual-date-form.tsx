"use client";

import { useRouter } from "next/navigation";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { saveReminderWorkActualDate } from "@/lib/actions/reminder-work";
import { SHIPMENT_CATEGORY_LABELS } from "@/lib/logistics/shipments";
import { REMINDERS_CHANGED_EVENT } from "@/lib/reminders/rules";
import type {
  ReminderWorkDateTarget,
  ReminderWorkLoadedTask,
  ReminderWorkMilestoneDefinition,
} from "@/lib/reminders/work-types";

import { previewWorkDateCorrection, type WorkDatePreviewRow } from "./work-date-preview";

const inputClass =
  "min-h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:bg-slate-50 disabled:text-slate-400";
const secondaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50";
const primaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 disabled:opacity-50";

function targetActualDate(target: ReminderWorkDateTarget): string | null {
  return target.kind === "deposit" ? target.actualReceivedOn : target.actualDepartedOn;
}

function targetFingerprint(target: ReminderWorkDateTarget) {
  return [
    target.targetKey,
    target.recordId,
    target.updatedAt,
    targetActualDate(target),
  ];
}

function dueText(date: string | null, missing: readonly string[], emptyLabel: string) {
  if (date) return date;
  return missing.length ? `Missing: ${missing.join(", ")}` : emptyLabel;
}

function rowStatus(row: WorkDatePreviewRow) {
  if (row.state === "completed") return "Completed";
  if (row.state === "open") return row.changed ? "Open — moves" : "Open — unchanged";
  if (row.nextDueOn) return row.currentDueOn ? "Not in queue" : "Starts after save";
  return "Waiting for dates";
}

export function WorkActualDateForm({
  target,
  today,
  tasks,
  dateTargets,
  milestones,
}: {
  target: ReminderWorkDateTarget;
  today: string;
  tasks: readonly ReminderWorkLoadedTask[];
  dateTargets: readonly ReminderWorkDateTarget[];
  milestones: readonly ReminderWorkMilestoneDefinition[];
}) {
  const router = useRouter();
  const id = useId();
  const existingDate = targetActualDate(target);
  const historicalAtLaunch = target.historicalAtLaunch === true;
  const relatedTargets = target.kind === "shipment_departure"
    ? dateTargets.filter(
        (row) => row.kind === "shipment_departure" && row.orderId === target.orderId,
      )
    : [target];
  const targetVersion = JSON.stringify({
    target: targetFingerprint(target),
    relatedTargets: relatedTargets
      .map(targetFingerprint)
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  });
  const [targetBaseline, setTargetBaseline] = useState(targetVersion);
  const [actualDate, setActualDate] = useState(existingDate ?? "");
  const [reason, setReason] = useState("");
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState(false);

  if (targetBaseline !== targetVersion) {
    setTargetBaseline(targetVersion);
    setActualDate(existingDate ?? "");
    setReason("");
    setStep("edit");
    setMessage(null);
    setConflict(false);
  }

  const previewRows = useMemo(
    () =>
      step === "review" && actualDate
        ? previewWorkDateCorrection({
            target,
            nextDate: actualDate,
            tasks,
            dateTargets,
            milestones,
          })
        : [],
    [actualDate, dateTargets, milestones, step, target, tasks],
  );
  const openMoves = previewRows.filter((row) => row.state === "open" && row.changed).length;
  const newDeadlines = previewRows.filter((row) => row.state === "unscheduled" && row.nextDueOn).length;

  const title =
    target.kind === "deposit"
      ? `Deposit receipt · ${target.reference}`
      : `${SHIPMENT_CATEGORY_LABELS[target.category]} departure · ${target.reference}`;

  function validationMessage() {
    if (!actualDate) return "Choose the actual date before reviewing.";
    if (reason.trim().length < 3) return "Enter a reason of at least three characters.";
    if (actualDate === existingDate) return "Choose a different date or cancel the correction.";
    return null;
  }

  function review() {
    const error = validationMessage();
    if (error) {
      setConflict(false);
      setMessage(error);
      return;
    }
    setConflict(false);
    setMessage(null);
    setStep("review");
  }

  async function save() {
    if (pending || step !== "review") return;
    const error = validationMessage();
    if (error) {
      setStep("edit");
      setConflict(false);
      setMessage(error);
      return;
    }
    setPending(true);
    setMessage(null);
    setConflict(false);
    try {
      const result = await saveReminderWorkActualDate({
        targetKey: target.targetKey,
        expectedRecordId: target.recordId,
        expectedRecordUpdatedAt: target.updatedAt,
        actualDate,
        reason: reason.trim(),
      });
      if (result.ok) {
        toast.success(
          target.kind === "deposit"
            ? "Actual deposit receipt saved"
            : "Actual shipment departure saved",
        );
        setStep("edit");
        setMessage("Saved. The correction reason is recorded with the change.");
        setReason("");
        window.dispatchEvent(new CustomEvent(REMINDERS_CHANGED_EVENT));
        router.refresh();
      } else {
        setConflict(result.code === "conflict" || result.code === "stale");
        setMessage(result.error);
        toast.error(result.error);
      }
    } catch {
      setMessage("The save did not complete. Nothing was confirmed; retry when ready.");
      toast.error("The actual-date save did not complete");
    } finally {
      setPending(false);
    }
  }

  function cancel() {
    setActualDate(existingDate ?? "");
    setReason("");
    setStep("edit");
    setMessage(null);
    setConflict(false);
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          <p className="mt-1 text-xs text-slate-500">
            {target.kind === "deposit"
              ? historicalAtLaunch
                ? "This order was already in progress when reminders activated. Saving corrects the receipt record only; it does not recreate or move the five deposit steps."
                : "Deposit deadlines use Singapore calendar days after receipt: +0, +1, +7, +8 and +10."
              : historicalAtLaunch
                ? "This order was already in progress when reminders activated. Saving a departure does not recreate completed or skipped steps. Current-stage arrival work stays unchanged; installation still uses the latest required departure plus 4 Singapore calendar days when applicable."
                : "Arrival uses the earliest departure. Installation waits for every required shipment, then uses the latest departure plus 4 Singapore calendar days."}
          </p>
        </div>
        <p className="text-sm text-slate-600">
          Current: <span className="font-medium text-slate-900">{existingDate ?? "Missing"}</span>
        </p>
      </div>
      {message && (
        <div role={conflict ? "alert" : "status"} className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          <p>{message}</p>
          {conflict && (
            <div className="mt-3">
              <button type="button" onClick={() => router.refresh()} className={secondaryButtonClass}>
                Reload latest
              </button>
              <p className="mt-2 text-xs text-slate-500">
                Reloading resets this form to the latest saved date. Review the updated values before correcting again.
              </p>
            </div>
          )}
        </div>
      )}
      <div className="mt-4 grid gap-3 md:grid-cols-[12rem_1fr]">
        <label htmlFor={`${id}-date`} className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Actual date</span>
          <input
            id={`${id}-date`}
            type="date"
            max={today}
            value={actualDate}
            disabled={pending || step === "review"}
            onChange={(event) => setActualDate(event.target.value)}
            className={inputClass}
          />
        </label>
        <label htmlFor={`${id}-reason`} className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Reason</span>
          <input
            id={`${id}-reason`}
            value={reason}
            maxLength={500}
            disabled={pending || step === "review"}
            onChange={(event) => setReason(event.target.value)}
            placeholder={target.recordId ? "Why is this correction needed?" : "Source of this actual date"}
            className={inputClass}
          />
        </label>
      </div>

      {step === "review" && (
        <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50/50 p-3" aria-live="polite">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h4 className="text-sm font-semibold text-slate-900">Review before saving</h4>
              <p className="mt-1 text-sm text-slate-600">
                Nothing has been saved yet. Check the deadlines below, then confirm or cancel.
              </p>
            </div>
            <p className="text-sm text-slate-700">
              {openMoves} open {openMoves === 1 ? "deadline moves" : "deadlines move"}
              {newDeadlines > 0 ? ` · ${newDeadlines} new` : ""}
            </p>
          </div>
          {historicalAtLaunch && (
            <p className="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700">
              Existing order: completed and bypassed steps stay retired. Only current-stage work and still-applicable installation timing are shown.
            </p>
          )}
          {previewRows.length === 0 ? (
            <p className="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700">
              {historicalAtLaunch
                ? target.kind === "deposit"
                  ? "This receipt correction is stored for the order record. It does not create or move deposit-step reminders for this existing order."
                  : "This departure correction does not affect any currently enabled current-stage reminder."
                : "No currently enabled milestones use this date. The date itself can still be saved for future use."}
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {previewRows.map((row) => {
                const current = dueText(row.currentDueOn, row.missingCurrent, "Not scheduled");
                const next = dueText(row.nextDueOn, row.missingNext, "Not scheduled");
                return (
                  <li key={row.milestone} className="rounded-lg border border-slate-200 bg-white p-3">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900">{row.label}</p>
                        <p className={`mt-1 text-sm ${row.state === "completed" ? "text-slate-500" : "font-medium text-slate-800"}`}>
                          {current} → {next}
                        </p>
                        {row.state === "completed" && (
                          <p className="mt-1 text-xs text-slate-500">
                            Already completed; this is shown for context and does not create new work.
                          </p>
                        )}
                        {!row.nextDueOn && row.missingNext.length > 0 && (
                          <p className="mt-1 text-xs text-slate-500">
                            Waiting for {row.missingNext.join(", ")} before this deadline can be calculated.
                          </p>
                        )}
                      </div>
                      <span className="inline-flex w-fit shrink-0 rounded-full bg-slate-100 px-2 py-1 text-xs font-medium text-slate-700">
                        {rowStatus(row)}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {step === "edit" ? (
        <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" disabled={pending} onClick={cancel} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="button" disabled={pending} onClick={review} className={primaryButtonClass}>
            Review correction
          </button>
        </div>
      ) : (
        <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" disabled={pending} onClick={cancel} className={secondaryButtonClass}>
            Cancel correction
          </button>
          <button type="button" disabled={pending} onClick={() => setStep("edit")} className={secondaryButtonClass}>
            Back to edit
          </button>
          <button type="button" disabled={pending} onClick={() => void save()} className={primaryButtonClass}>
            {pending ? "Saving…" : target.recordId ? "Confirm and save correction" : "Confirm and record date"}
          </button>
        </div>
      )}
    </div>
  );
}
