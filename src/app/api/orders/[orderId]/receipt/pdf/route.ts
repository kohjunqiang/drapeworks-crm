import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { requireSession } from "@/lib/auth/require-role";
import { orderVisibleTo } from "@/lib/orders/visibility";
import { getZohoInvoiceBinding, getZohoInvoice, getZohoCustomerPayment, getZohoCustomerPaymentPdf } from "@/lib/zoho/books";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ orderId: string }> }) {
  const session = await requireSession();
  const { orderId } = await params;
  const order = await db.selectFrom("orders").select(["consultant_id", "deposit_cents", "stage"]).where("id", "=", orderId).executeTakeFirst();
  // Ops never see a quote or declined job (Phase 18): not found, as if absent.
  if (!order || !orderVisibleTo(session, order)) return new Response("Receipt not found", { status: 404 });
  if (!["admin", "ops"].includes(session.profile.role) && !(session.profile.role === "consultant" && order.consultant_id === session.user.id)) return new Response("Forbidden", { status: 403 });
  const ledger = (await sql<{organization_id:string|null;customer_id:string|null;invoice_id:string|null;payment_id:string|null;invoice_state:string;payment_state:string;claim_token:string|null;legacy_unresolved:boolean}>`select organization_id,customer_id,invoice_id,payment_id,invoice_state,payment_state,claim_token,legacy_unresolved from public.order_invoice_ledger where order_id=${orderId}::uuid`.execute(db)).rows[0];
  if (!ledger?.organization_id || !ledger.customer_id || !ledger.invoice_id || !ledger.payment_id || ledger.invoice_state !== "linked" || ledger.payment_state !== "linked" || ledger.claim_token || ledger.legacy_unresolved) return new Response("A verified payment receipt is not available", { status: 404 });
  try {
    const binding = await getZohoInvoiceBinding();
    if (binding.organizationId !== ledger.organization_id) return new Response("Receipt not found", { status: 404 });
    const [invoice, payment] = await Promise.all([getZohoInvoice(ledger.invoice_id), getZohoCustomerPayment(ledger.payment_id)]);
    const allocations = payment.invoices;
    if (invoice.invoice_id !== ledger.invoice_id || invoice.customer_id !== ledger.customer_id || !invoice.invoice_number || payment.payment_id !== ledger.payment_id || payment.customer_id !== ledger.customer_id || !allocations || allocations.length !== 1 || allocations[0].invoice_id !== ledger.invoice_id || order.deposit_cents <= 0 || Math.round(Number(allocations[0].amount_applied) * 100) !== order.deposit_cents || Math.round(Number(payment.amount) * 100) !== order.deposit_cents) return new Response("The payment receipt could not be verified for this invoice", { status: 409 });
    const bytes = await getZohoCustomerPaymentPdf(ledger.payment_id);
    const suffix = invoice.invoice_number.replace(/^INV-/, "").replace(/[^a-zA-Z0-9_-]/g, "-");
    return new Response(new Uint8Array(bytes).buffer, { headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="REC-${suffix}.pdf"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  } catch {
    return new Response("Could not download the verified payment receipt. Retry the download; no payment was recorded.", { status: 502 });
  }
}
