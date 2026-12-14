"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition, type TransitionStartFunction } from "react";
import { toast } from "sonner";

import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { AppSelect } from "@/components/ui/app-select";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { adoptZohoPayment, listUnknownZohoPayments } from "@/lib/actions/order-payments";
import { formatSgd } from "@/lib/money";
import type { UnknownZohoPayment } from "@/lib/payments/adjust";

const LABEL = "text-xs font-medium uppercase tracking-wide text-slate-500";

export type AdoptKind = "balance" | "other" | "deposit";

const KIND_LABELS: Record<AdoptKind, string> = {
  balance: "Balance",
  other: "Other",
  deposit: "Deposit",
};

/**
 * C10: Balance (default) / Other / Deposit. Deposit is offered only when the
 * order has a positive deposit and no live Zoho deposit row.
 */
export function adoptKindOptions({
  depositCents,
  hasLiveZohoDeposit,
}: {
  depositCents: number;
  hasLiveZohoDeposit: boolean;
}): { value: AdoptKind; label: string }[] {
  const options: { value: AdoptKind; label: string }[] = [
    { value: "balance", label: KIND_LABELS.balance },
    { value: "other", label: KIND_LABELS.other },
  ];
  if (depositCents > 0 && !hasLiveZohoDeposit) {
    options.push({ value: "deposit", label: KIND_LABELS.deposit });
  }
  return options;
}

/**
 * The note shown when adopting with this kind voids an entry already on the
 * order: a live legacy-checkbox balance row (Balance) or a live CRM-recorded
 * deposit row (Deposit).
 */
export function adoptSupersedeNote(
  kind: AdoptKind,
  existing: { legacyCheckboxCents: number; hasCrmDeposit: boolean },
): string | null {
  if (kind === "balance" && existing.legacyCheckboxCents > 0) {
    return `Replaces the ${formatSgd(existing.legacyCheckboxCents)} entry ticked as received at completion.`;
  }
  if (kind === "deposit" && existing.hasCrmDeposit) {
    return "Replaces the deposit recorded in the CRM.";
  }
  return null;
}

/**
 * Adopting must not take the order past what is still owed. Balance gets the
 * superseded checkbox row's amount back first (the server voids it in the same
 * step); Other is capped at the plain outstanding; Deposit is not capped.
 * Returns the disabled-reason, or null when the adopt can proceed.
 */
export function adoptOverOutstandingReason(
  kind: AdoptKind,
  amountCents: number,
  outstandingCents: number,
  legacyCheckboxCents: number,
): string | null {
  if (kind === "deposit") return null;
  const cap = outstandingCents + (kind === "balance" ? legacyCheckboxCents : 0);
  if (amountCents <= cap) return null;
  return `This is more than the ${formatSgd(cap)} still owed. Reconcile the difference in Zoho Books first.`;
}

export function adoptConfirmText(paymentNumber: string, amountCents: number): string {
  return `Adopt ${paymentNumber} for ${formatSgd(amountCents)}? Nothing is written to Zoho.`;
}

const SG_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Singapore",
});

function formatZohoDate(value: string | null): string {
  if (!value) return "No date";
  const parsed = new Date(`${value}T00:00:00+08:00`);
  return Number.isNaN(parsed.getTime()) ? value : SG_DATE.format(parsed);
}

