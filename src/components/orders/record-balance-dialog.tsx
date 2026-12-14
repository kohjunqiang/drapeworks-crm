"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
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

// 18C UI baseline item 5: amount defaults to the outstanding figure, the date
// defaults to today (Singapore) and cannot be later; refusals stay inline with
// the values kept; an uncertain Zoho result closes the dialog with a warning —
// the payment row carries the state.
export function RecordBalanceDialog({
  orderId,
  outstandingCents,
  invoiceNumber,
  triggerClassName,
}: {
  orderId: string;
  outstandingCents: number;
  invoiceNumber: string | null;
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
  const [pending, startTransition] = useTransition();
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

  function submit() {
    const valid = validate();
    if (!valid) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await recordBalancePayment({
          orderId,
          amountCents: valid.amountCents,
          receivedOn: valid.receivedOn,
          note: note.trim() ? note.trim() : undefined,
        });
        const outcome = balanceSubmitOutcome(result);
        if (outcome.action === "inline") {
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
              {invoiceNumber
                ? `Creates a PayNow payment on ${invoiceNumber} in Zoho Books. Already entered there? Use Check Zoho.`
                : "No Zoho invoice is linked; this is recorded in the CRM only."}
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
                {error}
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
                  ? invoiceNumber ? "Recording in Zoho…" : "Recording…"
                  : `Record ${amountCents !== null && amountCents > 0 ? formatSgd(amountCents) : "balance"}`}
              </Button>
            </DialogActionBar>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
