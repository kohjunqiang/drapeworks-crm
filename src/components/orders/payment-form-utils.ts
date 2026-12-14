// Shared, pure helpers for the admin payment dialogs. Kept free of React and
// server imports so the component tests can exercise the validation rules
// directly (the repo's component-test pattern).

/** Parses a dollars-and-cents input into integer cents; null when invalid. */
export function parsePaymentAmountCents(value: string): number | null {
  if (!/^\d+(?:\.\d{0,2})?$/.test(value.trim())) return null;
  const cents = Math.round(Number(value) * 100);
  return Number.isFinite(cents) ? cents : null;
}

/** Today's date in Singapore as YYYY-MM-DD. */
export function todaySingapore(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Singapore",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function dollarsFromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * Void / settlement / undo-void reasons: required, 3–500 characters after
 * trimming. Returns the inline error message, or null when valid.
 */
export function paymentReasonError(reason: string): string | null {
  const trimmed = reason.trim();
  if (!trimmed) return "Enter a reason";
  if (trimmed.length < 3) return "Give a little more detail (at least 3 characters)";
  if (trimmed.length > 500) return "Keep the reason under 500 characters";
  return null;
}

/**
 * C11: "Undo void" is offered only when restoring the row can succeed. The
 * server remains the judge; these checks mirror the refusal conditions closely
 * enough that admins do not see actions guaranteed to fail.
 */
export function canUndoVoid({
  payment,
  outstandingCents,
  anyPaymentInFlight,
  hasLiveDeposit,
}: {
  payment: {
    voided_at: string | Date | null;
    state: string;
    kind: string;
    amount_cents: number;
  };
  outstandingCents: number;
  anyPaymentInFlight: boolean;
  hasLiveDeposit: boolean;
}): boolean {
  if (payment.voided_at === null || payment.state !== "linked") return false;
  if (anyPaymentInFlight) return false;
  if (payment.kind === "deposit" && hasLiveDeposit) return false;
  if ((payment.kind === "balance" || payment.kind === "other") && payment.amount_cents > outstandingCents) {
    return false;
  }
  return true;
}
