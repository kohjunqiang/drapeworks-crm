"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";

import { DialogActionBar } from "@/components/forms/form-action-bar";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { advanceOrderStatusUi } from "@/lib/actions/status";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { formatSgd } from "@/lib/money";
import { completionInvoiceMismatchMessage } from "@/lib/payments/completion-guard";
import {
  requiresLocalDelivery,
  SHIPMENT_CATEGORY_LABELS,
  type ShipmentValues,
} from "@/lib/logistics/shipments";
import {
  CompletionPhotoUploader,
  type CompletionPhoto,
} from "@/components/orders/completion-photo-uploader";

type CompletionMoney = {
  totalLabel: string;
  totalCents: number;
  paidCents: number;
  outstandingCents: number;
  inFlight: boolean;
  invoiceMismatch: boolean;
  invoicedCents: number | null;
  quotedCents: number;
  settled: boolean;
  isAdmin: boolean;
};

type Props = {
  orderId: string;
  currentStatus: FulfilmentStatus;
  atEnd: boolean;
  nextLabel?: string;
  /** Overrides the generic "Advance →" wording for workflow-specific actions. */
  ctaLabel?: string;
  /** Where to go after a successful advance. */
  advanceTo?: string;
  completionPhotos?: CompletionPhoto[];
  shipments?: ShipmentValues[];
  manifestRecoveryHref?: string;
  invoiceTotalCents?: number;
  depositCents?: number;
  legacy?: boolean;
  completionMoney?: CompletionMoney;
  /** Invoice-workspace handoff: confirm the recorded CRM deposit explicitly. */
  invoiceReviewedDeposit?: boolean;
  /** Fingerprint of the invoice review shown to the user (invoiceReviewedDeposit mode). */
  invoiceFingerprint?: string;
  /**
   * Invoice-workspace handoff: reloads the parent review after a failed
   * confirm so the user reviews fresh amounts before reopening the dialog.
   */
  onRefreshReview?: () => void;
};

const formatMoney = (cents: number) => new Intl.NumberFormat("en-SG", {
  style: "currency",
  currency: "SGD",
}).format(cents / 100);

