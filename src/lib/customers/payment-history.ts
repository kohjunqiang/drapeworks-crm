import "server-only";

import type { LoadedOrderMoney } from "@/lib/payments/money";
import {
  displayPaymentRows,
  paymentSourceLabel,
  paymentStateChip,
} from "@/lib/payments/money-view";

export type PaymentHistoryJob = {
  id: string;
  stage: "quote" | "order" | "declined";
  is_draft: boolean;
};

export type CustomerPaymentLine = {
  kind: string;
  amountCents: number;
  receivedOn: string;
  sourceLabel: string;
  stateLabel: string | null;
  stateClassName: string | null;
  inFlight: boolean;
  voided: boolean;
  voidReason: string | null;
};

export type CustomerJobPaymentSummary = {
  paidCents: number;
  outstandingCents: number;
  payments: CustomerPaymentLine[];
};

export function submittedOrderJobIds(jobs: readonly PaymentHistoryJob[]): string[] {
  return [...new Set(jobs
    .filter((job) => !job.is_draft && job.stage === "order")
    .map((job) => job.id))];
}

export function eligiblePaymentHistoryOrderIds(
  jobs: readonly PaymentHistoryJob[],
  legacyOrderIds: ReadonlySet<string>,
): string[] {
  return submittedOrderJobIds(jobs).filter((id) => !legacyOrderIds.has(id));
}

export function customerJobPaymentSummary(money: LoadedOrderMoney): CustomerJobPaymentSummary {
  return {
    paidCents: money.paidCents,
    outstandingCents: money.outstandingCents,
    payments: displayPaymentRows(money.payments).map((payment) => {
      const voided = payment.voided_at !== null;
      const chip = paymentStateChip(payment.state, voided);
      return {
        kind: payment.kind,
        amountCents: payment.amount_cents,
        receivedOn: payment.received_on,
        sourceLabel: paymentSourceLabel(payment, money.invoicePresent, money.invoiceUnresolved),
        stateLabel: chip?.label ?? null,
        stateClassName: chip?.className ?? null,
        inFlight: !voided && (payment.state === "pending" || payment.state === "uncertain"),
        voided,
        voidReason: payment.void_reason,
      };
    }),
  };
}
