"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import { DialogActionBar } from "@/components/forms/form-action-bar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { amendOrderPayment } from "@/lib/actions/orders";
import { formatSgd } from "@/lib/money";
import { halfDepositCents } from "@/lib/orders/payment-defaults";

type Props = {
  orderId: string;
  defaultQuotedCents: number;
  defaultDepositCents: number;
  depositIsZohoLinked: boolean;
  triggerClassName?: string;
};

function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

function cents(value: string): number | null {
  if (!/^\d+(?:\.\d{0,2})?$/.test(value.trim())) return null;
  return Math.round(Number(value) * 100);
}

export function EditPaymentDialog({
  orderId,
  defaultQuotedCents,
  defaultDepositCents,
  depositIsZohoLinked,
  triggerClassName,
}: Props) {
  const [open, setOpen] = useState(false);
  const [quoted, setQuoted] = useState(dollars(defaultQuotedCents));
  const [deposit, setDeposit] = useState(dollars(defaultDepositCents));
  const [depositEdited, setDepositEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const parsedQuoted = cents(quoted);
  const parsedDeposit = cents(deposit);
  const hiddenDepositError =
    depositIsZohoLinked && parsedQuoted != null && parsedDeposit != null && parsedQuoted < parsedDeposit
      ? `The price can't go below the deposit (${formatSgd(parsedDeposit)}).`
      : null;
  const valid =
    parsedQuoted != null &&
    parsedDeposit != null &&
    parsedDeposit <= parsedQuoted;

  function show() {
    setQuoted(dollars(defaultQuotedCents));
    setDeposit(dollars(defaultDepositCents));
    setDepositEdited(false);
    setError(null);
    setOpen(true);
  }

  function changeQuoted(value: string) {
    setQuoted(value);
    setError(null);
    if (depositEdited || depositIsZohoLinked) return;
    const amount = cents(value);
    setDeposit(amount == null ? "" : dollars(halfDepositCents(amount)));
  }

  function save() {
    if (!valid || parsedQuoted == null || parsedDeposit == null) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await amendOrderPayment({
          orderId,
          quotedCents: parsedQuoted,
          depositCents: parsedDeposit,
        });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success(depositIsZohoLinked ? "Price updated" : "Payment amounts updated");
        setOpen(false);
      } catch {
        setError("Could not update payment. Refresh and try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={show}
        className={`text-xs font-medium text-teal-700 underline hover:text-teal-800 ${triggerClassName ?? ""}`}
      >
        Edit
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md md:scroll-pb-24">
          <DialogHeader>
            <DialogTitle>{depositIsZohoLinked ? "Edit price" : "Edit payment"}</DialogTitle>
            <DialogDescription>
              {depositIsZohoLinked
                ? "Correct the agreed quote. The Zoho deposit must be corrected in Zoho Books."
                : "Correct the agreed quote or deposit received. The change will be recorded in the order timeline."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <label className="block text-sm font-medium text-slate-700">
              Quoted amount (SGD)
              <input
                type="text"
                inputMode="decimal"
                value={quoted}
                onChange={(event) => changeQuoted(event.target.value)}
                className="mt-1 w-full rounded border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-teal-500"
              />
            </label>
            {!depositIsZohoLinked && (
              <label className="block text-sm font-medium text-slate-700">
                Deposit paid (SGD)
                <input
                  type="text"
                  inputMode="decimal"
                  value={deposit}
                  onChange={(event) => {
                    setDepositEdited(true);
                    setDeposit(event.target.value);
                    setError(null);
                  }}
                  className="mt-1 w-full rounded border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-teal-500"
                />
              </label>
            )}
            {!valid && (
              <p className="text-xs text-red-600">
                {hiddenDepositError ?? "Enter valid amounts; the deposit cannot exceed the quote."}
              </p>
            )}
            {error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null}
            <DialogActionBar className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={pending}
                className="px-3 py-2 text-sm text-slate-600 hover:text-slate-900"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={save}
                disabled={pending || !valid}
                className="rounded bg-orange-600 px-4 py-2 text-sm font-medium text-white hover:bg-orange-700 disabled:bg-slate-300"
              >
                {pending ? "Saving…" : depositIsZohoLinked ? "Save price" : "Save payment"}
              </button>
            </DialogActionBar>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
