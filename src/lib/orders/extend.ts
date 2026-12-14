import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";

// Phase 18 D5 / PM S5: Extend pushes a sent quote's expiry out through the
// Phase 17 quotation edit (/orders/<id>?focus=expiry). It is offered only to
// someone who can manage the quote (admin or the owning consultant) and never
// for a quote whose Zoho invoice is linked or still being recorded — that
// quote's quotation is no longer editable, so the prompt says to ask an admin.

export const EXTEND_INVOICED_MESSAGE = "This quote has a Zoho invoice, so its expiry can't be extended here. Ask an admin.";

export type InvoiceFlags = { invoiced: boolean; inFlight: boolean };

/** PM 2: an invoiced quote moves on only through an admin. */
export const INVOICED_EXPIRED_MESSAGE = "Invoice issued — ask an admin to record the deposit or decline the quote";

export function extendHref(orderId: string): string {
  return `/orders/${orderId}?focus=expiry`;
}

export function canManageQuote(role: string, userId: string, job: { consultant_id: string | null }): boolean {
  return role === "admin" || (role === "consultant" && job.consultant_id === userId);
}

/** Whether Extend is offered for this job, given its invoice ledger flags. */
export function canExtendQuote(
  role: string,
  userId: string,
  job: { consultant_id: string | null; stage: string; is_draft: boolean; current_status: string },
  flags: InvoiceFlags | null | undefined,
): boolean {
  if (job.is_draft || job.stage !== "quote" || job.current_status !== "quotation_sent") return false;
  if (!canManageQuote(role, userId, job)) return false;
  return !(flags?.invoiced || flags?.inFlight);
}

/**
 * Whether Decline is worth offering in a list: the role rules plus the
 * invoice ledger (an operation in flight refuses everyone; a linked invoice
 * leaves it to an admin). The action re-checks both.
 */
export function canOfferDecline(
  role: string,
  userId: string,
  job: { consultant_id: string | null; stage: string; is_draft: boolean; declined_at: Date | string | null },
  flags: InvoiceFlags | null | undefined,
): boolean {
  if (job.declined_at || job.is_draft || job.stage !== "quote") return false;
  if (!canManageQuote(role, userId, job)) return false;
  if (flags?.inFlight) return false;
  return !(flags?.invoiced && role !== "admin");
}

/**
 * PM 2: the line an expired quote shows when the viewer cannot Extend it —
 * who can act, in plain words. Null when the viewer can Extend.
 */
export function expiredQuoteHelp(
  role: string,
  userId: string,
  job: { consultant_id: string | null; stage: string; is_draft: boolean; current_status: string },
  flags: InvoiceFlags | null | undefined,
  ownerName: string | null,
): string | null {
  if (canExtendQuote(role, userId, job, flags)) return null;
  if (flags?.invoiced || flags?.inFlight) {
    return role === "admin" ? "Invoice issued — record the deposit or decline the quote" : INVOICED_EXPIRED_MESSAGE;
  }
  if (!canManageQuote(role, userId, job)) return `Ask ${ownerName ?? "the quote's consultant"} or an admin to extend or decline it`;
  return null;
}

export type OrderWorkspacePanels = {
  /** The Phase 17 quotation workspace (expiry edit lives here). */
  quotation: boolean;
  /** The invoice/deposit workspace. */
  invoice: boolean;
  /** Open the quotation details and focus Valid until (the Extend deep link). */
  focusExpiry: boolean;
};

/**
 * X1: which workspaces the order page shows. A sent quote is normally in the
 * invoice stage (deposit recording), which has no expiry edit, so the Extend
 * deep link (?focus=expiry) on a quote Extend is offered for also shows the
 * quotation workspace — above the invoice workspace — with Valid until
 * focused. Any other visit keeps the single workspace for the stage.
 */
export function orderWorkspacePanels(input: {
  isDraft: boolean;
  invoiceStage: boolean;
  focusExpiry: boolean;
  role: string;
  userId: string;
  job: { consultant_id: string | null; stage: string; is_draft: boolean; current_status: string };
  flags: InvoiceFlags | null | undefined;
}): OrderWorkspacePanels {
  if (input.isDraft) return { quotation: false, invoice: false, focusExpiry: false };
  if (!input.invoiceStage) return { quotation: true, invoice: false, focusExpiry: input.focusExpiry };
  const extend = input.focusExpiry && canExtendQuote(input.role, input.userId, input.job, input.flags);
  return { quotation: extend, invoice: true, focusExpiry: extend };
}

type Executor = Kysely<DB> | Transaction<DB>;

/** One query: invoice-ledger flags per order (linked invoice / operation in flight). */
export async function loadInvoiceFlags(executor: Executor, orderIds: readonly string[]): Promise<Map<string, InvoiceFlags>> {
  const ids = [...new Set(orderIds)];
  if (!ids.length) return new Map();
  const rows = await sql<{ order_id: string; invoice_id: string | null; invoice_state: string | null; payment_state: string | null; claim_token: string | null; legacy_unresolved: boolean | null }>`
    select order_id, invoice_id, invoice_state, payment_state, claim_token, legacy_unresolved
      from public.order_invoice_ledger
     where order_id = any(${ids}::uuid[])
  `.execute(executor);
  const flight = (state: string | null) => state === "pending" || state === "uncertain";
  return new Map(rows.rows.map((row) => [row.order_id, {
    invoiced: Boolean(row.invoice_id),
    inFlight: flight(row.invoice_state) || flight(row.payment_state) || Boolean(row.claim_token) || Boolean(row.legacy_unresolved),
  }]));
}
