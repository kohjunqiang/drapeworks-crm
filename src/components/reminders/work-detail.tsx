"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useMemo, useState } from "react";
import { ArrowLeft, X } from "lucide-react";
import { toast } from "sonner";

import {
  assignReminderWorkTask,
  claimReminderWorkTask,
  completeReminderWorkPoHandover,
  completeReminderWorkShippingHandover,
  handOverReminderWorkStream,
  logReminderWorkFollowup,
  logReminderWorkShippingArrangement,
  logReminderWorkVendorCheck,
} from "@/lib/actions/reminder-work";
import type { UserRole } from "@/lib/db/schema";
import { REMINDERS_CHANGED_EVENT } from "@/lib/reminders/rules";
import { STATUS_LABELS } from "@/lib/status-flow";
import type {
  ReminderWorkLoadedTask,
  ReminderWorkMilestone,
  ReminderWorkReadModel,
  ReminderWorkResponsibility,
} from "@/lib/reminders/work-types";
import type { ReminderWorkTaskWriteResult } from "@/lib/reminders/work-validation";

import { WorkTaskReadToggle } from "./work-read-toggle";

const RESPONSIBILITY_LABELS: Record<ReminderWorkResponsibility, string> = {
  lead_intake: "Lead intake",
  consultation_sales: "Consultation & sales",
  vendor_management: "Vendor management",
  logistics: "Logistics",
  installation: "Installation",
  final_collection: "Final collection",
};

const inputClass =
  "min-h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:bg-slate-50 disabled:text-slate-400";
const secondaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50";
const primaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 disabled:opacity-50";

type Feedback = {
  kind: "success" | "error" | "conflict";
  message: string;
  blockers?: string[];
};

function dayDiff(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.round((end - start) / 86_400_000);
}

function formatDateTime(value: string | null): string {
  if (!value) return "time not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-SG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Singapore",
  }).format(date);
}

function sourceInstruction(milestone: ReminderWorkMilestone): string {
  switch (milestone) {
    case "lead_scheduled_action":
      return "Update the outcome or next action in the lead. Saving that update completes this reminder.";
    case "appointment_prepare":
      return "Confirm or attend the appointment in the lead. That appointment update completes this reminder.";
    case "vendor_send":
      return "Open the order and confirm that the PO was sent to the vendor. A status alone does not complete this reminder.";
    case "arrival_inspection":
      return "Record the arrival check and inspection in the order shipment details.";
    case "installation_booking":
      return "Create the installation booking on the order. An active booking completes this reminder.";
    case "final_collection":
      return "Review and record payment in the order.";
    default:
      return "Open the record and complete this work there.";
  }
}

function operationalStatusLabel(status: string): string {
  return (
    STATUS_LABELS[status as keyof typeof STATUS_LABELS] ??
    status.replaceAll("_", " ")
  );
}

function currentStageScheduleBasis(task: ReminderWorkLoadedTask): string | null {
  const timing = task.currentStageTiming;
  if (!timing) return null;
  const status = operationalStatusLabel(timing.operationalStatus);

  if (timing.basis === "first_activation") {
    return `This order was already at “${status}” when reminder work activated. The ${timing.basisOn} deadline is based on the first activation date, not on an actual deposit receipt or shipment departure.`;
  }
  if (timing.basis === "genuine_status_entry") {
    return `This order entered “${status}” after activation. The deadline is based on that recorded status entry on ${timing.basisOn}, not on an actual deposit receipt or shipment departure.`;
  }
  if (timing.basis === "evidence_progression") {
    return `The previous required step was recorded after activation. This current-stage deadline uses that recorded progress on ${timing.basisOn}, not an actual deposit receipt or shipment departure.`;
  }
  if (task.milestone === "installation_booking") {
    return `Installation booking is due four calendar days after the last actual required shipment departure (${task.anchorDate}).`;
  }
  if (task.milestone === "final_collection") {
    return `Outstanding balance review starts on the actual installation completion date (${task.anchorDate}).`;
  }
  return `Deadline based on the actual event date ${timing.basisOn}.`;
}

