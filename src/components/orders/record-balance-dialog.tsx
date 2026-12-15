"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useSyncExternalStore, useTransition } from "react";
import { toast } from "sonner";

import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { DialogActionBar } from "@/components/forms/form-action-bar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { recordBalancePayment } from "@/lib/actions/order-payments";
import { formatSgd } from "@/lib/money";
import type { RecordBalancePaymentResult } from "@/lib/payments/balance";

import {
  dollarsFromCents,
  parsePaymentAmountCents,
  todaySingapore,
} from "./payment-form-utils";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";
const INPUT =
  "mt-1 w-full rounded border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-teal-500";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STORAGE_PREFIX = "drapeworks:balance-submission:v1:";
const SUBMISSION_STORAGE_EVENT = "drapeworks:balance-submission-storage-changed";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function balanceSubmissionStorageKey(orderId: string): string {
  return `${STORAGE_PREFIX}${orderId}`;
}

export function storedSubmissionKeyForReuse(storage: StorageLike, orderId: string): string | null {
  const stored = storage.getItem(balanceSubmissionStorageKey(orderId));
  return stored && UUID_PATTERN.test(stored) ? stored : null;
}

function notifySubmissionKeyStorage(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(SUBMISSION_STORAGE_EVENT));
}

export function rememberSubmissionKey(storage: StorageLike, orderId: string, submissionKey: string): void {
  storage.setItem(balanceSubmissionStorageKey(orderId), submissionKey);
  notifySubmissionKeyStorage();
}

export function clearSubmissionKey(storage: StorageLike, orderId: string): void {
  storage.removeItem(balanceSubmissionStorageKey(orderId));
  notifySubmissionKeyStorage();
}

export function chooseSubmissionKeyForAttempt({
  storedKey,
  useFallbackKey,
  fallbackKey,
  generateKey,
}: {
  storedKey: string | null;
  useFallbackKey: boolean;
  fallbackKey: string | null;
  generateKey: () => string;
}): string {
  if (storedKey) return storedKey;
  if (useFallbackKey && fallbackKey) return fallbackKey;
  return generateKey();
}

function subscribeToSubmissionKeyStorage(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SUBMISSION_STORAGE_EVENT, listener);
  return () => window.removeEventListener(SUBMISSION_STORAGE_EVENT, listener);
}

function storedSessionSubmissionKey(orderId: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return storedSubmissionKeyForReuse(window.sessionStorage, orderId);
  } catch {
    return null;
  }
}

function emptySubmissionKeySnapshot(): null {
  return null;
}

export type BalanceSubmissionHint = {
  key: string;
  state: string;
  voided: boolean;
  reference: string | null;
};

export function balanceSubmissionRecoveryMessage(row: BalanceSubmissionHint): string {
  if (row.voided) {
    return "An earlier balance receipt submission was voided. Review it before deciding whether to record a new receipt.";
  }
  if (row.state === "linked") {
    return row.reference
      ? `An earlier balance receipt submission is already recorded (${row.reference}). Review it before recording another.`
      : "An earlier balance receipt submission is already recorded in the CRM. Review it before recording another.";
  }
  if (row.state === "pending") {
    return "An earlier balance receipt submission is still being recorded. Refresh — no second payment will be created.";
  }
  if (row.state === "uncertain") {
    return "An earlier balance receipt submission is unconfirmed in Zoho. Use Check again — no second payment will be created.";
  }
  if (row.state === "released") {
    return "An earlier balance receipt was not sent to Zoho. Submit the same amount, date and note to retry it safely.";
  }
  return "An earlier balance receipt submission needs review before recording another one.";
}

export function balanceSubmissionRecoveryForKey(
  key: string | null,
  submissions: readonly BalanceSubmissionHint[],
): { row: BalanceSubmissionHint | null; message: string } | null {
  if (!key) return null;
  const normalizedKey = key.toLowerCase();
  const row = submissions.find((submission) => submission.key.toLowerCase() === normalizedKey) ?? null;
  return {
    row,
    message: row
      ? balanceSubmissionRecoveryMessage(row)
      : "An earlier balance receipt submission was interrupted before its outcome was confirmed. If it is not listed below, submit the same amount, date and note; the CRM will treat it as the same safe retry.",
  };
}

export function BalanceSubmissionRecovery({
  orderId,
  submissions,
}: {
  orderId: string;
  submissions: readonly BalanceSubmissionHint[];
}) {
  const savedKey = useSyncExternalStore(
    subscribeToSubmissionKeyStorage,
    () => storedSessionSubmissionKey(orderId),
    emptySubmissionKeySnapshot,
  );
  const recovery = balanceSubmissionRecoveryForKey(savedKey, submissions);

  if (!recovery) return null;

  return (
    <div role="status" className="mb-4 rounded border border-sky-200 bg-sky-50 p-3 text-sm text-sky-900">
      <p>{recovery.message}</p>
      <button
        type="button"
        onClick={() => {
          try {
            clearSubmissionKey(sessionStorage, orderId);
          } catch {
            // Storage is optional; dismissing only affects this browser tab.
          }
        }}
        className="mt-2 inline-flex h-11 items-center rounded border border-sky-300 bg-white px-3 text-xs font-medium text-sky-900 hover:bg-sky-100 sm:h-8"
      >
        Acknowledge and use a new receipt
      </button>
    </div>
  );
}

