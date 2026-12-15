import { describe, expect, it } from "vitest";
import { normalizeCommercialInvoice, commercialFingerprint } from "@/lib/quotations/commercial-invoice";
import { analyticsMonthWindow } from "./analytics";
import { calculateFinancialValues, calculatePipelineValues, verifiedInvoiceTotal, type FinancialClosure, type FinancialInvoice } from "./financial-values";

const period = { ...analyticsMonthWindow("2026-12", "2026-12-02"), now: new Date("2026-12-02T12:00:00+08:00") };
const closure = (lead_id = "a", to_stage = "Won", changed_at = "2026-12-01T00:00:00+08:00", cycle = 1): FinancialClosure => ({ lead_id, cycle, to_stage, from_stage: "Decision Pending", changed_at, value_cents: 12345 });
function invoice(overrides: Partial<FinancialInvoice> = {}): FinancialInvoice {
  const document = normalizeCommercialInvoice({ invoice_id: "inv-a", total: 456.78, line_items: [{ name: "Test", quantity: 1, rate: 456.78 }] });
  return { lead_id: "a", lead_cycle: 1, order_id: "order-a", stage: "order", organization_id: "org", invoice_id: "inv-a", invoice_state: "linked", document, verified_fingerprint: commercialFingerprint(document), claim_token: null, claim_kind: null, legacy_unresolved: false, ...overrides };
}
function invoiceForTotal(total: number, invoiceId: string, overrides: Partial<FinancialInvoice> = {}): FinancialInvoice {
  const document = normalizeCommercialInvoice({ invoice_id: invoiceId, total, line_items: [{ name: "Test", quantity: 1, rate: total }] });
  return invoice({ invoice_id: invoiceId, document, verified_fingerprint: commercialFingerprint(document), ...overrides });
}

describe("active pipeline values", () => {
  it("partitions every requested stage and excludes closed/unresponsive", () => {
    const pre = ["Qualify Lead", "Nurture Lead – Long Term", "Activate Lead – Short Term", "Book Appointment", "Attend Appointment"];
    const post = ["Send Quotation", "Collect Deposit", "Decision Pending"];
    const rows = [...pre, ...post, "Won", "Lost", "Not Qualified"].map(funnel_stage => ({ funnel_stage, lead_status: "Active", value_cents: 101 }));
    rows.push({ funnel_stage: "Attend Appointment", lead_status: "Unresponsive", value_cents: 999999 });
    rows.push({ funnel_stage: "Send Quotation", lead_status: "Closed – Won", value_cents: 999999 });
    expect(calculatePipelineValues(rows)).toEqual({ preAppointmentCents: 505, postAppointmentCents: 303, totalCents: 808 });
  });
  it("retains zeros and treats null as zero", () => {
    expect(calculatePipelineValues([{ funnel_stage: "Qualify Lead", lead_status: "Active", value_cents: null }])).toEqual({ totalCents: 0, preAppointmentCents: 0, postAppointmentCents: 0 });
    expect(calculatePipelineValues([]).totalCents).toBe(0);
  });
});

describe("verified invoice snapshots", () => {
  it("uses invoice total rather than quote or deposit and permits payment-only claims", () => {
    expect(verifiedInvoiceTotal(invoice())).toBe(45678);
    expect(verifiedInvoiceTotal(invoice({ claim_token: "payment", claim_kind: "payment" }))).toBe(45678);
  });
  it.each([
    { invoice_id: null }, { invoice_state: "pending" }, { invoice_state: "uncertain" },
    { verified_fingerprint: null }, { verified_fingerprint: "stale" }, { document: null },
    { document: { totalCents: 999 } }, { legacy_unresolved: true }, { claim_token: "update", claim_kind: "update" },
  ])("excludes incomplete or unverified data: %j", overrides => {
    expect(verifiedInvoiceTotal(invoice(overrides))).toBeNull();
  });
  it("rejects edited documents even if fingerprint remains from the original", () => {
    const value = invoice();
    expect(verifiedInvoiceTotal({ ...value, document: { ...(value.document as object), totalCents: 60000 } })).toBeNull();
  });
  it("accepts a known zero invoice", () => {
    const document = normalizeCommercialInvoice({ invoice_id: "zero", total: 0, line_items: [{ name: "Zero", quantity: 1, rate: 0 }] });
    expect(verifiedInvoiceTotal(invoice({ document, verified_fingerprint: commercialFingerprint(document) }))).toBe(0);
  });
});

