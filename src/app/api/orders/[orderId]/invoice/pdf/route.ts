import { sql } from "kysely";

import { db } from "@/lib/db/kysely";
import { requireSession } from "@/lib/auth/require-role";
import { orderVisibleTo } from "@/lib/orders/visibility";
import { getZohoInvoiceBinding, getZohoInvoicePdf } from "@/lib/zoho/books";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ orderId: string }> },
) {
  const session = await requireSession();
  const { orderId } = await params;

  // The invoice ledger is authoritative. The legacy quotation columns are a
  // safe fallback only when every invoice id recorded across the order's
  // revisions agrees — a superseded revision still names a real Zoho invoice,
  // so distinct ids across old and current rows cannot be resolved without
  // guessing.
  const record = await db.selectFrom("orders")
    .select(["orders.consultant_id", "orders.stage"])
    .where("orders.id", "=", orderId)
    .executeTakeFirst();
  // Ops never see a quote or declined job (Phase 18): not found, as if absent.
  if (!record || !orderVisibleTo(session, record)) return new Response("Invoice not found", { status: 404 });
  const isOwner = session.profile.role === "consultant" && record.consultant_id === session.user.id;
  if (session.profile.role !== "admin" && session.profile.role !== "ops" && !isOwner) {
    return new Response("Forbidden", { status: 403 });
  }

  const ledger = (await sql<{ invoice_id: string | null; invoice_number: string | null; organization_id: string | null }>`
    select invoice_id, invoice_number, organization_id
    from public.order_invoice_ledger where order_id = ${orderId}::uuid
  `.execute(db)).rows[0] ?? null;

  let invoiceId = ledger?.invoice_id ?? null;
  let invoiceNumber = ledger?.invoice_number ?? null;
  if (!invoiceId) {
    const legacy = await db.selectFrom("order_quotations")
      .select(["zoho_invoice_id", "zoho_invoice_number"])
      .where("order_id", "=", orderId)
      .where("zoho_invoice_id", "is not", null)
      .execute();
    const distinct = [...new Set(legacy.map((row) => row.zoho_invoice_id).filter((id): id is string => typeof id === "string"))];
    if (distinct.length !== 1) return new Response("Invoice not found", { status: 404 });
    invoiceId = distinct[0];
    invoiceNumber = legacy.find((row) => row.zoho_invoice_id === invoiceId)?.zoho_invoice_number ?? null;
  }
  if (!invoiceId) return new Response("Invoice not found", { status: 404 });

  try {
    // Organization identity: the ledger records which Zoho organization owns
    // the invoice; a mismatch means this connection cannot fetch it. A binding
    // failure is an upstream problem, not an unhandled 500.
    const binding = await getZohoInvoiceBinding();
    if (ledger?.organization_id && ledger.organization_id !== binding.organizationId) {
      return new Response("Invoice not found", { status: 404 });
    }
    const bytes = await getZohoInvoicePdf(invoiceId);
    const safeNumber = (invoiceNumber ?? "Invoice").replace(/[^a-zA-Z0-9_-]/g, "-");
    const disposition = new URL(request.url).searchParams.get("download") === "1" ? "attachment" : "inline";
    return new Response(new Uint8Array(bytes).buffer, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${disposition}; filename="${safeNumber}.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load the Zoho invoice PDF";
    return new Response(message, { status: 502 });
  }
}