export function balanceAmountError(amountCents: number | null, outstandingCents: number): string | null {
  if (amountCents === null || amountCents <= 0) {
    return "Enter an amount above S$0, with at most 2 decimal places";
  }
  if (amountCents > outstandingCents) {
    return `That is more than the ${formatSgd(outstandingCents)} still owed. Record ${formatSgd(outstandingCents)} and handle the extra in Zoho Books.`;
  }
  return null;
}

export function balanceReceivedOnError(receivedOn: string, today: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedOn) || Number.isNaN(new Date(`${receivedOn}T00:00:00Z`).getTime())) {
    return "Enter a valid date";
  }
  if (receivedOn > today) return "The date cannot be after today";
  return null;
}

/**
 * What the dialog does with a server result: a refusal (or a released claim)
 * stays inline with the entered values kept; an uncertain claim closes with a
 * warning toast because the row now carries the state; success closes with a
 * success toast.
 */
export function balanceSubmitOutcome(
  result: RecordBalancePaymentResult,
): { action: "success"; reference: string | null } | { action: "uncertain"; message: string } | { action: "inline"; message: string } {
  if (result.ok) return { action: "success", reference: result.reference };
  if (result.state === "uncertain") return { action: "uncertain", message: result.error };
  return { action: "inline", message: result.error };
}

export function balanceSubmissionKeyDisposition(result: RecordBalancePaymentResult): "forget" | "retain" {
  return balanceSubmitOutcome(result).action === "success" ? "forget" : "retain";
}

export function recordBalanceInvoiceDescription(invoicePresent: boolean, invoiceNumber: string | null): string {
  if (!invoicePresent) {
    return "No Zoho invoice is linked; this is recorded in the CRM only.";
  }
  return invoiceNumber
    ? `Creates a PayNow payment on ${invoiceNumber} in Zoho Books. Already entered there? Use Check Zoho.`
    : "Creates a PayNow payment on the linked Zoho invoice in Zoho Books. Already entered there? Use Check Zoho.";
}