function scheduleBasis(
  task: ReminderWorkLoadedTask,
  offsetDays: number | null,
): string {
  const currentStageBasis = currentStageScheduleBasis(task);
  if (currentStageBasis) return currentStageBasis;
  if (
    task.milestone === "deposit_po_handover" ||
    task.milestone === "vendor_send" ||
    task.milestone === "vendor_check" ||
    task.milestone === "shipping_arrangement" ||
    task.milestone === "shipping_handover"
  ) {
    const days = offsetDays ?? 0;
    return `Deposit timing: due ${days} ${days === 1 ? "day" : "days"} after the actual deposit receipt date (${task.anchorDate}).`;
  }
  if (task.milestone === "installation_booking") {
    return `Installation booking is due four calendar days after the last actual required shipment departure (${task.anchorDate}).`;
  }
  if (task.milestone === "arrival_inspection") {
    return `This check starts on the first actual shipment departure date (${task.anchorDate}).`;
  }
  if (task.milestone === "appointment_followup") {
    return `Follow-up after the attended consultation on ${task.anchorDate}.`;
  }
  if (task.milestone === "appointment_prepare") {
    return `Based on the consultation date ${task.anchorDate}.`;
  }
  if (task.milestone === "final_collection") {
    return `Outstanding balance review starts on the actual installation completion date (${task.anchorDate}).`;
  }
  return `Deadline based on ${task.anchorDate}.`;
}

function timelineState(task: ReminderWorkLoadedTask): {
  label: string;
  detail: string;
  overdue: boolean;
} {
  if (task.completion.status === "completed") {
    return { label: "Completed", detail: "Completion recorded", overdue: false };
  }
  if (task.blockedBy.length > 0) {
    return {
      label: "Blocked",
      detail: task.blockedBy[0]?.reason ?? "Earlier work is still open",
      overdue: false,
    };
  }
  if (task.isDue) {
    return {
      label: "Due",
      detail:
        task.overdueDays > 0
          ? `${task.overdueDays} ${task.overdueDays === 1 ? "day" : "days"} late`
          : "Due today",
      overdue: task.overdueDays > 0,
    };
  }
  return { label: "Upcoming", detail: `Due ${task.dueOn}`, overdue: false };
}

