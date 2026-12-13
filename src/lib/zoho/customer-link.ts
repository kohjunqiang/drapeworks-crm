import "server-only";

import { sql, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { QUEUED_MESSAGE } from "@/lib/zoho/salutation-sync";
import { UserFacingError } from "@/lib/user-facing-error";
import { lockLiveCustomer } from "@/lib/customers/identity";

// The Zoho customer link is customer-global — every order of the customer
// shares it — so changing it must check ALL of them — not just the order in
// the request — for estimates, invoices, payments and in-flight
// ledger/quotation operations. Locking order: orders → order_quotations →
// order_invoice_ledger → customer_zoho_links (the same order every other
// financial path takes), so a concurrent claim either waits on the order
// lock and then sees the guard, or committed first and makes the relink fail
// here.
export const CUSTOMER_RELINK_BLOCKED = "This customer has Zoho quotations, invoices, payments or operations in progress on related orders. Resolve them before changing the customer link.";

export async function assertCustomerRelinkSafe(trx: Transaction<DB>, customerId: string) {
  // Deterministic order: locking every customer order by ascending id means
  // two confirms on different orders of the same customer queue instead of
  // deadlocking each other (A holds order A wanting B; B holds B wanting A).
  const orderIds = (await trx.selectFrom("orders").select("id")
    .where("customer_id", "=", customerId).orderBy("id").forUpdate().execute()).map((row) => row.id);
  if (orderIds.length === 0) return;
  const quotations = await trx.selectFrom("order_quotations")
    .select(["zoho_estimate_id", "zoho_invoice_id", "zoho_payment_id", "invoice_sync_state", "payment_sync_state", "status"])
    .where("order_id", "in", orderIds).forUpdate().execute();
  // document on an idle ledger is pre-link CRM draft data (items can be
  // entered before the customer is linked) and must not block a FIRST link.
  // customer_id, however, is a stored Zoho-contact binding: service.local()
  // prefers it over the link row, so moving the global link while a ledger
  // still binds the old contact would strand that order on a permanent
  // mismatch — it stays blocked like every other piece of financial evidence.
  const financial = (await sql<{ order_id: string }>`
    select order_id from public.order_invoice_ledger
    where order_id = any(${orderIds}::uuid[])
      and (invoice_id is not null or payment_id is not null or claim_token is not null
        or invoice_state <> 'idle' or payment_state <> 'idle' or legacy_unresolved
        or legacy_operations <> '[]'::jsonb or customer_id is not null)
    for update
  `.execute(trx)).rows;
  if (financial.length > 0 || quotations.some((quote) =>
    quote.zoho_estimate_id || quote.zoho_invoice_id || quote.zoho_payment_id
    || ["pending", "uncertain"].includes(quote.invoice_sync_state)
    || ["pending", "uncertain"].includes(quote.payment_sync_state)
    || ["syncing", "sending"].includes(quote.status)
  )) throw new UserFacingError(CUSTOMER_RELINK_BLOCKED);
}

// Returns true when the link row was (re)written; false when it already points
// at the contact — the idempotent same-contact path never re-runs the guard.
export async function writeCustomerZohoLink(trx: Transaction<DB>, input: {
  customerId: string; contactId: string; actorId: string;
  salutation: string | null; queueSalutation: boolean;
}) {
  // Unlocked fast path: when the link already points at this contact the
  // idempotent re-confirm never runs the financial guard — a concurrent
  // writer holding the link row lock cannot move it without passing its own
  // guard anyway.
  const existing = await trx.selectFrom("customer_zoho_links").select("zoho_contact_id")
    .where("customer_id", "=", input.customerId).executeTakeFirst();
  if (existing?.zoho_contact_id === input.contactId) return false;
  // Guard BEFORE taking the link row lock: orders → order_quotations →
  // order_invoice_ledger → customer_zoho_links is the order every financial
  // path takes, so a relink never holds the link lock while waiting on an
  // order or quotation lock that a claim already owns.
  await assertCustomerRelinkSafe(trx, input.customerId);
  // A merged customer is no longer an identity row: its link would be
  // invisible to the survivor (links never move), so refuse it here — after
  // the order locks, matching the merge's orders → customers lock order.
  await lockLiveCustomer(trx, input.customerId);
  const locked = await trx.selectFrom("customer_zoho_links").select("zoho_contact_id")
    .where("customer_id", "=", input.customerId).forUpdate().executeTakeFirst();
  if (locked?.zoho_contact_id === input.contactId) return false;
  await trx.insertInto("customer_zoho_links").values({
    customer_id: input.customerId, zoho_contact_id: input.contactId, confirmed_by: input.actorId,
    // The title has not been pushed to this contact yet — record it queued
    // right on the link write so a crash before the sync below still leaves a
    // visible, retryable marker instead of a clean-looking row.
    ...(input.queueSalutation ? { pending_salutation: input.salutation, salutation_sync_error: QUEUED_MESSAGE } : {}),
  }).onConflict((conflict) => conflict.column("customer_id").doUpdateSet({
    zoho_contact_id: input.contactId, confirmed_by: input.actorId, confirmed_at: new Date(),
    ...(input.queueSalutation ? { pending_salutation: input.salutation, salutation_sync_error: QUEUED_MESSAGE } : {}),
  })).execute();
  return true;
}