// 18C UI baseline item 5: amount defaults to the outstanding figure, the date
// defaults to today (Singapore) and cannot be later; refusals stay inline with
// the values kept; an uncertain Zoho result closes the dialog with a warning —
// the payment row carries the state.
export function RecordBalanceDialog({
  orderId,
  outstandingCents,
  invoiceNumber,
  invoicePresent,
  triggerClassName,
}: {
  orderId: string;
  outstandingCents: number;
  invoiceNumber: string | null;
  invoicePresent: boolean;
  triggerClassName?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [receivedOn, setReceivedOn] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [amountError, setAmountError] = useState<string | null>(null);
  const [dateError, setDateError] = useState<string | null>(null);
  const [submissionConflict, setSubmissionConflict] = useState(false);
  const [pending, startTransition] = useTransition();
  const submissionKeyRef = useRef<string | null>(null);
  const storagePersistFailedRef = useRef(false);
  const errorRef = useRevealOnShow<HTMLDivElement>(error);

  const amountCents = parsePaymentAmountCents(amount);
  const today = todaySingapore();

  function show() {
    setAmount(dollarsFromCents(outstandingCents));
    setReceivedOn(todaySingapore());
    setNote("");
    setError(null);
    setAmountError(null);
    setDateError(null);
    setOpen(true);
  }

  function close() {
    if (pending) return;
    setOpen(false);
  }

  function validate(): { amountCents: number; receivedOn: string } | null {
    const amountMessage = balanceAmountError(amountCents, outstandingCents);
    const dateMessage = balanceReceivedOnError(receivedOn, todaySingapore());
    setAmountError(amountMessage);
    setDateError(dateMessage);
    if (amountMessage || dateMessage) {
      const id = amountMessage ? "record-balance-amount" : "record-balance-date";
      requestAnimationFrame(() => document.getElementById(id)?.focus());
      return null;
    }
    return { amountCents: amountCents!, receivedOn };
  }

  function submissionKey(): string {
    let reused: string | null = null;
    let storageAvailable = true;
    try {
      reused = storedSubmissionKeyForReuse(sessionStorage, orderId);
    } catch {
      storageAvailable = false;
    }
    const key = chooseSubmissionKeyForAttempt({
      storedKey: reused,
      useFallbackKey: !storageAvailable || storagePersistFailedRef.current,
      fallbackKey: submissionKeyRef.current,
      generateKey: () => crypto.randomUUID(),
    });
    submissionKeyRef.current = key;
    return key;
  }

  function persistSubmissionKey(key: string): boolean {
    try {
      rememberSubmissionKey(sessionStorage, orderId, key);
      return true;
    } catch {
      // Storage is optional; the server-side submission row remains authoritative.
      return false;
    }
  }

  function forgetSubmissionKey() {
    try {
      clearSubmissionKey(sessionStorage, orderId);
    } catch {
      // Storage is optional; the server-side submission row remains authoritative.
    }
    submissionKeyRef.current = null;
    storagePersistFailedRef.current = false;
  }

  function startNewReceipt() {
    forgetSubmissionKey();
    setSubmissionConflict(false);
    setError(null);
  }

  function submit() {
    const valid = validate();
    if (!valid) return;
    setError(null);
    setSubmissionConflict(false);
    const key = submissionKey();
    storagePersistFailedRef.current = !persistSubmissionKey(key);
    startTransition(async () => {
      try {
        const result = await recordBalancePayment({
          orderId,
          amountCents: valid.amountCents,
          receivedOn: valid.receivedOn,
          note: note.trim() ? note.trim() : undefined,
          submissionKey: key,
        });
        if (balanceSubmissionKeyDisposition(result) === "forget") {
          forgetSubmissionKey();
        }
        const outcome = balanceSubmitOutcome(result);
        if (outcome.action === "inline") {
          setSubmissionConflict(!result.ok && result.submissionConflict === true);
          setError(outcome.message);
          return;
        }
        setOpen(false);
        if (outcome.action === "uncertain") {
          toast.warning(outcome.message);
        } else {
          toast.success(
            outcome.reference
              ? `Balance ${formatSgd(valid.amountCents)} recorded (${outcome.reference})`
              : `Balance ${formatSgd(valid.amountCents)} recorded in the CRM`,
          );
        }
        router.refresh();
      } catch {
        setError("Could not record the balance. Please try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={show}
        className={
          triggerClassName ??
          "inline-flex h-11 items-center justify-center rounded bg-teal-600 px-3 text-sm font-medium text-white hover:bg-teal-700 sm:h-9"
        }
      >
        Record balance
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && pending) return;
          setOpen(next);
        }}
      >
        <DialogContent showCloseButton={!pending} className="sm:max-w-lg max-h-[85dvh] overflow-y-auto [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7 md:scroll-pb-24">
          <DialogHeader>
            <DialogTitle>Record balance</DialogTitle>
            <DialogDescription>
              {recordBalanceInvoiceDescription(invoicePresent, invoiceNumber)}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              submit();
            }}
            onChange={(event) => event.stopPropagation()}
            className="space-y-4"
          >
            <div>
              <Label htmlFor="record-balance-amount" className={LABEL}>
                Amount (SGD)
              </Label>
              <input
                id="record-balance-amount"
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(event) => {
                  setAmount(event.target.value);
                  setAmountError(null);
                }}
                aria-invalid={amountError ? true : undefined}
                aria-describedby={
                  amountError ? "record-balance-amount-error" : "record-balance-amount-help"
                }
                className={INPUT}
              />
              {amountError ? (
                <p id="record-balance-amount-error" role="alert" className="mt-1 text-xs text-red-600">
                  {amountError}
                </p>
              ) : (
                <p id="record-balance-amount-help" className="mt-1 text-xs text-slate-500">
                  Outstanding {formatSgd(outstandingCents)}
                </p>
              )}
            </div>
            <div>
              <Label htmlFor="record-balance-date" className={LABEL}>
                Received on
              </Label>
              <input
                id="record-balance-date"
                type="date"
                value={receivedOn}
                max={today}
                onChange={(event) => {
                  setReceivedOn(event.target.value);
                  setDateError(null);
                }}
                aria-invalid={dateError ? true : undefined}
                aria-describedby={dateError ? "record-balance-date-error" : undefined}
                className={INPUT}
              />
              {dateError ? (
                <p id="record-balance-date-error" role="alert" className="mt-1 text-xs text-red-600">
                  {dateError}
                </p>
              ) : null}
            </div>
            <div>
              <Label htmlFor="record-balance-note" className={LABEL}>
                Note (optional)
              </Label>
              <Textarea
                id="record-balance-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                maxLength={500}
                rows={3}
                className="mt-1 border-slate-200"
              />
            </div>

            {error ? (
              <div
                ref={errorRef}
                role="alert"
                tabIndex={-1}
                className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none"
              >
                <p>{error}</p>
                {submissionConflict ? (
                  <button
                    type="button"
                    onClick={startNewReceipt}
                    disabled={pending}
                    className="mt-2 rounded border border-red-300 bg-white px-2 py-1 text-xs font-medium text-red-800 hover:bg-red-100"
                  >
                    Start a new receipt
                  </button>
                ) : null}
              </div>
            ) : null}

            <DialogActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pt-1">
              <Button type="button" variant="ghost" onClick={close} disabled={pending} className="h-11 sm:h-8">
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={pending}
                className="bg-teal-600 hover:bg-teal-700 text-white h-11 sm:h-8"
              >
                {pending
                  ? invoicePresent ? "Recording in Zoho…" : "Recording…"
                  : `Record ${amountCents !== null && amountCents > 0 ? formatSgd(amountCents) : "balance"}`}
              </Button>
            </DialogActionBar>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