describe("monthly financial outcomes", () => {
  it("uses Singapore month boundaries, not UTC dates, and excludes future/no-op events", () => {
    const events = [closure("a", "Lost", "2026-11-30T16:00:00Z"), closure("b", "Lost", "2026-11-30T15:59:59.999Z"), closure("c", "Lost", "2026-12-31T16:00:00Z"), closure("d", "Lost", "2026-12-03T00:00:00+08:00"), { ...closure("e", "Lost"), from_stage: "Lost" }];
    expect(calculateFinancialValues(events, [], period)).toMatchObject({ lostLeadCount: 1, lostCents: 12345 });
  });
  it("excludes the end instant of a historical Singapore month independently of now", () => {
    const historicalPeriod = { ...analyticsMonthWindow("2026-11", "2026-12-02"), now: period.now };
    const events = [closure("last", "Lost", "2026-11-30T15:59:59.999Z"), closure("next", "Lost", "2026-11-30T16:00:00Z")];
    expect(calculateFinancialValues(events, [], historicalPeriod)).toMatchObject({ lostLeadCount: 1, lostCents: 12345 });
  });
  it("deduplicates leads per outcome and invoices across event/order fan-out", () => {
    const result = calculateFinancialValues([closure(), closure(), closure("a", "Lost"), closure("a", "Lost"), closure("b")], [invoice(), invoice(), invoice({ order_id: "b", invoice_id: "inv-b" }), invoice({ lead_id: "b", invoice_id: "inv-a" })], period);
    expect(result).toMatchObject({ wonLeadCount: 2, verifiedInvoiceCount: 2, wonCents: 91356, lostLeadCount: 1, lostCents: 12345, missingInvoiceLeadCount: 0 });
  });
  it("reports partial coverage including a won lead with an unverified second order", () => {
    expect(calculateFinancialValues([closure(), closure("b"), closure("c", "Lost")], [invoice(), invoice({ order_id: "unverified", invoice_id: "inv-b", verified_fingerprint: null })], period)).toMatchObject({ wonCents: 45678, missingInvoiceLeadCount: 2, verifiedInvoiceCount: 1 });
  });
  it("reports missing quotes without dropping lost leads", () => {
    expect(calculateFinancialValues([{ ...closure("a", "Lost"), value_cents: null }, { ...closure("b", "Lost"), value_cents: 0 }], [], period)).toMatchObject({ lostCents: 0, lostLeadCount: 2, missingQuoteLeadCount: 1 });
  });
  it("all-time deduplicates independently, includes old history, and ignores invoices without a win", () => {
    expect(calculateFinancialValues([closure("a", "Won", "2026-08-01T00:00:00+08:00"), closure()], [invoice(), invoice({ lead_id: "not-won", invoice_id: "other" })], { now: period.now })).toMatchObject({ wonCents: 45678, wonLeadCount: 1 });
  });
  it("keeps repeat monthly sales in their own enquiry while all-time combines them once per invoice", () => {
    const now = new Date("2026-03-20T12:00:00+08:00");
    const closures = [
      closure("repeat", "Won", "2026-01-10T10:00:00+08:00", 1),
      closure("repeat", "Won", "2026-03-08T10:00:00+08:00", 2),
    ];
    const invoices = [
      invoiceForTotal(1000, "inv-jan", { lead_id: "repeat", lead_cycle: 1, order_id: "order-jan" }),
      invoiceForTotal(600, "inv-mar", { lead_id: "repeat", lead_cycle: 2, order_id: "order-mar" }),
    ];
    const january = { ...analyticsMonthWindow("2026-01", "2026-03-20"), now };
    const march = { ...analyticsMonthWindow("2026-03", "2026-03-20"), now };
    expect(calculateFinancialValues(closures, invoices, january)).toMatchObject({ wonCents: 100000, wonLeadCount: 1, verifiedInvoiceCount: 1, missingInvoiceLeadCount: 0 });
    expect(calculateFinancialValues(closures, invoices, march)).toMatchObject({ wonCents: 60000, wonLeadCount: 1, verifiedInvoiceCount: 1, missingInvoiceLeadCount: 0 });
    expect(calculateFinancialValues(closures, invoices, { now })).toMatchObject({ wonCents: 160000, wonLeadCount: 1, verifiedInvoiceCount: 2, missingInvoiceLeadCount: 0 });
  });
  it("does not let a declined sibling quote make a fully verified won order incomplete", () => {
    const declinedSibling = invoice({
      lead_cycle: 1,
      order_id: "declined-quote",
      stage: "declined",
      invoice_id: null,
      invoice_state: null,
      document: null,
      verified_fingerprint: null,
    });
    expect(calculateFinancialValues([closure()], [invoice(), declinedSibling], period)).toMatchObject({ wonCents: 45678, missingInvoiceLeadCount: 0, verifiedInvoiceCount: 1 });
  });
  it("sums separate lost enquiries while deduplicating each enquiry and counting distinct leads", () => {
    const events = [
      { ...closure("repeat", "Lost", "2026-12-01T10:00:00+08:00", 1), value_cents: 100000 },
      { ...closure("repeat", "Lost", "2026-12-05T10:00:00+08:00", 2), value_cents: 60000 },
      { ...closure("repeat", "Lost", "2026-12-05T10:00:00+08:00", 2), value_cents: 60000 },
      { ...closure("other", "Lost", "2026-12-06T10:00:00+08:00", 1), value_cents: 25000 },
    ];
    expect(calculateFinancialValues(events, [], { ...period, now: new Date("2026-12-20T12:00:00+08:00") })).toMatchObject({ lostCents: 185000, lostLeadCount: 2, missingQuoteLeadCount: 0 });
  });
  it("keeps missing-quote and lost counts as distinct leads across repeat enquiries", () => {
    const events = [
      { ...closure("repeat", "Lost", "2026-12-01T10:00:00+08:00", 1), value_cents: null },
      { ...closure("repeat", "Lost", "2026-12-05T10:00:00+08:00", 2), value_cents: null },
    ];
    expect(calculateFinancialValues(events, [], { ...period, now: new Date("2026-12-20T12:00:00+08:00") })).toMatchObject({ lostCents: 0, lostLeadCount: 1, missingQuoteLeadCount: 1 });
  });
  it("returns a complete zero for an empty period", () => {
    expect(calculateFinancialValues([], [], period)).toEqual({ wonCents: 0, wonLeadCount: 0, verifiedInvoiceCount: 0, missingInvoiceLeadCount: 0, lostCents: 0, lostLeadCount: 0, missingQuoteLeadCount: 0 });
  });
});
