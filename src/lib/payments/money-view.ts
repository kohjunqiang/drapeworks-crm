import { formatSgd } from "@/lib/money";

type PaymentLabelRow = {
  source: string;
  state: string;
  zoho_payment_number: string | null;
  note: string | null;
};

export function paymentSourceLabel(payment: PaymentLabelRow, hasInvoice: boolean, invoiceUnresolved = false): string {
  if (payment.state === "pending" || payment.state === "uncertain") {
    return "Not confirmed with Zoho yet";
  }
  if (payment.source === "zoho") {
    return payment.zoho_payment_number ? `Zoho payment ${payment.zoho_payment_number}` : "Zoho payment";
  }
  if (payment.source === "crm_recorded") {
    if (hasInvoice) return "Recorded in CRM";
    return invoiceUnresolved ? "Recorded in CRM — Zoho invoice pending" : "Recorded in CRM — no Zoho invoice";
  }
  if (payment.source === "legacy_checkbox") {
    return "Ticked as received at completion (old checkbox)";
  }
  if (payment.source === "admin_settlement") {
    return `Settled by admin: ${payment.note ?? "No reason recorded"}`;
  }
  return "Recorded in CRM";
}

export function paymentStateChip(state: string, voided: boolean): { label: string; className: string } | null {
  if (voided) {
    return { label: "Voided", className: "bg-slate-100 text-slate-500" };
  }
  if (state === "pending") {
    return { label: "Recording…", className: "bg-amber-100 text-amber-800" };
  }
  if (state === "uncertain") {
    return { label: "Unconfirmed", className: "bg-amber-100 text-amber-800" };
  }
  return null;
}

export function displayPaymentRows<T extends { state: string }>(rows: readonly T[]): T[] {
  return rows.filter((row) => row.state !== "released");
}

export function outstandingPresentation({
  outstandingCents,
  atOrAfterInstallation,
  completed,
  settled,
}: {
  outstandingCents: number;
  atOrAfterInstallation: boolean;
  completed: boolean;
  settled: boolean;
}): {
  amountClassName: string;
  chip: { label: string; className: string } | null;
} {
  if (outstandingCents > 0 && atOrAfterInstallation) {
    return {
      amountClassName: "text-red-700",
      chip: {
        label: completed ? "Unpaid after completion" : "Blocks completion",
        className: "bg-red-100 text-red-700",
      },
    };
  }
  if (outstandingCents === 0) {
    return {
      amountClassName: "text-slate-900",
      chip: {
        label: settled ? "Settled" : "Fully paid",
        className: "bg-emerald-100 text-emerald-700",
      },
    };
  }
  if (outstandingCents < 0) {
    return {
      amountClassName: "text-slate-900",
      chip: {
        label: `Overpaid ${formatSgd(Math.abs(outstandingCents))}`,
        className: "bg-slate-100 text-slate-700",
      },
    };
  }
  return { amountClassName: "text-slate-900", chip: null };
}
