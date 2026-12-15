import { formatSgd } from "@/lib/money";

export const COMPLETION_GUARD_SQLSTATE = "P18CP";
export const COMPLETION_IN_FLIGHT_MESSAGE = "A payment is still being confirmed with Zoho. An admin must finish it before this order can be completed.";

export function completionOutstandingMessage(cents: number, role: string): string {
  const outstanding = formatSgd(cents);
  return role === "admin"
    ? `${outstanding} outstanding. Record the balance or a settlement first.`
    : `${outstanding} outstanding — an admin must record the balance before completion.`;
}

export function completionInvoiceMismatchMessage(invoicedCents: number, quotedCents: number): string {
  return `The Zoho invoice is ${formatSgd(invoicedCents)} but the order price is ${formatSgd(quotedCents)}. Reconcile them before completing this order.`;
}

/**
 * Maps the database completion guard to the same copy as the application-side
 * gate. Returns null for every unrelated error so raw database text is never
 * passed to the client.
 */
export function completionGuardErrorMessage(error: unknown, role: string): string | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as { code?: unknown; message?: unknown };
  const message = typeof candidate.message === "string" ? candidate.message : "";
  if (candidate.code !== COMPLETION_GUARD_SQLSTATE) return null;

  if (/(?:^|[,\s])payment_in_flight=true(?:$|[,\s])/.test(message)) {
    return COMPLETION_IN_FLIGHT_MESSAGE;
  }

  if (/invoice_total_mismatch/.test(message)) {
    const invoiced = /invoiced_cents=(\d+)/.exec(message);
    const quoted = /quoted_cents=(\d+)/.exec(message);
    if (invoiced && quoted) {
      return completionInvoiceMismatchMessage(
        Number.parseInt(invoiced[1], 10),
        Number.parseInt(quoted[1], 10),
      );
    }
    return "The invoice total differs from the order price. Reconcile them before completing this order.";
  }

  const match = /(?:^|[,\s])outstanding_cents=(-?\d+)(?:$|[,\s])/.exec(message);
  if (!match) return null;
  const cents = Number.parseInt(match[1], 10);
  if (!Number.isFinite(cents) || cents < 0) return null;
  return completionOutstandingMessage(cents, role);
}
