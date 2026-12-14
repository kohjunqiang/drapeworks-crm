import { z } from "zod";
import { commercialFingerprint } from "@/lib/quotations/commercial-invoice";

const PRE_APPOINTMENT = new Set(["Qualify Lead", "Nurture Lead – Long Term", "Activate Lead – Short Term", "Book Appointment", "Attend Appointment"]);
const POST_APPOINTMENT = new Set(["Send Quotation", "Collect Deposit", "Decision Pending"]);

// Phase 18 §E: value_cents is the lead's current value — the sum of the
// current enquiry's live sent quotes, else its estimated value (see
// leadValueCents). The lead row no longer stores a quote.
export function calculatePipelineValues(leads: ReadonlyArray<{ funnel_stage: string; lead_status: string; value_cents: number | null }>) {
  let preAppointmentCents = 0, postAppointmentCents = 0;
  for (const lead of leads) {
    if (lead.lead_status !== "Active") continue;
    if (PRE_APPOINTMENT.has(lead.funnel_stage)) preAppointmentCents += lead.value_cents ?? 0;
    if (POST_APPOINTMENT.has(lead.funnel_stage)) postAppointmentCents += lead.value_cents ?? 0;
  }
  return { preAppointmentCents, postAppointmentCents, totalCents: preAppointmentCents + postAppointmentCents };
}

const cents = z.number().int().safe();
const documentSchema = z.object({
  totalCents: cents.nonnegative(), taxCents: cents.nonnegative(), shippingCents: cents.nonnegative(), adjustmentCents: cents, documentDiscountCents: cents.nonnegative(),
  lines: z.array(z.object({ itemId: z.string().nullable(), name: z.string(), description: z.string(), quantity: z.string(), rateCents: cents, discountCents: cents, discountInput: z.string(), totalCents: cents, taxId: z.string().nullable(), taxPercent: z.string().nullable() })).min(1),
  taxes: z.array(z.object({ id: z.string().nullable(), name: z.string(), percent: z.string().nullable(), amountCents: cents.nonnegative() })),
});

export type FinancialClosure = { lead_id: string; to_stage: string; from_stage: string | null; changed_at: Date | string; value_cents: number | null };
export type FinancialInvoice = {
  lead_id: string; order_id: string; organization_id: string | null; invoice_id: string | null;
  invoice_state: string | null; document: unknown; verified_fingerprint: string | null;
  claim_token: string | null; claim_kind: string | null; legacy_unresolved: boolean | null;
};

export function verifiedInvoiceTotal(invoice: FinancialInvoice): number | null {
  if (!invoice.invoice_id || invoice.invoice_state !== "linked" || invoice.legacy_unresolved || (invoice.claim_token && invoice.claim_kind !== "payment") || !invoice.verified_fingerprint) return null;
  const parsed = documentSchema.safeParse(invoice.document);
  if (!parsed.success || commercialFingerprint(parsed.data) !== invoice.verified_fingerprint) return null;
  return parsed.data.totalCents;
}

export function calculateFinancialValues(closures: readonly FinancialClosure[], invoices: readonly FinancialInvoice[], period: { start?: Date; end?: Date; now: Date }) {
  const wins = new Set<string>(), losses = new Map<string, number | null>();
  for (const event of closures) {
    const at = new Date(event.changed_at).getTime();
    if (!Number.isFinite(at) || at > period.now.getTime() || (period.start && at < period.start.getTime()) || (period.end && at >= period.end.getTime()) || event.from_stage === event.to_stage) continue;
    if (event.to_stage === "Won") wins.add(event.lead_id);
    if (event.to_stage === "Lost") losses.set(event.lead_id, event.value_cents);
  }
  const seenInvoices = new Set<string>();
  const coveredLeads = new Set<string>(), incompleteLeads = new Set<string>();
  let wonCents = 0, verifiedInvoiceCount = 0;
  for (const invoice of invoices) {
    if (!wins.has(invoice.lead_id)) continue;
    const total = verifiedInvoiceTotal(invoice);
    if (total == null) { incompleteLeads.add(invoice.lead_id); continue; }
    coveredLeads.add(invoice.lead_id);
    const key = JSON.stringify([invoice.organization_id, invoice.invoice_id]);
    if (seenInvoices.has(key)) continue;
    seenInvoices.add(key);
    wonCents += total;
    verifiedInvoiceCount++;
  }
  for (const leadId of wins) if (!coveredLeads.has(leadId)) incompleteLeads.add(leadId);
  return {
    wonCents, wonLeadCount: wins.size, verifiedInvoiceCount, missingInvoiceLeadCount: incompleteLeads.size,
    lostCents: [...losses.values()].reduce<number>((sum, value) => sum + (value ?? 0), 0),
    lostLeadCount: losses.size, missingQuoteLeadCount: [...losses.values()].filter(value => value == null).length,
  };
}
export type FinancialValues = ReturnType<typeof calculateFinancialValues>;
