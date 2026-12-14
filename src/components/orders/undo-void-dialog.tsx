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
import { restoreVoidedPayment } from "@/lib/actions/order-payments";
import { formatSgd } from "@/lib/money";

import { paymentReasonError } from "./payment-form-utils";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";

// C11 / UI item 3: shown on voided rows that were linked when they were voided
// (see canUndoVoid in payment-form-utils); the server stays the judge and any
// refusal comes back inline.
export function UndoVoidDialog({
  paymentId,
  kind,
  amountCents,
}: {
  paymentId: string;
  kind: string;
  amountCents: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Undo void of ${kind} ${formatSgd(amountCents)}`}
        className="min-h-11 px-1 text-sm font-medium text-teal-700 hover:text-teal-800 sm:min-h-0"
      >
        Undo void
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
            <UndoVoidForm
              paymentId={paymentId}
              kind={kind}
              amountCents={amountCents}
              pending={pending}
              startTransition={startTransition}
              onClose={() => setOpen(false)}
              onRestored={() => {
                setOpen(false);
                router.refresh();
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function UndoVoidForm({
  paymentId,
  kind,
  amountCents,
  pending,
  startTransition,
  onClose,
  onRestored,
}: {
  paymentId: string;
  kind: string;
  amountCents: number;
  pending: boolean;
  startTransition: TransitionStartFunction;
  onClose: () => void;
  onRestored: () => void;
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
        const result = await restoreVoidedPayment({ paymentId, reason: reason.trim() });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success(result.message);
        onRestored();
      } catch {
        setError("Could not restore the payment. Please try again.");
      }
    });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Undo void</DialogTitle>
        <DialogDescription>
          Restore the voided {kind} of {formatSgd(amountCents)} so it counts towards what the customer has paid.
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
          <Label htmlFor={`undo-void-reason-${paymentId}`} className={LABEL}>
            Reason
          </Label>
          <Textarea
            id={`undo-void-reason-${paymentId}`}
            ref={reasonRef}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setReasonError(null);
            }}
            maxLength={500}
            rows={3}
            aria-invalid={reasonError ? true : undefined}
            aria-describedby={reasonError ? `undo-void-reason-error-${paymentId}` : undefined}
            className="mt-1 border-slate-200"
          />
          {reasonError ? (
            <p id={`undo-void-reason-error-${paymentId}`} role="alert" className="mt-1 text-xs text-red-600">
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
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            disabled={pending}
            className="h-11 sm:h-8"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={pending}
            className="bg-teal-600 hover:bg-teal-700 text-white h-11 sm:h-8"
          >
            {pending ? "Restoring…" : "Undo void"}
          </Button>
        </DialogActionBar>
      </form>
    </>
  );
}
