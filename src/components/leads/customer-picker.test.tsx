import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/actions/leads", () => ({ searchCustomers: vi.fn() }));

import { bookingCustomerPayload, CustomerPicker, existingCustomerChoice, newCustomerMobileSeed, type CustomerChoice, type LeadCustomer } from "./customer-picker";

const own = (contact: Partial<LeadCustomer> = {}): LeadCustomer => ({
  id: "00000000-0000-4000-8000-000000000001", name: "Bren", mobile: null, telegram_chat_id: null, ...contact,
});
const other: LeadCustomer = { id: "00000000-0000-4000-8000-000000000002", name: "Fenwick", mobile: null, telegram_chat_id: null };

describe("bookingCustomerPayload", () => {
  it("sends a mobile typed for the lead's own customer as a contact edit under its current name", () => {
    expect(bookingCustomerPayload(existingCustomerChoice(own()), own(), " +6598439326 "))
      .toEqual({ mode: "new", name: "Bren", mobile: "+6598439326" });
  });

  it("keeps the own customer as it is when no mobile is typed", () => {
    expect(bookingCustomerPayload(existingCustomerChoice(own()), own(), "  "))
      .toEqual({ mode: "existing", customer_id: own().id });
  });

  it("never applies the typed mobile to a different existing customer", () => {
    expect(bookingCustomerPayload(existingCustomerChoice(other), own(), "+6598439326"))
      .toEqual({ mode: "existing", customer_id: other.id });
  });

  it("does not replace a mobile the own customer already has", () => {
    const customer = own({ mobile: "+6591234567" });
    expect(bookingCustomerPayload(existingCustomerChoice(customer), customer, "+6598439326"))
      .toEqual({ mode: "existing", customer_id: customer.id });
  });

  it("sends the described customer for the create-new choice", () => {
    expect(bookingCustomerPayload({ mode: "new", name: " Bren ", mobile: " 98439326 " }, own(), "+6591234567"))
      .toEqual({ mode: "new", name: "Bren", mobile: "98439326" });
  });
});

describe("newCustomerMobileSeed", () => {
  it("keeps a mobile already typed for the lead's customer", () => {
    expect(newCustomerMobileSeed("+6598439326", "+6591234567")).toBe("+6598439326");
  });

  it("falls back to the lead's mobile when nothing has been typed", () => {
    expect(newCustomerMobileSeed("", "+6591234567")).toBe("+6591234567");
  });

  it("falls back to an empty mobile when neither source has one", () => {
    expect(newCustomerMobileSeed("", null)).toBe("");
  });
});

describe("CustomerPicker mobile field", () => {
  const render = (value: CustomerChoice, leadCustomer: LeadCustomer | null, ownMobile = "") => renderToStaticMarkup(
    <CustomerPicker defaultName="Bren" defaultMobile={null} value={value} onChange={vi.fn()}
      leadCustomer={leadCustomer} ownMobile={ownMobile} onOwnMobileChange={vi.fn()}/>,
  );
  const mobileInput = (markup: string) => markup.match(/<input[^>]*id="customer-mobile"[^>]*>/)?.[0];
  const mobileSelect = (markup: string) => markup.match(/<select[^>]*id="customer-mobile-country"[^>]*>/)?.[0];
  const text = (markup: string) => markup.replace(/&#x27;/g, "'");
  const classTokens = (element: string | undefined) => element?.match(/class="([^"]*)"/)?.[1].split(/\s+/) ?? [];

  it("asks for a labelled, required mobile when the own customer has no contact at all", () => {
    const markup = render(existingCustomerChoice(own()), own());
    expect(markup).toContain("No mobile or Telegram on file");
    expect(markup).toMatch(/<label[^>]*for="customer-mobile"/);
    expect(mobileInput(markup)).toContain("required");
    expect(markup.indexOf("Booking as")).toBeLessThan(markup.indexOf('id="customer-mobile"'));
  });

  it("gives both mobile controls a visible border", () => {
    const markup = render(existingCustomerChoice(own()), own());
    expect(classTokens(mobileInput(markup))).toContain("border");
    expect(classTokens(mobileInput(markup))).toContain("border-slate-200");
    expect(classTokens(mobileSelect(markup))).toContain("border");
    expect(classTokens(mobileSelect(markup))).toContain("border-slate-200");
  });

  it("labels the mode button as a contact edit when the lead has a customer", () => {
    const markup = text(render(existingCustomerChoice(own()), own()));
    expect(markup).toContain("Change this customer's name or mobile");
    expect(markup).not.toContain("Create new customer from this lead");
  });

  it("keeps the create-new label when the lead has no customer", () => {
    const markup = text(render(existingCustomerChoice(own()), null));
    expect(markup).toContain("Create new customer from this lead");
    expect(markup).not.toContain("Change this customer's name or mobile");
  });

  it("connects the save hint to the own customer's mobile field", () => {
    const markup = render(existingCustomerChoice(own()), own());
    expect(markup).toContain('id="own-customer-mobile-hint"');
    expect(markup).toContain("Saved to this customer when you book.");
    expect(mobileInput(markup)).toContain('aria-describedby="own-customer-mobile-hint"');
  });

  it("does not show the customer-save hint in create-new mode", () => {
    const markup = render({ mode: "new", name: "Bren", mobile: "" }, own());
    expect(mobileInput(markup)).toBeDefined();
    expect(markup).not.toContain("own-customer-mobile-hint");
    expect(markup).not.toContain("Saved to this customer when you book.");
  });

  it("offers an optional mobile when the own customer has a Telegram chat", () => {
    const customer = own({ telegram_chat_id: "123456789" });
    const input = mobileInput(render(existingCustomerChoice(customer), customer));
    expect(input).toBeDefined();
    expect(input).not.toContain("required");
  });

  it("shows the number already typed", () => {
    expect(mobileInput(render(existingCustomerChoice(own()), own(), "+6598439326"))).toContain('value="+6598439326"');
  });

  it("shows no field or hint when the own customer already has a mobile", () => {
    const customer = own({ mobile: "+6591234567" });
    const markup = render(existingCustomerChoice(customer), customer);
    expect(mobileInput(markup)).toBeUndefined();
    expect(markup).not.toContain("own-customer-mobile-hint");
  });

  it("shows no field or hint when a different existing customer is picked", () => {
    const markup = render(existingCustomerChoice(other), own());
    expect(mobileInput(markup)).toBeUndefined();
    expect(markup).not.toContain("own-customer-mobile-hint");
  });
});
