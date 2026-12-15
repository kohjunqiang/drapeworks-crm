const EXACT_REFUSALS = new Set([
  "admin access required",
  "invalid payment amounts",
  "order not found",
  "A payment is being recorded for this order. Finish it before changing the price.",
  "A deposit payment is still being confirmed in Zoho Books. Open the invoice workspace and reconcile it before changing the price or deposit.",
  "A payment is still being recorded for this order. Refresh and reconcile it before changing the price or deposit.",
  "Void the deposit instead of setting it to S$0.",
  "The price can't go below what has been paid. Void or correct a payment first, or use Edit payment.",
  "This deposit is linked to a Zoho payment. Correct it in Zoho Books instead of editing the order directly.",
  "This order has a live CRM deposit. Use Edit payment so the deposit receipt is corrected together with the order.",
]);

const REFUSAL_PATTERNS = [
  /^The price can't go below what has been paid \(S\$[\d,]+(?:\.\d{2})?\)\.$/,
  /^This change would leave S\$[\d,]+(?:\.\d{2})? recorded in payments against a S\$[\d,]+(?:\.\d{2})? order\. Lower the deposit or void a payment first\.$/,
  /^This deposit is Zoho payment .+\. Correct it in Zoho Books\.$/,
];

export function stripSqlPrefix(message: string): string {
  return message
    .trim()
    .replace(/^(?:error:\s*)+/i, "")
    .replace(/^ERROR:\s*/i, "")
    .split("\n", 1)[0]
    .trim();
}

/** The user-facing refusal in a database error from amend_order_payment, if it is one of its deliberate refusals. */
export function amendOrderPaymentRefusal(error: unknown): string | null {
  const pgError = error as { code?: unknown; constraint?: unknown; message?: unknown } | null;
  if (
    pgError?.code === "23505"
    && (pgError.constraint === "order_payments_one_in_flight"
      || (typeof pgError.message === "string" && pgError.message.includes("order_payments_one_in_flight")))
  ) {
    return "Another payment is being recorded for this order. Refresh.";
  }
  if (typeof pgError?.message !== "string") return null;
  const message = stripSqlPrefix(pgError.message);
  if (EXACT_REFUSALS.has(message) || REFUSAL_PATTERNS.some((pattern) => pattern.test(message))) {
    return message;
  }
  return null;
}
