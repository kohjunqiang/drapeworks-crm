"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type TransitionStartFunction } from "react";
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
import { voidPayment } from "@/lib/actions/order-payments";
import { formatSgd } from "@/lib/money";

import { paymentReasonError } from "./payment-form-utils";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";

function focusMoneyHeading() {
  requestAnimationFrame(() => document.getElementById("order-money-heading")?.focus());
}

/** The warning line for the row being voided, when one applies. */
export function voidWarning(payment: {
  state: string;
  zohoPaymentNumber: string | null;
}): string | null {
  if (payment.state === "pending" || payment.state === "uncertain") {
    return "Never confirmed — check Zoho Books; adopt it afterwards if it exists.";
  }
  if (payment.zohoPaymentNumber) {
    return `CRM only — reverse ${payment.zohoPaymentNumber} in Zoho Books yourself.`;
  }
  return null;
}

// 18C UI baseline item 7: the void always carries a reason; the success toast
// shows the server's message for 10 seconds (it may say the payment was linked
// instead of voided); focus returns to the block heading afterwards.
export function VoidPaymentDialog({
  paymentId,
  kind,
  amountCents,
  state,
  zohoPaymentNumber,
}: {
  paymentId: string;
  kind: string;
  amountCents: number;
  state: string;
  zohoPaymentNumber: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Void ${kind} ${formatSgd(amountCents)}`}
        className="min-h-11 px-1 text-sm font-medium text-red-600 hover:text-red-700 sm:min-h-0"
      >
        Void
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && pending) return;
          setOpen(next);
        }}
      >
        <DialogContent showCloseButton={!pending} className="sm:max-w-md max-h-[85dvh] overflow-y-auto [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7 md:scroll-pb-24">
          {open ? (
            <VoidPaymentForm
              paymentId={paymentId}
              kind={kind}
              amountCents={amountCents}
              state={state}
              zohoPaymentNumber={zohoPaymentNumber}
              pending={pending}
              startTransition={startTransition}
              onClose={() => setOpen(false)}
              onVoided={() => {
                setOpen(false);
                router.refresh();
                focusMoneyHeading();
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function VoidPaymentForm({
  paymentId,
  kind,
  amountCents,
  state,
  zohoPaymentNumber,
  pending,
  startTransition,
  onClose,
  onVoided,
}: {
  paymentId: string;
  kind: string;
  amountCents: number;
  state: string;
  zohoPaymentNumber: string | null;
  pending: boolean;
  startTransition: TransitionStartFunction;
  onClose: () => void;
  onVoided: () => void;
}) {
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRevealOnShow<HTMLDivElement>(error);
  const reasonRef = useRef<HTMLTextAreaElement>(null);

  // The reason is the one required field, so it takes focus when the dialog opens.
  useEffect(() => {
    reasonRef.current?.focus();
  }, []);

  const warning = voidWarning({ state, zohoPaymentNumber });

  function submit() {
    const message = paymentReasonError(reason);
    setReasonError(message);
    if (message) {
      requestAnimationFrame(() => reasonRef.current?.focus());
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        const result = await voidPayment({ paymentId, reason: reason.trim() });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success(result.message, { duration: 10000 });
        onVoided();
      } catch {
        setError("Could not void the payment. Please try again.");
      }
    });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Void payment</DialogTitle>
        <DialogDescription>
          This payment stops counting towards what the customer has paid.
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
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
          <span className="font-medium capitalize text-slate-900">{kind}</span>{" "}
          <span className="whitespace-nowrap tabular-nums text-slate-900">{formatSgd(amountCents)}</span>
          {warning ? <p className="mt-1 text-xs text-slate-600">{warning}</p> : null}
        </div>

        <div>
          <Label htmlFor={`void-reason-${paymentId}`} className={LABEL}>
            Reason
          </Label>
          <Textarea
            id={`void-reason-${paymentId}`}
            ref={reasonRef}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setReasonError(null);
            }}
            maxLength={500}
            rows={3}
            aria-invalid={reasonError ? true : undefined}
            aria-describedby={reasonError ? `void-reason-error-${paymentId}` : undefined}
            className="mt-1 border-slate-200"
          />
          {reasonError ? (
            <p id={`void-reason-error-${paymentId}`} role="alert" className="mt-1 text-xs text-red-600">
              {reasonError}
            </p>
          ) : null}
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
          <Button type="button" variant="ghost" onClick={onClose} disabled={pending} className="h-11 sm:h-8">
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={pending}
            className="bg-red-600 hover:bg-red-700 text-white h-11 sm:h-8"
          >
            {pending ? "Voiding…" : "Void payment"}
          </Button>
        </DialogActionBar>
      </form>
    </>
  );
}