// 18C UI baseline item 6: the dialog checks Zoho Books when it opens and lists
// the invoice payments the CRM is missing; each is adopted with a "Counts as"
// kind and an inline confirm — nothing is written to Zoho.
export function CheckZohoDialog({
  orderId,
  invoiceNumber,
  outstandingCents,
  depositCents,
  hasLiveZohoDeposit,
  hasCrmDeposit,
  legacyCheckboxCents,
  triggerClassName,
}: {
  orderId: string;
  invoiceNumber: string | null;
  outstandingCents: number;
  depositCents: number;
  hasLiveZohoDeposit: boolean;
  hasCrmDeposit: boolean;
  legacyCheckboxCents: number;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={
          triggerClassName ??
          "inline-flex h-11 items-center justify-center rounded border border-slate-300 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 sm:h-9"
        }
      >
        Check Zoho
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && pending) return;
          setOpen(next);
        }}
      >
        <DialogContent showCloseButton={!pending} className="sm:max-w-lg max-h-[85dvh] overflow-y-auto [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7 md:scroll-pb-24">
          {/* The content unmounts on close, so each opening checks fresh. */}
          {open ? (
            <CheckZohoContent
              orderId={orderId}
              invoiceNumber={invoiceNumber}
              outstandingCents={outstandingCents}
              depositCents={depositCents}
              hasLiveZohoDeposit={hasLiveZohoDeposit}
              hasCrmDeposit={hasCrmDeposit}
              legacyCheckboxCents={legacyCheckboxCents}
              pending={pending}
              startTransition={startTransition}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function CheckZohoContent({
  orderId,
  invoiceNumber,
  outstandingCents,
  depositCents,
  hasLiveZohoDeposit,
  hasCrmDeposit,
  legacyCheckboxCents,
  pending,
  startTransition,
  onClose,
}: {
  orderId: string;
  invoiceNumber: string | null;
  outstandingCents: number;
  depositCents: number;
  hasLiveZohoDeposit: boolean;
  hasCrmDeposit: boolean;
  legacyCheckboxCents: number;
  pending: boolean;
  startTransition: TransitionStartFunction;
  onClose: () => void;
}) {
  const [payments, setPayments] = useState<UnknownZohoPayment[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    listUnknownZohoPayments({ orderId })
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setPayments(result.payments);
          setLoadError(null);
        } else {
          setLoadError(result.error);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError("Could not check Zoho Books. Please try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [orderId, attempt]);

  const loading = payments === null && loadError === null;

  return (
    <>
      <DialogHeader>
        <DialogTitle>Check Zoho</DialogTitle>
        <DialogDescription>
          Payments on {invoiceNumber ?? "the linked invoice"} in Zoho Books that the CRM is missing.
          Adopting one records it here — nothing is written to Zoho.
        </DialogDescription>
      </DialogHeader>

      {loading ? (
        <p role="status" className="text-sm text-slate-500">Checking Zoho Books…</p>
      ) : null}

      {loadError ? (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          {loadError}
          <button
            type="button"
            className="ml-2 inline-flex min-h-11 items-center font-medium underline sm:min-h-0"
            onClick={() => {
              setPayments(null);
              setLoadError(null);
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </div>
      ) : null}

      {payments !== null && payments.length === 0 ? (
        <p className="text-sm text-slate-500">
          Zoho Books has no payments on {invoiceNumber ?? "this invoice"} that the CRM is missing.
        </p>
      ) : null}

      {payments !== null && payments.length > 0 ? (
        <ul className="space-y-3">
          {payments.map((payment) => (
            <UnknownPaymentCard
              key={payment.id}
              orderId={orderId}
              payment={payment}
              outstandingCents={outstandingCents}
              depositCents={depositCents}
              hasLiveZohoDeposit={hasLiveZohoDeposit}
              hasCrmDeposit={hasCrmDeposit}
              legacyCheckboxCents={legacyCheckboxCents}
              pending={pending}
              startTransition={startTransition}
              onAdopted={onClose}
            />
          ))}
        </ul>
      ) : null}
    </>
  );
}

function UnknownPaymentCard({
  orderId,
  payment,
  outstandingCents,
  depositCents,
  hasLiveZohoDeposit,
  hasCrmDeposit,
  legacyCheckboxCents,
  pending,
  startTransition,
  onAdopted,
}: {
  orderId: string;
  payment: UnknownZohoPayment;
  outstandingCents: number;
  depositCents: number;
  hasLiveZohoDeposit: boolean;
  hasCrmDeposit: boolean;
  legacyCheckboxCents: number;
  pending: boolean;
  startTransition: TransitionStartFunction;
  onAdopted: () => void;
}) {
  const router = useRouter();
  const options = adoptKindOptions({ depositCents, hasLiveZohoDeposit });
  const [kind, setKind] = useState<AdoptKind>("balance");
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRevealOnShow<HTMLDivElement>(error);

  const number = payment.number ?? payment.id;
  const activeKind = options.some((option) => option.value === kind) ? kind : "balance";
  const supersedeNote = adoptSupersedeNote(activeKind, { legacyCheckboxCents, hasCrmDeposit });
  const overReason = adoptOverOutstandingReason(
    activeKind,
    payment.amountCents,
    outstandingCents,
    legacyCheckboxCents,
  );

  function adopt() {
    setError(null);
    startTransition(async () => {
      try {
        const result = await adoptZohoPayment({ orderId, paymentId: payment.id, kind: activeKind });
        if (!result.ok) {
          setError(result.error);
          setConfirming(false);
          return;
        }
        toast.success(`Zoho payment ${number} adopted as ${KIND_LABELS[activeKind].toLowerCase()}`);
        onAdopted();
        router.refresh();
      } catch {
        setError("Could not adopt the Zoho payment. Please try again.");
        setConfirming(false);
      }
    });
  }

  return (
    <li className="rounded-lg border border-slate-200 p-3" data-zoho-payment-id={payment.id}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
        <span className="font-medium text-slate-900">{number}</span>
        <span className="whitespace-nowrap tabular-nums text-slate-900">{formatSgd(payment.amountCents)}</span>
      </div>
      <div className="mt-0.5 text-xs text-slate-500">
        {formatZohoDate(payment.date)}
        {payment.mode ? ` · ${payment.mode}` : ""}
      </div>
      {payment.reference ? (
        <div className="mt-0.5 break-all font-mono text-xs text-slate-500">{payment.reference}</div>
      ) : null}

      <div className="mt-2">
        <label htmlFor={`adopt-kind-${payment.id}`} className={LABEL}>
          Counts as
        </label>
        <div className="mt-1">
          <AppSelect
            id={`adopt-kind-${payment.id}`}
            value={activeKind}
            onChange={(value) => {
              setKind(value as AdoptKind);
              setConfirming(false);
              setError(null);
            }}
            options={options}
            triggerClassName="h-11 sm:h-9 w-full"
            disabled={pending}
          />
        </div>
      </div>

      {supersedeNote ? <p className="mt-2 text-xs text-slate-500">{supersedeNote}</p> : null}

      {confirming ? (
        <div
          role="group"
          aria-label={`Confirm adoption of ${number}`}
          className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
        >
          <p className="text-sm text-slate-800">{adoptConfirmText(number, payment.amountCents)}</p>
          <div className="mt-2 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setConfirming(false)}
              disabled={pending}
              className="h-11 sm:h-8"
            >
              Back
            </Button>
            <Button
              type="button"
              autoFocus
              onClick={adopt}
              disabled={pending}
              className="bg-teal-600 hover:bg-teal-700 text-white h-11 sm:h-8"
            >
              {pending ? "Adopting…" : "Adopt payment"}
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3">
          <Button
            type="button"
            onClick={() => {
              setError(null);
              setConfirming(true);
            }}
            disabled={Boolean(overReason)}
            aria-describedby={overReason ? `adopt-disabled-${payment.id}` : undefined}
            className="bg-teal-600 hover:bg-teal-700 text-white h-11 sm:h-8 w-full sm:w-auto"
          >
            Adopt
          </Button>
          {overReason ? (
            <p id={`adopt-disabled-${payment.id}`} className="mt-1 text-xs text-slate-500" data-testid="adopt-disabled-reason">{overReason}</p>
          ) : null}
        </div>
      )}

      {error ? (
        <div
          ref={errorRef}
          role="alert"
          tabIndex={-1}
          className="mt-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 outline-none"
        >
          {error}
        </div>
      ) : null}
    </li>
  );
}