export function ReminderWorkDetail({
  task,
  timeline,
  work,
  viewerProfileId,
  viewerRole,
  presentation,
  onClose,
  onSelectTask,
}: {
  task: ReminderWorkLoadedTask;
  timeline: ReminderWorkLoadedTask[];
  work: ReminderWorkReadModel;
  viewerProfileId: string;
  viewerRole: UserRole;
  presentation: "mobile" | "desktop";
  onClose?: () => void;
  onSelectTask?: (stateKey: string) => void;
}) {
  const router = useRouter();
  const uid = useId();
  const propVersions = {
    task: task.assignment.ownershipVersion,
    stream: task.assignment.streamOwnershipVersion,
    destinationStream: task.handoverDestination?.streamOwnershipVersion ?? 0,
    settings: work.settings.version,
  };
  const [versionBaseline, setVersionBaseline] = useState(propVersions);
  const [versions, setVersions] = useState(propVersions);
  if (
    propVersions.task !== versionBaseline.task ||
    propVersions.stream !== versionBaseline.stream ||
    propVersions.destinationStream !== versionBaseline.destinationStream ||
    propVersions.settings !== versionBaseline.settings
  ) {
    setVersionBaseline(propVersions);
    setVersions(propVersions);
  }
  const [assignmentChoice, setAssignmentChoice] = useState(
    task.assignment.assigneeProfileId ?? "shared",
  );
  const [streamChoice, setStreamChoice] = useState("");
  const [handoverChoice, setHandoverChoice] = useState("");
  const [outcome, setOutcome] = useState("");
  const [note, setNote] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  const directoryById = useMemo(
    () => new Map(work.directory.map((entry) => [entry.profileId, entry])),
    [work.directory],
  );
  const nameOf = (profileId: string | null | undefined) => {
    if (!profileId) return "Unassigned";
    return directoryById.get(profileId)?.fullName ?? "Unnamed team member";
  };

  const milestoneDef = work.milestones.find(
    (row) => row.milestone === task.milestone,
  );
  const eligiblePeople = task.assignment.eligibleProfileIds
    .map((profileId) => directoryById.get(profileId))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  const handoverResponsibility = task.completionReadiness.handoverResponsibility;
  const handoverPeople = handoverResponsibility
    ? work.directory.filter((entry) =>
        entry.responsibilities.includes(handoverResponsibility),
      )
    : [];
  const canClaim =
    task.completion.status === "open" &&
    task.assignment.assigneeProfileId === null &&
    task.assignment.eligibleProfileIds.includes(viewerProfileId);
  const claimInheritsOrderStream = task.assignment.claimInheritsOrderStream;
  const isAdmin = viewerRole === "admin";
  const open = task.completion.status === "open";
  const pending = pendingAction !== null;
  const dueInDays = dayDiff(work.today, task.dueOn);

  function referenceInput() {
    return {
      stateKey: task.stateKey,
      expectedTaskVersion: versions.task,
      expectedStreamVersion: versions.stream,
      settingsVersion: versions.settings,
    };
  }

  function handoverReferenceInput() {
    return {
      ...referenceInput(),
      expectedDestinationStreamVersion: versions.destinationStream,
    };
  }

  async function perform(
    actionKey: string,
    write: () => Promise<ReminderWorkTaskWriteResult>,
    successMessage: string,
  ): Promise<boolean> {
    if (pendingAction) return false;
    setPendingAction(actionKey);
    setFeedback(null);
    try {
      const result = await write();
      if (result.ok) {
        setVersions((current) => ({
          ...current,
          task: result.taskVersion,
          stream: result.streamVersion,
          destinationStream:
            result.destinationStreamVersion ?? current.destinationStream,
        }));
        setFeedback({ kind: "success", message: successMessage });
        toast.success(successMessage);
        window.dispatchEvent(new CustomEvent(REMINDERS_CHANGED_EVENT));
        router.refresh();
        return true;
      }
      setFeedback({
        kind: result.code === "conflict" || result.code === "stale" ? "conflict" : "error",
        message: result.error,
        ...(result.blockers ? { blockers: result.blockers } : {}),
      });
      toast.error(result.error);
      return false;
    } catch {
      setFeedback({
        kind: "error",
        message: "The save did not complete. Nothing was confirmed; retry when ready.",
      });
      toast.error("The save did not complete");
      return false;
    } finally {
      setPendingAction(null);
    }
  }

  async function submitCompletion() {
    const action = task.completionReadiness.action;
    if (!action) return;
    const trimmedOutcome = outcome.trim();
    const trimmedNote = note.trim();
    if (
      (action === "log_followup" ||
        action === "record_vendor_check" ||
        action === "record_shipping_arrangement") &&
      !trimmedOutcome
    ) {
      setFeedback({ kind: "error", message: "Enter the outcome before saving." });
      return;
    }

    if (action === "log_followup") {
      const saved = await perform(
        "complete",
        () =>
          logReminderWorkFollowup({
            ...referenceInput(),
            outcome: trimmedOutcome,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          }),
        "Follow-up outcome logged",
      );
      if (saved) {
        setOutcome("");
        setNote("");
      }
      return;
    }
    if (action === "record_vendor_check") {
      const saved = await perform(
        "complete",
        () =>
          logReminderWorkVendorCheck({
            ...referenceInput(),
            outcome: trimmedOutcome,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          }),
        "Vendor check logged",
      );
      if (saved) {
        setOutcome("");
        setNote("");
      }
      return;
    }
    if (action === "record_shipping_arrangement") {
      const saved = await perform(
        "complete",
        () =>
          logReminderWorkShippingArrangement({
            ...referenceInput(),
            outcome: trimmedOutcome,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          }),
        "Shipping arrangement logged",
      );
      if (saved) {
        setOutcome("");
        setNote("");
      }
      return;
    }

    if (!handoverChoice) {
      setFeedback({
        kind: "error",
        message: "Choose a person or the shared queue before confirming the handover.",
      });
      return;
    }
    const handover =
      handoverChoice === "shared_queue"
        ? ({ kind: "shared_queue" } as const)
        : ({ kind: "profile", profileId: handoverChoice } as const);
    const successMessage =
      action === "record_po_handover" ? "PO handover confirmed" : "Freight handover confirmed";
    const saved = await perform(
      "complete",
      () =>
        action === "record_po_handover"
          ? completeReminderWorkPoHandover({
              ...handoverReferenceInput(),
              handover,
              ...(trimmedNote ? { note: trimmedNote } : {}),
            })
          : completeReminderWorkShippingHandover({
              ...handoverReferenceInput(),
              handover,
              ...(trimmedNote ? { note: trimmedNote } : {}),
            }),
      successMessage,
    );
    if (saved) {
      setHandoverChoice("");
      setNote("");
    }
  }

  const completionLabel =
    task.completionReadiness.action === "log_followup"
      ? "Log follow-up outcome"
      : task.completionReadiness.action === "record_vendor_check"
        ? "Log vendor check"
        : task.completionReadiness.action === "record_shipping_arrangement"
          ? "Log shipping arrangement"
          : task.completionReadiness.action === "record_po_handover"
            ? "Confirm PO handover"
            : "Confirm freight handover";
  const ownerLabel = task.assignment.assigneeProfileId
    ? nameOf(task.assignment.assigneeProfileId)
    : "Shared queue";
  const sourceLabel =
    task.entityKind === "order"
      ? "Open order"
      : task.entityKind === "lead" || task.entityKind === "appointment"
        ? "Open lead"
        : "Open record";
  const dueText =
    task.overdueDays > 0
      ? `${task.overdueDays} ${task.overdueDays === 1 ? "day" : "days"} late`
      : task.isDue
        ? "Due today"
        : `Due in ${dueInDays} ${dueInDays === 1 ? "day" : "days"}`;

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <div className="flex items-center gap-2 border-b border-slate-200 px-4 py-3">
        {onClose && presentation === "mobile" && (
          <button
            type="button"
            data-reminder-detail-close
            onClick={onClose}
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            aria-label="Back to reminders"
          >
            <ArrowLeft className="h-5 w-5" aria-hidden />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
            Reminder detail
          </p>
          <h2 className="truncate text-base font-semibold text-slate-900">
            {task.action}
          </h2>
        </div>
        {onClose && presentation === "desktop" && (
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            aria-label="Close reminder detail"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {feedback && (
          <div
            role={feedback.kind === "error" ? "alert" : "status"}
            className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700"
          >
            <p className="font-medium text-slate-900">{feedback.message}</p>
            {feedback.blockers && feedback.blockers.length > 0 && (
              <ul className="mt-2 list-disc pl-5">
                {feedback.blockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            )}
            {feedback.kind === "conflict" && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={() => router.refresh()}
                  className={secondaryButtonClass}
                >
                  Reload latest
                </button>
                <p className="mt-2 text-xs text-slate-500">
                  Your draft stays in this panel. After reloading, press the same save button to retry.
                </p>
              </div>
            )}
          </div>
        )}

        <section aria-labelledby={`${uid}-summary`} className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 id={`${uid}-summary`} className="text-sm font-semibold text-slate-900">
                {task.customerName}
              </h3>
              <p className="mt-0.5 truncate text-xs text-slate-500">{task.reference}</p>
            </div>
            <p className={`shrink-0 text-right text-sm font-medium ${task.overdueDays > 0 ? "text-red-600" : "text-slate-800"}`}>
              {dueText}
            </p>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
            <div className="min-w-0">
              <dt className="text-xs text-slate-500">Owner</dt>
              <dd className="truncate font-medium text-slate-800">{ownerLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Deadline</dt>
              <dd className="font-medium text-slate-800">{task.dueOn}</dd>
            </div>
          </dl>
          {(canClaim || (open && task.completionReadiness.action === null)) && (
            <div className="mt-3 space-y-2">
              {canClaim && (
                <div>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() =>
                      void perform(
                        "claim",
                        () => claimReminderWorkTask(referenceInput()),
                        "Reminder claimed",
                      )
                    }
                    className={`${primaryButtonClass} w-full`}
                  >
                    {pendingAction === "claim" ? "Claiming…" : "Claim this reminder"}
                  </button>
                  <p className="mt-2 text-xs text-slate-500">
                    {claimInheritsOrderStream
                      ? `Claiming moves this reminder and other unclaimed ${RESPONSIBILITY_LABELS[task.responsibility]} work for this order to you.`
                      : "Claiming moves only this reminder to you."}
                  </p>
                </div>
              )}
              {open && task.completionReadiness.action === null && (
                <Link
                  href={task.href}
                  className={`${primaryButtonClass} w-full`}
                >
                  {sourceLabel}
                </Link>
              )}
            </div>
          )}
          {task.blockedBy.length > 0 && open && (
            <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3">
              <p className="text-sm font-medium text-red-900">Waiting on earlier work</p>
              <ul className="mt-1 list-disc pl-5 text-sm text-red-800">
                {task.blockedBy.map((blocker) => (
                  <li key={blocker.stateKey}>{blocker.reason}</li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <section aria-labelledby={`${uid}-completion`} className="mb-5 rounded-lg border border-slate-200 p-3">
          <h3 id={`${uid}-completion`} className="text-sm font-semibold text-slate-900">
            {open && task.completionReadiness.action !== null ? completionLabel : "Next action"}
          </h3>
          {task.completion.status === "completed" ? (
            <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
              <p className="font-medium text-slate-900">Completed</p>
              <p className="mt-1">
                {task.completion.source === "manual" ? "Recorded manually" : "Recorded in the order or lead"}
              </p>
              <p className="mt-1">
                {formatDateTime(task.completion.at)}
                {task.completion.actorProfileId
                  ? ` · ${nameOf(task.completion.actorProfileId)}`
                  : ""}
              </p>
            </div>
          ) : task.completionReadiness.action === null ? (
            <div className="mt-3">
              <p className="text-sm text-slate-700">{sourceInstruction(task.milestone)}</p>
            </div>
          ) : (
            <div className="mt-3">
              <Link
                href={task.href}
                className="mb-3 inline-flex min-h-11 items-center text-sm font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
              >
                {sourceLabel}
              </Link>
              {task.completionReadiness.requirements.length > 0 && (
                <div className="mb-3">
                  <p className="text-xs font-medium text-slate-500">Before saving</p>
                  <ul className="mt-1 space-y-1 text-sm">
                    {task.completionReadiness.requirements.map((requirement) => (
                      <li key={requirement.key} className="flex gap-2">
                        <span aria-hidden className={requirement.met ? "text-teal-700" : "text-slate-500"}>
                          {requirement.met ? "✓" : "•"}
                        </span>
                        <span className={requirement.met ? "text-slate-700" : "font-medium text-slate-800"}>
                          {requirement.label}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {task.completionReadiness.action === "record_po_handover" ||
              task.completionReadiness.action === "record_shipping_handover" ? (
                <>
                  <label htmlFor={`${uid}-handover-choice`} className="block text-sm font-medium text-slate-900">
                    Hand over to
                  </label>
                  <p className="mt-1 text-xs text-slate-500">
                    Scope: saving completes this step and gives the {handoverResponsibility ? RESPONSIBILITY_LABELS[handoverResponsibility].toLowerCase() : "next"} work to the person or shared queue you choose.
                  </p>
                  <select
                    id={`${uid}-handover-choice`}
                    value={handoverChoice}
                    disabled={pending || !task.completionReadiness.ready}
                    onChange={(event) => setHandoverChoice(event.target.value)}
                    className={`${inputClass} mt-2`}
                  >
                    <option value="">Choose a target</option>
                    <option value="shared_queue">Shared queue</option>
                    {handoverPeople.map((entry) => (
                      <option key={entry.profileId} value={entry.profileId}>
                        {entry.fullName ?? "Unnamed team member"}
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <>
                  <label htmlFor={`${uid}-completion-outcome`} className="block text-sm font-medium text-slate-900">
                    Outcome
                  </label>
                  <input
                    id={`${uid}-completion-outcome`}
                    value={outcome}
                    disabled={pending || !task.completionReadiness.ready}
                    onChange={(event) => setOutcome(event.target.value)}
                    className={`${inputClass} mt-2`}
                    placeholder="What happened?"
                  />
                </>
              )}
              <label htmlFor={`${uid}-completion-note`} className="mt-3 block text-sm font-medium text-slate-900">
                Note <span className="font-normal text-slate-500">(optional)</span>
              </label>
              <textarea
                id={`${uid}-completion-note`}
                value={note}
                disabled={pending || !task.completionReadiness.ready}
                onChange={(event) => setNote(event.target.value)}
                rows={3}
                className="mt-2 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:bg-slate-50 disabled:text-slate-400"
              />
              {!task.completionReadiness.ready && (
                <p className="mt-2 text-sm text-slate-600">
                  Complete the missing requirement before this outcome can be saved.
                </p>
              )}
              <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    setOutcome("");
                    setNote("");
                    setHandoverChoice("");
                  }}
                  className={secondaryButtonClass}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={pending || !task.completionReadiness.ready}
                  onClick={() => void submitCompletion()}
                  className={primaryButtonClass}
                >
                  {pendingAction === "complete" ? "Saving…" : completionLabel}
                </button>
              </div>
            </div>
          )}
        </section>

        <section aria-labelledby={`${uid}-read`} className="mb-5 border-t border-slate-100 pt-4">
          <h3 id={`${uid}-read`} className="text-sm font-semibold text-slate-900">
            Mark as seen today
          </h3>
          <p className="mt-1 text-sm text-slate-600">
            This clears today&apos;s alert only for you. It does not complete the task.
          </p>
          {open && task.isDue ? (
            <div className="mt-3">
              <WorkTaskReadToggle
                stateKey={task.stateKey}
                expectedTaskVersion={versions.task}
                expectedStreamVersion={versions.stream}
                settingsVersion={versions.settings}
                readOn={task.alert.readOn}
                today={work.today}
              />
            </div>
          ) : (
            <p className="mt-2 text-sm text-slate-500">
              No due alert is active for this task today.
            </p>
          )}
        </section>

        <section aria-labelledby={`${uid}-assignment`} className="mb-5 border-t border-slate-100 pt-4">
          <h3 id={`${uid}-assignment`} className="text-sm font-semibold text-slate-900">
            Owner and responsibility
          </h3>
          <dl className="mt-3 space-y-2 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Current owner</dt>
              <dd className="text-right font-medium text-slate-800">{ownerLabel}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Responsibility</dt>
              <dd className="text-right font-medium text-slate-800">
                {RESPONSIBILITY_LABELS[task.responsibility]}
              </dd>
            </div>
          </dl>
          {task.assignment.staffingGap ? (
            <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
              No active team member currently covers this responsibility. An admin can update coverage in reminder settings.
            </p>
          ) : (
            <p className="mt-3 text-sm text-slate-600">
              Can take this work: {eligiblePeople.map((entry) => entry.fullName ?? "Unnamed team member").join(", ")}
            </p>
          )}
          {isAdmin && open && (
            <div className="mt-4 space-y-3">
              <details className="group rounded-lg border border-slate-200">
                <summary className="flex min-h-11 cursor-pointer list-none items-center px-3 text-sm font-medium text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 [&::-webkit-details-marker]:hidden">
                  Change owner for this reminder
                </summary>
                <div className="border-t border-slate-100 p-3">
                  <p className="text-xs text-slate-500">
                    <span className="font-medium text-slate-700">Scope:</span> only this reminder changes. Other work for this customer keeps its current owner.
                  </p>
                  <label htmlFor={`${uid}-assignment-choice`} className="mt-3 block text-sm font-medium text-slate-900">
                    New owner
                  </label>
                  <select
                    id={`${uid}-assignment-choice`}
                    value={assignmentChoice}
                    disabled={pending}
                    onChange={(event) => setAssignmentChoice(event.target.value)}
                    className={`${inputClass} mt-2`}
                  >
                    <option value="shared">Shared queue</option>
                    {eligiblePeople.map((entry) => (
                      <option key={entry.profileId} value={entry.profileId}>
                        {entry.fullName ?? "Unnamed team member"}
                      </option>
                    ))}
                    {task.assignment.assigneeProfileId &&
                      !task.assignment.eligibleProfileIds.includes(task.assignment.assigneeProfileId) && (
                        <option value={task.assignment.assigneeProfileId}>
                          {nameOf(task.assignment.assigneeProfileId)} (current)
                        </option>
                      )}
                  </select>
                  <p className="mt-2 text-xs text-slate-500">
                    Choosing Shared queue removes this reminder from Mine until someone claims it.
                  </p>
                  <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => setAssignmentChoice(task.assignment.assigneeProfileId ?? "shared")}
                      className={secondaryButtonClass}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() =>
                        void perform(
                          "assign",
                          () =>
                            assignReminderWorkTask({
                              ...referenceInput(),
                              assigneeProfileId:
                                assignmentChoice === "shared" ? null : assignmentChoice,
                            }),
                          "Reminder assignment saved",
                        )
                      }
                      className={primaryButtonClass}
                    >
                      {pendingAction === "assign" ? "Saving…" : "Save reminder owner"}
                    </button>
                  </div>
                </div>
              </details>

              <details className="group rounded-lg border border-slate-200">
                <summary className="flex min-h-11 cursor-pointer list-none items-center px-3 text-sm font-medium text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 [&::-webkit-details-marker]:hidden">
                  Move this type of work
                </summary>
                <div className="border-t border-slate-100 p-3">
                  <p className="text-xs text-slate-500">
                    <span className="font-medium text-slate-700">Scope:</span> current and future {RESPONSIBILITY_LABELS[task.responsibility]} work for this record uses the selected owner unless a reminder has its own owner choice.
                  </p>
                  <label htmlFor={`${uid}-stream-choice`} className="mt-3 block text-sm font-medium text-slate-900">
                    New owner for this type of work
                  </label>
                  <select
                    id={`${uid}-stream-choice`}
                    value={streamChoice}
                    disabled={pending}
                    onChange={(event) => setStreamChoice(event.target.value)}
                    className={`${inputClass} mt-2`}
                  >
                    <option value="">Choose a target</option>
                    <option value="shared">Shared queue</option>
                    {eligiblePeople.map((entry) => (
                      <option key={entry.profileId} value={entry.profileId}>
                        {entry.fullName ?? "Unnamed team member"}
                      </option>
                    ))}
                  </select>
                  <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => setStreamChoice("")}
                      className={secondaryButtonClass}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={pending || !streamChoice}
                      onClick={() =>
                        void perform(
                          "handover-stream",
                          () =>
                            handOverReminderWorkStream({
                              ...referenceInput(),
                              assigneeProfileId:
                                streamChoice === "shared" ? null : streamChoice,
                            }),
                          "Future work handover saved",
                        )
                      }
                      className={primaryButtonClass}
                    >
                      {pendingAction === "handover-stream" ? "Saving…" : "Save future owner"}
                    </button>
                  </div>
                </div>
              </details>
            </div>
          )}
        </section>

        <details className="group mb-5 rounded-lg border border-slate-200">
          <summary className="flex min-h-11 cursor-pointer list-none items-center px-3 text-sm font-medium text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 [&::-webkit-details-marker]:hidden">
            Timing details
          </summary>
          <div className="border-t border-slate-100 p-3">
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs text-slate-500">Anchor date</dt>
                <dd className="font-medium text-slate-800">{task.anchorDate}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">First deadline</dt>
                <dd className="font-medium text-slate-800">{task.initialDueOn}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Current deadline</dt>
                <dd className="font-medium text-slate-800">{task.dueOn}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Days since anchor</dt>
                <dd className="font-medium text-slate-800">
                  {task.elapsedDays} {task.elapsedDays === 1 ? "day" : "days"}
                </dd>
              </div>
            </dl>
            <p className="mt-3 text-sm text-slate-600">
              {scheduleBasis(task, milestoneDef?.offsetDays ?? null)}
            </p>
            {task.escalated && open && (
              <p className="mt-2 text-sm text-slate-600">
                Because this is overdue, the configured admin also sees it until they mark it as seen.
              </p>
            )}
          </div>
        </details>

        <section aria-labelledby={`${uid}-timeline`} className="border-t border-slate-100 pt-4">
          <h3 id={`${uid}-timeline`} className="text-sm font-semibold text-slate-900">
            Task timeline
          </h3>
          <ol className="mt-3 space-y-3">
            {timeline.map((row) => {
              const state = timelineState(row);
              const current = row.stateKey === task.stateKey;
              const label = work.milestones.find(
                (milestone) => milestone.milestone === row.milestone,
              )?.label ?? row.action;
              const content = (
                <>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900">{label}</p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {label === row.action ? `due ${row.dueOn}` : `${row.action} · due ${row.dueOn}`}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className={`text-sm font-medium ${state.overdue ? "text-red-600" : "text-slate-800"}`}>
                        {state.label}
                      </p>
                      <p className={`mt-0.5 text-xs ${state.overdue ? "text-red-600" : "text-slate-500"}`}>
                        {state.detail}
                      </p>
                    </div>
                  </div>
                </>
              );
              return (
                <li key={row.stateKey} className="relative pl-5">
                  <span
                    aria-hidden
                    className={`absolute left-0 top-1.5 h-2.5 w-2.5 rounded-full ${
                      row.completion.status === "completed"
                        ? "bg-emerald-500"
                        : state.overdue
                          ? "bg-red-600"
                          : row.isDue
                            ? "bg-teal-600"
                            : "bg-slate-300"
                    }`}
                  />
                  {current || !onSelectTask ? (
                    <div className={current ? "rounded-lg bg-teal-50 p-2" : "p-2"}>{content}</div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSelectTask(row.stateKey)}
                      className="min-h-11 w-full rounded-lg p-2 text-left hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                    >
                      {content}
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      </div>
    </div>
  );
}