export function AdvanceStatusButton({
  orderId,
  currentStatus,
  atEnd,
  nextLabel,
  ctaLabel,
  advanceTo,
  completionPhotos = [],
  shipments = [],
  manifestRecoveryHref,
  invoiceTotalCents = 0,
  depositCents = 0,
  legacy = true,
  completionMoney,
  invoiceReviewedDeposit = false,
  invoiceFingerprint,
  onRefreshReview,
}: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [balanceReceivedConfirmed, setBalanceReceivedConfirmed] = useState(false);
  const completingOrder = currentStatus === "installation_completed";
  const completingInstallation = currentStatus === "fulfilment";
  const useLegacyCompletion = completingOrder && (legacy || !completionMoney);
  const paymentCompletion = completingOrder && !legacy && completionMoney ? completionMoney : null;
  const completionBlocked = Boolean(paymentCompletion && (paymentCompletion.inFlight || paymentCompletion.invoiceMismatch || paymentCompletion.outstandingCents > 0));
  const [photoUploading, setPhotoUploading] = useState(false);
  const manifestMissing = [
    "sent_to_vendor",
    "sent_logistic",
    "shipping_sg",
  ].includes(currentStatus) && shipments.length === 0;
  const trackingIncomplete =
    currentStatus === "shipping_sg" &&
    shipments.some((shipment) =>
      !shipment.notNeeded && ((requiresLocalDelivery(shipment.category) &&
        !shipment.localDeliveryNumber?.trim()) ||
      !shipment.overseasFreightNumber?.trim() ||
      !shipment.arrivedCheckedAt));
  const trackingMode = currentStatus === "sent_to_vendor"
    ? "local" as const
    : currentStatus === "sent_logistic"
      ? "overseas" as const
      : null;
  const hasLocalShipments = shipments.some((shipment) =>
    requiresLocalDelivery(shipment.category));
  const directOnlyLocalStep = trackingMode === "local" && !hasLocalShipments;
  const [localNumbers, setLocalNumbers] = useState<Record<string, string>>(
    () => Object.fromEntries(shipments.map((shipment) => [
      shipment.category,
      shipment.localDeliveryNumber ?? "",
    ])),
  );
  const [overseasNumbers, setOverseasNumbers] = useState<Record<string, string>>(
    () => Object.fromEntries(shipments.map((shipment) => [
      shipment.category,
      shipment.overseasFreightNumber ?? "",
    ])),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);

  function resetShipmentNumbers() {
    setLocalNumbers(Object.fromEntries(shipments.map((shipment) => [
      shipment.category,
      shipment.localDeliveryNumber ?? "",
    ])));
    setOverseasNumbers(Object.fromEntries(shipments.map((shipment) => [
      shipment.category,
      shipment.overseasFreightNumber ?? "",
    ])));
    setFieldErrors({});
  }

  function goToPayments() {
    setOpen(false);
    window.setTimeout(() => {
      const block = document.getElementById("order-money");
      block?.scrollIntoView({ block: "start" });
      block?.focus();
    }, 0);
  }

  function goToInvoice() {
    setOpen(false);
    window.setTimeout(() => {
      document.getElementById("order-invoice-workspace")?.scrollIntoView({ block: "start" });
    }, 0);
  }

  function submit() {
    if (photoUploading) return;
    setActionError(null);
    if (useLegacyCompletion && !balanceReceivedConfirmed) {
      setActionError("Confirm that the remaining balance has been received before completing this order.");
      return;
    }
    if (completionBlocked) return;
    if (trackingMode) {
      const nextErrors: Record<string, string> = {};
      for (const shipment of shipments) {
        if (shipment.notNeeded) continue;
        if (
          requiresLocalDelivery(shipment.category) &&
          !localNumbers[shipment.category]?.trim()
        ) {
          nextErrors[`${shipment.category}-local`] = "Local delivery number is required.";
        }
        if (
          trackingMode === "overseas" &&
          !overseasNumbers[shipment.category]?.trim()
        ) {
          nextErrors[`${shipment.category}-overseas`] =
            "Overseas freight number is required.";
        }
      }
      const firstError = Object.keys(nextErrors)[0];
      if (firstError) {
        setFieldErrors(nextErrors);
        window.setTimeout(() => {
          document.getElementById(`advance-${firstError}`)?.focus();
        });
        return;
      }
    }
    startTransition(async () => {
      try {
        const result = await advanceOrderStatusUi({
          orderId,
          expectedStatus: currentStatus,
          note: note || undefined,
          balanceReceivedConfirmed: useLegacyCompletion ? balanceReceivedConfirmed : undefined,
          invoiceReviewedDeposit: invoiceReviewedDeposit || undefined,
          invoiceFingerprint: invoiceReviewedDeposit ? invoiceFingerprint : undefined,
          shipmentNumbers: trackingMode
              ? shipments.map((shipment) => ({
                category: shipment.category,
                localDeliveryNumber: requiresLocalDelivery(shipment.category)
                  ? (localNumbers[shipment.category] ?? "").trim()
                  : undefined,
                overseasFreightNumber: trackingMode === "overseas"
                  ? overseasNumbers[shipment.category].trim() || undefined
                  : undefined,
              }))
            : undefined,
        });
        if (!result.ok) {
          setActionError(result.error);
          toast.error(result.error);
          router.refresh();
          return;
        }
        toast.success(
          nextLabel ? `Advanced to ${nextLabel}` : "Status advanced",
        );
        setOpen(false);
        setNote("");
        setFieldErrors({});
        if (advanceTo) router.push(advanceTo);
      } catch (e) {
        const message = e instanceof Error ? e.message : "Advance failed";
        setActionError(message);
        toast.error(message);
        router.refresh();
      }
    });
  }

  if (atEnd) {
    return (
      <button
        id="advance-order-status"
        type="button"
        disabled
        className="px-3 py-1.5 text-xs sm:text-sm bg-slate-300 text-white rounded font-medium cursor-not-allowed"
      >
        Completed
      </button>
    );
  }

  if (manifestMissing && manifestRecoveryHref) {
    return (
      <Link
        href={manifestRecoveryHref}
        className="rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 sm:text-sm"
      >
        Review shipment orders
      </Link>
    );
  }

  return (
    <>
      <button
        id="advance-order-status"
        type="button"
        onClick={() => {
          resetShipmentNumbers();
          setActionError(null);
          setBalanceReceivedConfirmed(false);
          setOpen(true);
          if (completingOrder && !legacy) router.refresh();
        }}
        disabled={pending || trackingIncomplete || manifestMissing}
        className={`${invoiceReviewedDeposit ? "h-11 whitespace-normal px-4 leading-snug" : "px-3 py-1.5"} text-xs sm:text-sm bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded font-medium`}
      >
        {pending
          ? invoiceReviewedDeposit ? "Confirming deposit…" : currentStatus === "quotation_sent" ? "Verifying invoice & payment…" : "Saving…"
          : manifestMissing
            ? "No shipment orders found"
            : trackingIncomplete
              ? "Complete shipment arrivals first"
            : completingOrder ? (useLegacyCompletion ? "Confirm balance received" : "Complete order") : completingInstallation ? "Mark installation completed" : (ctaLabel ?? "Advance →")}
      </button>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && (pending || photoUploading)) return;
          setOpen(nextOpen);
        }}
      >
        <DialogContent className="sm:max-w-md md:scroll-pb-24">
          <DialogHeader>
            <DialogTitle>
              {invoiceReviewedDeposit
                ? "Confirm deposit received"
                : completingInstallation
                ? "Mark installation completed"
                : completingOrder
                ? (useLegacyCompletion ? "Confirm remaining balance received" : "Complete order")
                : directOnlyLocalStep
                ? "Continue direct shipments"
                : trackingMode === "local"
                  ? "Send to logistic partner"
              : trackingMode === "overseas"
                  ? "Mark as shipping to SG"
                  : currentStatus === "quotation_sent"
                    ? "Confirm deposit received"
                  : (ctaLabel ?? (nextLabel ? `Advance to ${nextLabel}` : "Advance status"))}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            {useLegacyCompletion && (
              <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-sm text-slate-700">
                  Installation is completed. Confirm the final amount, deposit collected, and receipt of the remaining balance to close this order.
                </p>
                <dl className="divide-y divide-amber-200 text-sm">
                  <div className="flex justify-between gap-3 py-2">
                    <dt>Final order amount</dt>
                    <dd className="font-semibold">{formatMoney(invoiceTotalCents)}</dd>
                  </div>
                  <div className="flex justify-between gap-3 py-2">
                    <dt>Deposit collected</dt>
                    <dd className="font-semibold">{formatMoney(depositCents)}</dd>
                  </div>
                  <div className="flex justify-between gap-3 py-2">
                    <dt>Remaining balance</dt>
                    <dd className="font-semibold">{formatMoney(Math.max(invoiceTotalCents - depositCents, 0))}</dd>
                  </div>
                </dl>
                <label className="flex items-start gap-2 text-sm font-medium text-slate-800">
                  <input
                    type="checkbox"
                    checked={balanceReceivedConfirmed}
                    onChange={(event) => setBalanceReceivedConfirmed(event.target.checked)}
                    disabled={pending}
                    className="mt-1"
                  />
                  I confirm the final order amount and deposit collected above are correct, and the remaining balance has been received in full.
                </label>
              </div>
            )}
            {paymentCompletion && (
              <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <dl className="divide-y divide-slate-200 text-sm">
                  <div className="flex justify-between gap-3 py-2">
                    <dt className="text-slate-600">{paymentCompletion.totalLabel}</dt>
                    <dd className="whitespace-nowrap font-semibold tabular-nums text-slate-900">{formatSgd(paymentCompletion.totalCents)}</dd>
                  </div>
                  <div className="flex justify-between gap-3 py-2">
                    <dt className="text-slate-600">Paid</dt>
                    <dd className="whitespace-nowrap font-semibold tabular-nums text-emerald-700">{formatSgd(paymentCompletion.paidCents)}</dd>
                  </div>
                  <div className="flex justify-between gap-3 py-2">
                    <dt className="text-slate-600">Outstanding</dt>
                    <dd className={`whitespace-nowrap font-semibold tabular-nums ${paymentCompletion.outstandingCents > 0 ? "text-red-700" : "text-slate-900"}`}>{formatSgd(paymentCompletion.outstandingCents)}</dd>
                  </div>
                </dl>
                {paymentCompletion.invoiceMismatch ? (
                  <div role="alert" className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                    <p>{completionInvoiceMismatchMessage(
                      paymentCompletion.invoicedCents ?? paymentCompletion.totalCents,
                      paymentCompletion.quotedCents,
                    )}</p>
                    {paymentCompletion.isAdmin && (
                      <button
                        type="button"
                        onClick={goToInvoice}
                        className="mt-2 inline-flex min-h-11 items-center rounded border border-amber-300 bg-white px-3 text-sm font-medium text-amber-800 hover:bg-amber-100"
                      >
                        Review invoice
                      </button>
                    )}
                  </div>
                ) : paymentCompletion.inFlight ? (
                  <div role="alert" className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                    <p>A payment is still being confirmed with Zoho. An admin must finish it before this order can be completed.</p>
                    {paymentCompletion.isAdmin && (
                      <button
                        type="button"
                        onClick={goToPayments}
                        className="mt-2 inline-flex min-h-11 items-center rounded border border-amber-300 bg-white px-3 text-sm font-medium text-amber-800 hover:bg-amber-100"
                      >
                        Go to payments
                      </button>
                    )}
                  </div>
                ) : paymentCompletion.outstandingCents > 0 ? (
                  <div role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                    <p>
                      {paymentCompletion.isAdmin
                        ? `${formatSgd(paymentCompletion.outstandingCents)} outstanding. Record the balance or a settlement first.`
                        : `${formatSgd(paymentCompletion.outstandingCents)} outstanding — an admin must record the balance before completion.`}
                    </p>
                    {paymentCompletion.isAdmin && (
                      <button
                        type="button"
                        onClick={goToPayments}
                        className="mt-2 inline-flex min-h-11 items-center rounded border border-red-300 bg-white px-3 text-sm font-medium text-red-700 hover:bg-red-50"
                      >
                        Go to payments
                      </button>
                    )}
                  </div>
                ) : (
                  <p role="status" className="rounded border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">
                    {paymentCompletion.outstandingCents < 0
                      ? `Overpaid ${formatSgd(Math.abs(paymentCompletion.outstandingCents))}`
                      : paymentCompletion.settled
                        ? "Settled"
                        : "Paid in full"}
                  </p>
                )}
              </div>
            )}
            {invoiceReviewedDeposit && (
              <div className="space-y-3">
                <dl className="divide-y rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm">
                  <div className="flex justify-between py-2"><dt className="text-slate-600">Recorded CRM deposit</dt><dd className="font-semibold text-slate-900">{formatMoney(depositCents)}</dd></div>
                  <div className="flex justify-between py-2"><dt className="text-slate-600">CRM order total</dt><dd className="font-semibold text-slate-900">{formatMoney(invoiceTotalCents)}</dd></div>
                </dl>
                <p className="text-sm text-slate-600">
                  The invoice matched this order. Confirming marks it as Deposit Received using the recorded CRM deposit, then opens manufacturing measurements. No Zoho payment is created or verified.
                </p>
              </div>
            )}
            {currentStatus === "quotation_sent" && !invoiceReviewedDeposit && (
              <div className="space-y-3">
                <a href="#order-invoice-workspace" onClick={() => setOpen(false)} className="block py-2 text-sm font-medium text-teal-800 underline">Check the current order invoice and deposit</a>
                <p className="text-sm text-slate-600">The existing Zoho invoice is checked against the CRM order total. A matching deposit payment is reused. Invoice creation and receipt confirmation are separate actions in that workspace.</p>
                <dl className="divide-y rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm">
                  <div className="flex justify-between py-2"><dt className="text-slate-600">Deposit received</dt><dd className="font-semibold text-slate-900">{formatMoney(depositCents)}</dd></div>
                  <div className="flex justify-between py-2"><dt className="text-slate-600">CRM order total</dt><dd className="font-semibold text-slate-900">{formatMoney(invoiceTotalCents)}</dd></div>
                  <div className="flex justify-between py-2"><dt className="text-slate-600">CRM total less deposit</dt><dd className="font-semibold text-slate-900">{formatMoney(Math.max(invoiceTotalCents - depositCents, 0))}</dd></div>
                </dl>
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-950">
                  Payment method: PayNow · Deposit account: Drapeworks – MariBank. The figures shown use the CRM order total and recorded deposit; current Zoho payments are verified before advancing.
                </div>
              </div>
            )}
            {actionError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{actionError}</p>}
            {trackingMode && shipments.length > 0 && (
              <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div>
                  <p className="text-sm font-medium text-slate-800">
                    {directOnlyLocalStep
                      ? "Direct shipments"
                      : trackingMode === "local"
                        ? "Local delivery numbers"
                      : "Overseas freight numbers"}
                  </p>
                  <p className="text-xs text-slate-500">
                    {directOnlyLocalStep
                      ? "These track orders are sent directly. No local delivery number is required."
                      : trackingMode === "local"
                      ? "Curtains, Blinds and Mesh go via the logistics partner. Track orders are sent directly."
                      : "Every shipment needs its overseas freight number before the order is Shipping to SG."}
                  </p>
                </div>
                {Object.keys(fieldErrors).length > 0 && (
                  <p role="alert" className="text-xs font-medium text-red-600">
                    Enter a freight number for every shipment to mark shipping.
                  </p>
                )}
                <div className="space-y-3">
                  {shipments.filter((shipment) => !shipment.notNeeded).map((shipment, index) => {
                    const localId = `advance-${shipment.category}-local`;
                    const overseasId = `advance-${shipment.category}-overseas`;
                    const localError = fieldErrors[`${shipment.category}-local`];
                    const overseasError = fieldErrors[`${shipment.category}-overseas`];
                    return (
                      <div key={shipment.category} className="space-y-1">
                        <p className="text-xs font-medium text-slate-700">
                          {SHIPMENT_CATEGORY_LABELS[shipment.category]}
                        </p>
                        {requiresLocalDelivery(shipment.category) &&
                        (trackingMode === "local" || !shipment.localDeliveryNumber) ? (
                          <div className="space-y-1">
                            <label htmlFor={localId} className="text-xs text-slate-600">
                              Local delivery number
                            </label>
                            <input
                              id={localId}
                              autoFocus={index === 0}
                              value={localNumbers[shipment.category] ?? ""}
                              onChange={(event) => {
                                setLocalNumbers((current) => ({
                                  ...current,
                                  [shipment.category]: event.target.value,
                                }));
                                setFieldErrors((current) => {
                                  const next = { ...current };
                                  delete next[`${shipment.category}-local`];
                                  return next;
                                });
                              }}
                              maxLength={200}
                              disabled={pending}
                              aria-invalid={Boolean(localError)}
                              aria-describedby={localError ? `${localId}-error` : undefined}
                              className="h-10 w-full rounded border border-slate-200 bg-white px-3 text-sm focus:border-teal-500 focus:outline-none disabled:bg-slate-100"
                            />
                            {localError && (
                              <p id={`${localId}-error`} className="text-xs text-red-600">
                                {localError}
                              </p>
                            )}
                          </div>
                        ) : requiresLocalDelivery(shipment.category) ? (
                          <p className="text-xs text-slate-500">
                            Local: {shipment.localDeliveryNumber}
                          </p>
                        ) : (
                          <p className="text-xs font-medium text-sky-700">
                            Direct shipment · no local delivery number required
                          </p>
                        )}
                        {trackingMode === "overseas" && (
                          <div className="space-y-1 pt-1">
                            <label htmlFor={overseasId} className="text-xs text-slate-600">
                              Overseas freight number
                            </label>
                            <input
                              id={overseasId}
                              autoFocus={index === 0 && Boolean(shipment.localDeliveryNumber)}
                              value={overseasNumbers[shipment.category] ?? ""}
                              onChange={(event) => {
                                setOverseasNumbers((current) => ({
                                  ...current,
                                  [shipment.category]: event.target.value,
                                }));
                                setFieldErrors((current) => {
                                  const next = { ...current };
                                  delete next[`${shipment.category}-overseas`];
                                  return next;
                                });
                              }}
                              maxLength={200}
                              disabled={pending}
                              aria-invalid={Boolean(overseasError)}
                              aria-describedby={overseasError ? `${overseasId}-error` : undefined}
                              className="h-10 w-full rounded border border-slate-200 bg-white px-3 text-sm focus:border-teal-500 focus:outline-none disabled:bg-slate-100"
                            />
                            {overseasError && (
                              <p id={`${overseasId}-error`} className="text-xs text-red-600">
                                {overseasError}
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {currentStatus === "fulfilment" && (
              <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div>
                  <p className="text-sm font-medium text-slate-800">Installation photos</p>
                  <p className="text-xs text-slate-500">
                    Upload photos of the finished installation. The order will remain open until the remaining balance is confirmed.
                  </p>
                </div>
                <CompletionPhotoUploader
                  orderId={orderId}
                  photos={completionPhotos}
                  onUploadingChange={setPhotoUploading}
                />
              </div>
            )}
            {!completionBlocked && (
              <>
                <label htmlFor="advance-note" className="block text-xs font-medium text-slate-600">
                  Note (optional)
                </label>
                <textarea
                  id="advance-note"
                  rows={3}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={trackingMode ? "Optional handover note" : undefined}
                  className="w-full px-3 py-2 border border-slate-200 rounded text-sm focus:outline-none focus:border-teal-500 bg-white"
                />
              </>
            )}
            <DialogActionBar className={invoiceReviewedDeposit ? "flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-end" : "flex items-center justify-end gap-2 pt-2"}>
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={pending || photoUploading}
                className={invoiceReviewedDeposit ? "h-11 w-full px-4 text-sm text-slate-600 hover:text-slate-900 sm:w-auto" : "px-3 py-1.5 text-sm text-slate-600 hover:text-slate-900"}
              >
                {completionBlocked ? "Close" : "Cancel"}
              </button>
              {!completionBlocked && (invoiceReviewedDeposit && actionError ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onRefreshReview?.();
                  }}
                  className="h-11 w-full whitespace-normal rounded border border-teal-300 bg-teal-50 px-4 text-sm leading-snug font-medium text-teal-700 hover:bg-teal-100 sm:w-auto"
                >
                  Refresh invoice review
                </button>
              ) : (
              <button
                type="button"
                onClick={submit}
                disabled={pending || photoUploading || (useLegacyCompletion && !balanceReceivedConfirmed)}
                className={invoiceReviewedDeposit ? "h-11 w-full whitespace-normal px-4 text-sm leading-snug bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded font-medium sm:w-auto" : "px-4 py-1.5 text-sm bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded font-medium"}
              >
                {photoUploading
                  ? "Uploading photos…"
                  : pending
                    ? invoiceReviewedDeposit ? "Confirming deposit…" : currentStatus === "quotation_sent" ? "Verifying invoice & payment…" : "Saving…"
                    : completingInstallation
                      ? "Confirm installation completed"
                      : completingOrder
                      ? (useLegacyCompletion ? "Confirm balance completed" : "Complete order")
                      : directOnlyLocalStep
                      ? "Continue — direct shipments"
                      : trackingMode === "local"
                        ? "Save numbers & mark sent"
                      : trackingMode === "overseas"
                        ? "Save numbers & mark shipping"
                        : invoiceReviewedDeposit
                          ? "Mark deposit received and open manufacturing"
                          : currentStatus === "quotation_sent"
                            ? "Verify invoice & confirm deposit"
                          : (ctaLabel ?? "Advance")}
              </button>
              ))}
            </DialogActionBar>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
