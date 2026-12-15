import type { ReactNode } from "react";

import type { FulfilmentStatus } from "@/lib/db/schema";
import { formatSgd, inFlightRow, liveDepositRow, type LoadedOrderMoney, type OrderPaymentRow } from "@/lib/payments/money";
import {
  displayPaymentRows,
  outstandingPresentation,
  paymentSourceLabel,
  paymentStateChip,
} from "@/lib/payments/money-view";
import { statusIndex } from "@/lib/status-flow";

import { CheckZohoDialog } from "./check-zoho-dialog";
import { canUndoVoid } from "./payment-form-utils";
import { RecheckPaymentButton } from "./recheck-payment-button";
import { BalanceSubmissionRecovery, RecordBalanceDialog } from "./record-balance-dialog";
import { SettlementDialog } from "./settlement-dialog";
import { UndoVoidDialog } from "./undo-void-dialog";
import { VoidPaymentDialog } from "./void-payment-dialog";

type MoneyBlockProps = {
  money: LoadedOrderMoney;
  status: FulfilmentStatus;
  stage: string;
  depositCents: number;
  isAdmin: boolean;
  headerAction?: ReactNode;
};

const SG_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Singapore",
});

function formatPaymentDate(value: string): string {
  return SG_DATE.format(new Date(`${value}T00:00:00+08:00`));
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function PaymentRow({
  payment,
  hasInvoice,
  invoiceUnresolved,
  isAdmin,
  outstandingCents,
  anyPaymentInFlight,
  hasLiveDeposit,
}: {
  payment: OrderPaymentRow;
  hasInvoice: boolean;
  invoiceUnresolved: boolean;
  isAdmin: boolean;
  outstandingCents: number;
  anyPaymentInFlight: boolean;
  hasLiveDeposit: boolean;
}) {
  const voided = payment.voided_at !== null;
  const inFlight = !voided && (payment.state === "pending" || payment.state === "uncertain");
  const amountClasses = voided ? "text-slate-400 line-through" : "text-slate-900";
  const labelClasses = voided ? "text-slate-400 line-through" : "text-slate-700";
  const stateChip = paymentStateChip(payment.state, voided);
  const restorable = canUndoVoid({
    payment,
    outstandingCents,
    anyPaymentInFlight,
    hasLiveDeposit,
  });

  return (
    <li className="py-2 first:pt-1 last:pb-0" data-payment-id={payment.id} data-payment-state={payment.state}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1">
        <div className="col-start-1 row-start-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={`font-medium ${labelClasses}`}>{titleCase(payment.kind)}</span>
            <span className={`whitespace-nowrap tabular-nums ${amountClasses}`}>{formatSgd(payment.amount_cents)}</span>
            {stateChip && (
              <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${stateChip.className}`}>
                {stateChip.label}
              </span>
            )}
          </div>
          <div className={`mt-0.5 text-xs ${voided ? "text-slate-400 line-through" : "text-slate-500"}`}>
            {formatPaymentDate(payment.received_on)} · {paymentSourceLabel(payment, hasInvoice, invoiceUnresolved)}
            {inFlight && " · not counted"}
          </div>
          {inFlight && (
            <div className="mt-1 text-xs text-amber-800">No second payment will be created.</div>
          )}
          {voided && payment.void_reason && (
            <div className="mt-1 text-xs text-slate-500">Voided: {payment.void_reason}</div>
          )}
        </div>
        {isAdmin && !voided && inFlight && <RecheckPaymentButton paymentId={payment.id} />}
        {isAdmin && !voided && (
          <div className={`col-start-2 ${inFlight ? "row-start-2" : "row-start-1"} justify-self-end`}>
            <VoidPaymentDialog
              paymentId={payment.id}
              kind={payment.kind}
              amountCents={payment.amount_cents}
              state={payment.state}
              zohoPaymentNumber={payment.zoho_payment_number}
            />
          </div>
        )}
        {isAdmin && voided && restorable && (
          <div className="col-start-2 row-start-1 justify-self-end">
            <UndoVoidDialog paymentId={payment.id} kind={payment.kind} amountCents={payment.amount_cents} />
          </div>
        )}
      </div>
    </li>
  );
}

export function MoneyBlock({ money, status, stage, depositCents, isAdmin, headerAction }: MoneyBlockProps) {
  const quoteStage = stage !== "order";
  const hasInvoice = money.invoicePresent;
  const hasLinkedInvoice = money.invoicePresent && !money.invoiceUnresolved;
  const inFlight = inFlightRow(money.payments);
  const installationIndex = statusIndex("installation_completed");
  const currentIndex = statusIndex(status);
  const atOrAfterInstallation = currentIndex >= installationIndex;
  const completed = status === "completed";
  const visiblePayments = displayPaymentRows(money.payments);
  const hasLiveSettlement = visiblePayments.some(
    (payment) => payment.source === "admin_settlement" && payment.voided_at === null && payment.state === "linked",
  );
  const outstandingPositive = money.outstandingCents > 0;
  const overpaid = money.outstandingCents < 0;
  const presentation = outstandingPresentation({
    outstandingCents: money.outstandingCents,
    atOrAfterInstallation,
    completed,
    settled: hasLiveSettlement,
  });
  const actionsLocked = Boolean(inFlight) || money.invoiceMismatch || overpaid;
  const canRecordBalance = isAdmin && stage === "order" && outstandingPositive && !actionsLocked && !money.invoiceUnresolved;
  const canCheckZoho = isAdmin && hasLinkedInvoice && !inFlight && !overpaid;
  const canRecordSettlement =
    isAdmin && stage === "order" && atOrAfterInstallation && outstandingPositive && !actionsLocked && !money.invoiceUnresolved;

  // C10/C11 eligibility: a live row is non-void and not released.
  const live = (payment: OrderPaymentRow) => payment.voided_at === null && payment.state !== "released";
  const anyPaymentInFlight = Boolean(inFlight) || money.inFlight;
  const hasLiveDeposit = Boolean(liveDepositRow(money.payments));
  const liveZohoDeposit = visiblePayments.find(
    (payment) => live(payment) && payment.kind === "deposit" && payment.source === "zoho",
  );
  const liveCrmDeposit = visiblePayments.find(
    (payment) => live(payment) && payment.kind === "deposit" && payment.source === "crm_recorded",
  );
  const liveLegacyCheckbox = visiblePayments.find(
    (payment) => live(payment) && payment.kind === "balance" && payment.source === "legacy_checkbox",
  );
  const submissionHints = money.payments.flatMap((payment) => payment.submission_key ? [{
    key: payment.submission_key,
    state: payment.state,
    voided: payment.voided_at !== null,
    reference: payment.reference,
  }] : []);

  return (
    <section id="order-money" tabIndex={-1} className="bg-white rounded-lg border border-slate-200 p-5 focus:outline-none" aria-labelledby="order-money-heading">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 id="order-money-heading" tabIndex={-1} className="text-sm font-semibold text-slate-900 focus:outline-none">
          Price & payments
        </h2>
        {headerAction}
      </div>
      {isAdmin && stage === "order" && (
        <BalanceSubmissionRecovery orderId={money.orderId} submissions={submissionHints} />
      )}

      {quoteStage ? (
        <dl className="space-y-3 text-sm">
          <div className="flex items-start justify-between gap-4">
            <dt className="text-slate-600">Quoted</dt>
            <dd className="whitespace-nowrap font-medium tabular-nums text-slate-900">{formatSgd(money.quotedCents)}</dd>
          </div>
          <div className="flex items-start justify-between gap-4">
            <dt className="text-slate-600">Deposit to collect</dt>
            <dd className="whitespace-nowrap font-medium tabular-nums text-slate-900">{formatSgd(depositCents)}</dd>
          </div>
        </dl>
      ) : (
        <>
          {money.invoiceUnresolved && (
            <div role="alert" className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              {money.invoiceNumber
                ? `Zoho invoice ${money.invoiceNumber} has an unfinished update. Reconcile the invoice before recording a balance; the CRM will not treat it as absent.`
                : "A Zoho invoice operation is unfinished. Reconcile the invoice before recording a balance; the CRM will not treat it as absent."}
            </div>
          )}
          {money.invoiceMismatch && money.invoicedCents !== null && (
            <div role="alert" className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              Zoho invoice {formatSgd(money.invoicedCents)} differs from the order price {formatSgd(money.quotedCents)}. Reconcile them before recording a balance.
            </div>
          )}

          <dl className="space-y-3 text-sm">
            <div className="flex items-start justify-between gap-4">
              <dt className="text-slate-600">Quoted</dt>
              <dd className="whitespace-nowrap font-medium tabular-nums text-slate-900">{formatSgd(money.quotedCents)}</dd>
            </div>
            <div className="flex items-start justify-between gap-4">
              <dt className="text-slate-600">Invoiced</dt>
              <dd className="text-right">
                <div className="whitespace-nowrap font-medium tabular-nums text-slate-900">
                  {money.invoicedCents === null ? "—" : formatSgd(money.invoicedCents)}
                </div>
                {money.invoiceNumber ? (
                  <div className="mt-0.5 font-mono text-xs text-slate-500">{money.invoiceNumber}</div>
                ) : money.invoicePresent ? (
                  <div className="mt-0.5 text-xs text-slate-400">Invoice number unavailable</div>
                ) : money.invoiceUnresolved ? (
                  <div className="mt-0.5 text-xs text-amber-700">Zoho invoice pending</div>
                ) : (
                  <div className="mt-0.5 text-xs text-slate-400">No Zoho invoice</div>
                )}
              </dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4">
              <dt className="text-slate-600">Paid</dt>
              <dd className="whitespace-nowrap font-medium tabular-nums text-emerald-700">{formatSgd(money.paidCents)}</dd>
              <dd className="col-span-2 mt-2">
                {visiblePayments.length ? (
                  <ul className="divide-y divide-slate-100 border-t border-slate-100">
                    {visiblePayments.map((payment) => (
                      <PaymentRow
                        key={payment.id}
                        payment={payment}
                        hasInvoice={hasInvoice}
                        invoiceUnresolved={money.invoiceUnresolved}
                        isAdmin={isAdmin}
                        outstandingCents={money.outstandingCents}
                        anyPaymentInFlight={anyPaymentInFlight}
                        hasLiveDeposit={hasLiveDeposit}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-slate-500">No payments recorded yet.</p>
                )}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 border-t border-slate-200 pt-3">
              <dt className="font-semibold text-slate-900">Outstanding</dt>
              <dd className="text-right">
                <div className={`whitespace-nowrap font-semibold tabular-nums ${presentation.amountClassName}`}>
                  {formatSgd(money.outstandingCents)}
                </div>
                {presentation.chip && (
                  <div className="mt-1 flex justify-end">
                    <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${presentation.chip.className}`}>
                      {presentation.chip.label}
                    </span>
                  </div>
                )}
              </dd>
            </div>
          </dl>

          {isAdmin && (canRecordBalance || canCheckZoho || canRecordSettlement) && (
            <div className="mt-4 flex flex-col gap-2 border-t border-slate-100 pt-4 sm:flex-row sm:flex-wrap">
              {canRecordBalance && (
                <RecordBalanceDialog
                  orderId={money.orderId}
                  outstandingCents={money.outstandingCents}
                  invoiceNumber={money.invoiceNumber}
                  invoicePresent={money.invoicePresent}
                />
              )}
              {canCheckZoho && (
                <CheckZohoDialog
                  orderId={money.orderId}
                  invoiceNumber={money.invoiceNumber}
                  outstandingCents={money.outstandingCents}
                  depositCents={depositCents}
                  hasLiveZohoDeposit={Boolean(liveZohoDeposit)}
                  hasCrmDeposit={Boolean(liveCrmDeposit)}
                  legacyCheckboxCents={liveLegacyCheckbox?.amount_cents ?? 0}
                />
              )}
              {canRecordSettlement && (
                <SettlementDialog
                  orderId={money.orderId}
                  outstandingCents={money.outstandingCents}
                  hasInvoice={hasInvoice}
                />
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
