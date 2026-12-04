import { describe, expect, it } from "vitest";
import { commercialEqual, commercialUpdateLines, commercialFromQuotation, exactCents, invoiceUpdateIssues, normalizeCommercialInvoice } from "./commercial-invoice";
import type { ZohoInvoice } from "@/lib/zoho/books";
const line = { item_id: "a", name: "Curtain", description: "Room", quantity: 2, rate: 50, discount: "0%" };
const invoice: ZohoInvoice = { invoice_id: "i", total: 100, line_items: [line] };
describe("commercial invoice authority", () => {
  it("preserves signed waiver lines and detects same-total item changes", () => {
    const value = { invoice_id: "i", total: 4730, line_items: [{ name: "Curtains", quantity: 1, rate: 4730 }, { name: "Installation", quantity: 23, rate: 10 }, { name: "Installation waiver", quantity: 1, rate: -230, item_total: -230 }] };
    const document = normalizeCommercialInvoice(value);
    expect(document.lines.map(line => line.totalCents)).toEqual([473000, 23000, -23000]);
    expect(commercialEqual(document, normalizeCommercialInvoice({ ...value, line_items: value.line_items.map(line => ({ ...line, name: line.name + " changed" })) }))).toBe(false);
  });
  it("rounds signed half cents symmetrically and rejects positive-item overdiscount", () => {
    expect(normalizeCommercialInvoice({ invoice_id: "i", total: 0.98, line_items: [{ name: "Base", quantity: 1, rate: 1 }, { name: "Waiver", quantity: 0.5, rate: -0.03, item_total: -0.02 }] }).lines[1].totalCents).toBe(-2);
    expect(() => normalizeCommercialInvoice({ invoice_id: "i", total: 99, line_items: [{ name: "Base", quantity: 1, rate: 100 }, { name: "Invalid", quantity: 1, rate: 1, discount: 2 }] })).toThrow();
  });
  it("matches a manual CRM item when Zoho assigns a catalogue ID without ignoring conflicting explicit IDs",()=>{
    const manual=normalizeCommercialInvoice({...invoice,line_items:[{...line,item_id:undefined}]});
    expect(commercialEqual(manual,normalizeCommercialInvoice(invoice))).toBe(true);
    expect(commercialEqual(normalizeCommercialInvoice(invoice),normalizeCommercialInvoice({...invoice,line_items:[{...line,item_id:"other"}]}))).toBe(false);
  });
  it("compares order-insensitively while preserving duplicate multiplicity", () => {
    const a = { ...line, name: "A" }, b = { ...line, name: "B" };
    expect(commercialEqual(normalizeCommercialInvoice({ ...invoice, total: 200, line_items: [a, b] }), normalizeCommercialInvoice({ ...invoice, total: 200, line_items: [b, a] }))).toBe(true);
    expect(commercialEqual(normalizeCommercialInvoice({ ...invoice, total: 200, line_items: [a, a] }), normalizeCommercialInvoice({ ...invoice, total: 200, line_items: [a, b] }))).toBe(false);
  });
  it.each([{ name: "Other" }, { description: "Other" }, { item_id: "other" }, { quantity: 1, rate: 100 }])("same total different items mismatch %j", patch => {
    expect(commercialEqual(normalizeCommercialInvoice(invoice), normalizeCommercialInvoice({ ...invoice, line_items: [{ ...line, ...patch }] }))).toBe(false);
  });
  it("normalizes effective percent versus flat discount and fractional quantities", () => {
    const a = normalizeCommercialInvoice({ ...invoice, total: 45, line_items: [{ ...line, quantity: 0.5, rate: 100, discount: "10%" }] });
    const b = normalizeCommercialInvoice({ ...invoice, total: 45, line_items: [{ ...line, quantity: 0.5, rate: 100, discount: 5 }] });
    expect(commercialEqual(a, b)).toBe(true);
  });
  it("preserves and compares tax breakdown, shipping, negative adjustment and document discount", () => {
    const value = normalizeCommercialInvoice({ ...invoice, total: 104, tax_total: 9, taxes: [{ tax_id: "GST", tax_name: "GST", tax_percentage: 9, tax_amount: 9 }], shipping_charge: 10, adjustment: -5, discount: 10, line_items: [{ ...line, tax_id: "GST", tax_percentage: 9 }] });
    expect(value).toMatchObject({ totalCents: 10400, taxCents: 900, shippingCents: 1000, adjustmentCents: -500, documentDiscountCents: 1000 });
    expect(value.lines[0].taxId).toBe("GST");
  });
  it("survives JSONB object key reordering without losing equality", () => {
    const document = normalizeCommercialInvoice(invoice);
    const reordered = { ...document, lines: document.lines.map(line => Object.fromEntries(Object.entries(line).reverse())) } as typeof document;
    expect(commercialEqual(document, reordered)).toBe(true);
  });
  it("preserves percent semantics through the three-cent rounding boundary", () => {
    const document = normalizeCommercialInvoice({ invoice_id: "i", total: 0.02, line_items: [{ name: "Tiny", quantity: 1, rate: 0.03, discount: "50%" }] });
    const payload = commercialUpdateLines(document);
    expect(payload[0].discount).toBe("50%");
    expect(commercialEqual(document, normalizeCommercialInvoice({ invoice_id: "i", total: 0.02, line_items: payload }))).toBe(true);
  });
  it("initial quote basis and zero-tax invoice compare equal", () => {
    expect(commercialEqual(commercialFromQuotation([{ zohoItemId: "a", name: "Curtain", description: "Room", quantity: 2, rateCents: 5000, discountPercent: 0 }], 10000), normalizeCommercialInvoice(invoice))).toBe(true);
  });
  it("treats an empty Zoho tax_id as no tax in both orientations, including persisted snapshots", () => {
    const untaxed = normalizeCommercialInvoice(invoice);
    const remote = normalizeCommercialInvoice({ ...invoice, line_items: [{ ...line, tax_id: "" }] });
    expect(remote.lines[0].taxId).toBeNull();
    expect(commercialEqual(untaxed, remote)).toBe(true);
    const persisted = { ...untaxed, lines: untaxed.lines.map(line => ({ ...line, taxId: "" })) };
    expect(commercialEqual(persisted, untaxed)).toBe(true);
    expect(commercialEqual(untaxed, persisted)).toBe(true);
    expect(commercialEqual(persisted, remote)).toBe(true);
    const omitted = JSON.parse(JSON.stringify(untaxed)) as typeof untaxed;
    Reflect.deleteProperty(omitted.lines[0], "taxId");
    expect(commercialEqual(omitted, untaxed)).toBe(true);
  });
  it("treats an empty persisted tax breakdown id as no-tax while keeping entries distinct", () => {
    const emptyId = { ...normalizeCommercialInvoice(invoice), taxes: [{ id: "", name: "GST", percent: "0", amountCents: 0 }] };
    const nullId = { ...emptyId, taxes: [{ id: null, name: "GST", percent: "0", amountCents: 0 }] };
    expect(commercialEqual(emptyId, nullId)).toBe(true);
    expect(commercialEqual(nullId, { ...nullId, taxes: [{ id: "T1", name: "GST", percent: "0", amountCents: 0 }] })).toBe(false);
    expect(commercialEqual(nullId, { ...nullId, taxes: [{ id: null, name: "GST", percent: "0", amountCents: 1 }] })).toBe(false);
  });
  it("still distinguishes real tax IDs and rates from each other and from no-tax lines", () => {
    const taxed = (id: string, percent = 9) => normalizeCommercialInvoice({ ...invoice, total: 109, tax_total: 9, taxes: [{ tax_id: id, tax_name: "GST", tax_percentage: percent, tax_amount: 9 }], line_items: [{ ...line, tax_id: id, tax_percentage: percent }] });
    expect(commercialEqual(taxed("T1"), taxed("T2"))).toBe(false);
    expect(commercialEqual(taxed("T1"), taxed("T1", 8))).toBe(false);
    const untaxedLine = normalizeCommercialInvoice({ ...invoice, total: 109, tax_total: 9, taxes: [{ tax_id: "T1", tax_name: "GST", tax_percentage: 9, tax_amount: 9 }], line_items: [{ ...line, tax_id: "", tax_percentage: 9 }] });
    expect(commercialEqual(taxed("T1"), untaxedLine)).toBe(false);
  });
  it.each([undefined, null, NaN, "100.001", "1e2", "-2"])('rejects missing/malformed/sub-cent money %s', value => expect(() => exactCents(value)).toThrow());
  it.each([{ line_items: undefined }, { tax_total: 1 }, { total: 99 }, { is_inclusive_tax: true }, { line_items: [{ ...line, item_total: 99 }] }])("does not claim equality for unverifiable financials %j", patch => expect(() => normalizeCommercialInvoice({ ...invoice, ...patch })).toThrow());
  const unpaid = { ...invoice, status: "sent", balance: 100, payment_made: 0, credits_applied: 0, write_off_amount: 0, ach_payment_initiated: false };
  it("permits documented verified unpaid fields without inventing a retainer field", () => expect(invoiceUpdateIssues(unpaid)).toEqual([]));
  it.each([{ status: "paid" }, { payment_made: 1 }, { credits_applied: 1 }, { write_off_amount: undefined }, { ach_payment_initiated: true }, { tax_amount_withheld: 1 }, { balance: undefined }])("blocks unsafe update %j", patch => expect(invoiceUpdateIssues({ ...unpaid, ...patch }).length).toBeGreaterThan(0));
});
