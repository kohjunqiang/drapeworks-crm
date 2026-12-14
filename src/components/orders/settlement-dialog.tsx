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
import { recordSettlement } from "@/lib/actions/order-payments";
import { formatSgd } from "@/lib/money";

import { paymentReasonError } from "./payment-form-utils";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";

// 18C UI baseline item 8: an admin can close a small outstanding balance
// without a payment — CRM only, never written to Zoho — with a required reason.
export function SettlementDialog({
  orderId,
  outstandingCents,
  hasInvoice,
  triggerClassName,
}: {
  orderId: string;
  outstandingCents: number;
  hasInvoice: boolean;
  triggerClassName?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={
          triggerClassName ??
          "inline-flex h-11 items-center justify-center rounded px-1 text-sm font-medium text-teal-700 hover:text-teal-800 sm:h-9"
        }
      >
        Record settlement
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
            <SettlementForm
              orderId={orderId}
              outstandingCents={outstandingCents}
              hasInvoice={hasInvoice}
              pending={pending}
              startTransition={startTransition}
              onClose={() => setOpen(false)}
              onSettled={() => {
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

function SettlementForm({
  orderId,
  outstandingCents,
  hasInvoice,
  pending,
  startTransition,
  onClose,
  onSettled,
}: {
  orderId: string;
  outstandingCents: number;
  hasInvoice: boolean;
  pending: boolean;
  startTransition: TransitionStartFunction;
  onClose: () => void;
  onSettled: () => void;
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
        const result = await recordSettlement({ orderId, reason: reason.trim() });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success(result.message);
        onSettled();
      } catch {
        setError("Could not record the settlement. Please try again.");
      }
    });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Record settlement</DialogTitle>
        <DialogDescription>
          Close {formatSgd(outstandingCents)} without a payment. If the customer paid, use Record balance.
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
        <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          Closes the balance in the CRM only.
          {hasInvoice ? ` The Zoho invoice will still show ${formatSgd(outstandingCents)} unpaid.` : ""}
        </p>

        <div>
          <Label htmlFor="settlement-reason" className={LABEL}>
            Reason
          </Label>
          <Textarea
            id="settlement-reason"
            ref={reasonRef}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setReasonError(null);
            }}
            maxLength={500}
            rows={3}
            aria-invalid={reasonError ? true : undefined}
            aria-describedby={reasonError ? "settlement-reason-error" : undefined}
            className="mt-1 border-slate-200"
          />
          {reasonError ? (
            <p id="settlement-reason-error" role="alert" className="mt-1 text-xs text-red-600">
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
            {pending ? "Settling…" : `Settle ${formatSgd(outstandingCents)}`}
          </Button>
        </DialogActionBar>
      </form>
    </>
  );
}
