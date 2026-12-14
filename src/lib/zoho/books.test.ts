import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./connection", () => ({
  getZohoAccessContext: vi.fn(async () => ({ accessToken: "token", organizationId: "org", apiBaseUrl: "https://www.zohoapis.com/books/v3", crmKeyApiName: "cf_crm_quote_key", crmKeyFieldId: "field", estimateTemplateId: "template", tokenVersion: 1, requestedScopes: ["ZohoBooks.invoices.READ", "ZohoBooks.invoices.CREATE", "ZohoBooks.invoices.UPDATE", "ZohoBooks.customerpayments.READ", "ZohoBooks.customerpayments.CREATE"] })),
  getZohoConnectionSummary: vi.fn(async () => ({ connection: { status: "connected", estimate_crm_key_api_name: "cf_crm_quote_key", estimate_crm_key_id: "field", estimate_template_id: "template", verified_capabilities: { crmKeyUnique: false } } })),
  // The financial write path reads capabilities through this side-effect-free
  // accessor — mirroring the default non-unique field.
  getZohoVerifiedCapabilities: vi.fn(async () => ({ crmKeyUnique: false })),
}));

const envelope = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

beforeEach(() => {
  vi.resetModules();
  process.env.ZOHO_OAUTH_CLIENT_ID = "client";
  process.env.ZOHO_OAUTH_CLIENT_SECRET = "secret";
  process.env.ZOHO_ESTIMATE_CRM_KEY_API_NAME = "cf_crm_quote_key";
  process.env.ZOHO_ESTIMATE_CRM_KEY_ID = "field";
  process.env.ZOHO_ESTIMATE_TEMPLATE_ID = "template";
  process.env.ZOHO_PAYMENT_ACCOUNT_ID = "8639631000000122011";
});

describe("Zoho Books transport safety", () => {
  it("creates an estimate only after checking the CRM Quote Key", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [], page_context: { has_more_page: false } }))
      .mockResolvedValueOnce(envelope({ code: 0, estimate: { estimate_id: "new", estimate_number: "Q-1", status: "draft", total: 100 } }));
    vi.stubGlobal("fetch", fetchMock);
    const { syncZohoEstimate } = await import("./books");
    await expect(syncZohoEstimate({ crmQuoteKey: "crm-key", payload: { customer_id: "customer" } })).resolves.toMatchObject({ estimate_id: "new" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("custom_field=");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "POST" });
  });

  it("checks full estimate records when reconciling a non-unique CRM Quote Key", async () => {
    const unrelated = { estimate_id: "other", estimate_number: "Q-0", status: "draft", total: 50, cf_crm_quote_key: "crm-key" };
    const matching = { estimate_id: "match", estimate_number: "Q-1", status: "draft", total: 100, cf_crm_quote_key: "crm-key" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [unrelated, matching], page_context: { has_more_page: false } }))
      .mockResolvedValueOnce(envelope({ code: 0, estimate: { ...unrelated, custom_fields: [] } }))
      .mockResolvedValueOnce(envelope({ code: 0, estimate: { ...matching, custom_fields: [{ api_name: "cf_crm_quote_key", value: "crm-key" }] } }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("crm-key")).resolves.toEqual([
      expect.objectContaining({ estimate_id: "match" }),
    ]);
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("custom_field=");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("uses Zoho's unique-field upsert when the bound CRM key is unique", async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoVerifiedCapabilities).mockResolvedValueOnce({ crmKeyUnique: true } as unknown as Awaited<ReturnType<typeof connection.getZohoVerifiedCapabilities>>);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [], page_context: { has_more_page: false } }))
      .mockResolvedValueOnce(envelope({ code: 0, estimate: { estimate_id: "upserted", estimate_number: "Q-2", status: "draft", total: 100 } }));
    vi.stubGlobal("fetch", fetchMock);
    const { syncZohoEstimate } = await import("./books");
    await expect(syncZohoEstimate({ crmQuoteKey: "unique-key", payload: { customer_id: "customer" } })).resolves.toMatchObject({ estimate_id: "upserted" });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "PUT", headers: {
      "X-Unique-Identifier-Key": "cf_crm_quote_key", "X-Unique-Identifier-Value": "unique-key", "X-Upsert": "true",
    } });
  });

  it("updates a known estimate by id without a lookup or create", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimate: { estimate_id: "known", estimate_number: "Q-1", status: "draft", total: 100 } }));
    vi.stubGlobal("fetch", fetchMock);
    const { syncZohoEstimate } = await import("./books");
    await expect(syncZohoEstimate({ crmQuoteKey: "crm-key", payload: {}, estimateId: "known" })).resolves.toMatchObject({ estimate_id: "known" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/estimates/known");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "PUT" });
  });

  it("finds an existing estimate by its exact quotation number", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, estimates: [
      { estimate_id: "match", estimate_number: "QT-677806", status: "draft", total: 1500 },
      { estimate_id: "other", estimate_number: "QT-677806-A", status: "draft", total: 1500 },
    ] }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimateByNumber } = await import("./books");

    await expect(findZohoEstimateByNumber("QT-677806")).resolves.toEqual([
      expect.objectContaining({ estimate_id: "match" }),
    ]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("estimate_number=QT-677806");
  });

  it("reconciles an uncertain create response by CRM Quote Key without posting twice", async () => {
    const recovered = {
      estimate_id: "recovered", estimate_number: "Q-1", status: "draft", total: 100,
      cf_crm_quote_key: "crm-key",
      custom_fields: [{ api_name: "cf_crm_quote_key", value: "crm-key" }],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [], page_context: { has_more_page: false } }))
      .mockResolvedValueOnce(envelope({ code: 1, message: "uncertain" }, 500))
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [recovered], page_context: { has_more_page: false } }))
      .mockResolvedValueOnce(envelope({ code: 0, estimate: recovered }));
    vi.stubGlobal("fetch", fetchMock);
    const { syncZohoEstimate } = await import("./books");
    await expect(syncZohoEstimate({ crmQuoteKey: "crm-key", payload: {} })).resolves.toMatchObject({ estimate_id: "recovered" });
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === "POST" && String(call[0]).includes("/estimates"))).toHaveLength(1);
  });

  it("never retries a non-idempotent invoice POST", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 1, message: "uncertain" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    const { convertZohoEstimateToInvoice } = await import("./books");
    await expect(convertZohoEstimateToInvoice("estimate")).rejects.toThrow("uncertain");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats the documented bare acknowledgement as a conversion to reconcile", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, message: "The invoices have been created." }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const { convertZohoEstimateToInvoice } = await import("./books");
    await expect(convertZohoEstimateToInvoice("estimate")).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns the inline invoice when Zoho includes one", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, invoice: { invoice_id: "inv-1", invoice_number: "INV-9" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { convertZohoEstimateToInvoice } = await import("./books");
    await expect(convertZohoEstimateToInvoice("estimate")).resolves.toMatchObject({ invoice_id: "inv-1", invoice_number: "INV-9" });
  });

  it("recognizes a nested per-estimate refusal as a rejection, not a lost response", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        message: "Selected quotes have been converted to invoices.",
        data: { code: 1002, ids: ["estimate"], message: "Some of the quotes cannot be converted to Invoices." },
      }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const { convertZohoEstimateToInvoice } = await import("./books");
    const { ZohoEstimateConversionRejectedError } = await import("./conversion-error");
    const error = await convertZohoEstimateToInvoice("estimate").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZohoEstimateConversionRejectedError);
    expect((error as { code?: number }).code).toBe(1002);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects even when a refusal arrives alongside an invoice object", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        invoice: { invoice_id: "inv-1" },
        data: { code: 1002, ids: ["estimate"] },
      }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const { convertZohoEstimateToInvoice } = await import("./books");
    const { ZohoEstimateConversionRejectedError } = await import("./conversion-error");
    await expect(convertZohoEstimateToInvoice("estimate")).rejects.toBeInstanceOf(ZohoEstimateConversionRejectedError);
  });

  it("treats loosely-shaped data as an acknowledgement, not a refusal", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, data: { code: "1002" } }))
      .mockResolvedValueOnce(envelope({ code: 0, data: [{ code: 1002 }] }));
    vi.stubGlobal("fetch", fetchMock);
    const { convertZohoEstimateToInvoice } = await import("./books");
    await expect(convertZohoEstimateToInvoice("estimate")).resolves.toBeNull();
    await expect(convertZohoEstimateToInvoice("estimate")).resolves.toBeNull();
  });

  it("renames an invoice with auto-number generation disabled", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, invoice: { invoice_id: "inv-1", invoice_number: "INV-677816" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { renameZohoInvoice } = await import("./books");

    await expect(renameZohoInvoice("inv-1", "INV-677816")).resolves.toMatchObject({ invoice_id: "inv-1", invoice_number: "INV-677816" });

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/invoices/inv-1");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("ignore_auto_number_generation=true");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ invoice_number: "INV-677816" });
  });

  it("throws when Zoho does not return the renamed invoice", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const { renameZohoInvoice } = await import("./books");

    await expect(renameZohoInvoice("inv-1", "INV-677816")).rejects.toThrow("did not return the renumbered invoice");
  });

  it("blocks the invoice rename before any Zoho call when update consent is missing", async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockResolvedValueOnce({
      accessToken: "token", organizationId: "org", apiBaseUrl: "https://www.zohoapis.com/books/v3",
      crmKeyApiName: "cf_crm_quote_key", crmKeyFieldId: "field", estimateTemplateId: "template",
      connectionId: "connection", tokenVersion: 1,
      requestedScopes: ["ZohoBooks.invoices.READ", "ZohoBooks.invoices.CREATE"],
    });
    vi.stubGlobal("fetch", vi.fn());
    const { renameZohoInvoice } = await import("./books");

    await expect(renameZohoInvoice("inv-1", "INV-677816")).rejects.toThrow("Zoho Books needs permission to number invoices. Nothing was sent to Zoho. To fix: an admin opens Integrations in the top menu, clicks Reconnect Zoho Books, signs in to Zoho and clicks Accept. Then try again.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("assertZohoInvoiceNumberingReady passes only when invoice update consent was granted", async () => {
    const connection = await import("./connection");
    const { assertZohoInvoiceNumberingReady } = await import("./books");

    await expect(assertZohoInvoiceNumberingReady()).resolves.toBeUndefined();

    vi.mocked(connection.getZohoAccessContext).mockResolvedValueOnce({
      accessToken: "token", organizationId: "org", apiBaseUrl: "https://www.zohoapis.com/books/v3",
      crmKeyApiName: "cf_crm_quote_key", crmKeyFieldId: "field", estimateTemplateId: "template",
      connectionId: "connection", tokenVersion: 1,
      requestedScopes: ["ZohoBooks.invoices.READ", "ZohoBooks.invoices.CREATE"],
    });
    await expect(assertZohoInvoiceNumberingReady()).rejects.toThrow("Zoho Books needs permission to number invoices. Nothing was sent to Zoho. To fix: an admin opens Integrations in the top menu, clicks Reconnect Zoho Books, signs in to Zoho and clicks Accept. Then try again.");
  });

  it("records a PayNow deposit against one invoice and the configured bank account", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, payment: { payment_id: "payment-1", payment_number: "91" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoCustomerPayment } = await import("./books");

    await expect(createZohoCustomerPayment({
      customerId: "customer-1", invoiceId: "invoice-1", amountCents: 75000,
      date: "2026-09-07", referenceNumber: "CRM-DW-2026-0025-DEPOSIT",
      accountId: "8639631000000122011", paymentMode: "PayNow",
    })).resolves.toMatchObject({ payment_id: "payment-1" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      customer_id: "customer-1", payment_mode: "PayNow", amount: 750,
      account_id: "8639631000000122011",
      description: "Deposit received for CRM-DW-2026-0025-DEPOSIT",
      invoices: [{ invoice_id: "invoice-1", amount_applied: 750 }],
    });
  });

  it("uses a caller-supplied customer payment description", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, payment: { payment_id: "payment-2" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoCustomerPayment } = await import("./books");

    await createZohoCustomerPayment({
      customerId: "customer-1", invoiceId: "invoice-1", amountCents: 125000,
      date: "2026-12-15", referenceNumber: "CRM-DW-2026-0025-BAL-1",
      accountId: "8639631000000122011", paymentMode: "PayNow",
      description: "Balance received for CRM-DW-2026-0025-BAL-1",
    });

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      reference_number: "CRM-DW-2026-0025-BAL-1",
      description: "Balance received for CRM-DW-2026-0025-BAL-1",
    });
  });

  it("blocks the workflow before invoice creation when payment write consent is missing", async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockResolvedValueOnce({
      accessToken: "token", organizationId: "org", apiBaseUrl: "https://www.zohoapis.com/books/v3",
      crmKeyApiName: "cf_crm_quote_key", crmKeyFieldId: "field", estimateTemplateId: "template",
      connectionId: "connection", tokenVersion: 1, requestedScopes: ["ZohoBooks.customerpayments.READ"],
    });
    vi.stubGlobal("fetch", vi.fn());
    const { assertZohoCustomerPaymentsReady } = await import("./books");

    await expect(assertZohoCustomerPaymentsReady()).rejects.toThrow("Zoho Books needs permission to record customer payments. Nothing was sent to Zoho. To fix: an admin opens Integrations in the top menu, clicks Reconnect Zoho Books, signs in to Zoho and clicks Accept. Then try again.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never retries a non-idempotent customer payment POST", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 1, message: "uncertain" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoCustomerPayment } = await import("./books");

    await expect(createZohoCustomerPayment({
      customerId: "customer-1", invoiceId: "invoice-1", amountCents: 75000,
      date: "2026-09-07", referenceNumber: "CRM-DW-2026-0025-DEPOSIT",
      accountId: "8639631000000122011", paymentMode: "PayNow",
    })).rejects.toThrow("uncertain");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a safe GET after a transient Zoho response", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 1070, message: "busy" }))
      .mockResolvedValueOnce(envelope({ code: 0, items: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoItems } = await import("./books");
    await expect(listZohoItems()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a successful HTTP response that is not a PDF", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { getZohoEstimatePdf } = await import("./books");
    await expect(getZohoEstimatePdf("estimate")).rejects.toThrow("invalid quotation PDF");
  });

  it("downloads an invoice as a validated PDF", async () => {
    const pdf = `%PDF-${"x".repeat(120)}`;
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(pdf, { status: 200, headers: { "content-type": "application/pdf" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { getZohoInvoicePdf } = await import("./books");

    await expect(getZohoInvoicePdf("invoice-1")).resolves.toEqual(new TextEncoder().encode(pdf));
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/invoices/invoice-1");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("accept=pdf");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ headers: expect.objectContaining({ Accept: "application/pdf" }) });
  });

  it("rejects an invoice response that is not a PDF", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } })));
    const { getZohoInvoicePdf } = await import("./books");
    await expect(getZohoInvoicePdf("invoice-1")).rejects.toThrow("invalid invoice PDF");
  });
});

describe("listZohoCustomerPayments", () => {
  it("reads customerpayments across two pages", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, customerpayments: [{ payment_id: "pay-1" }], page_context: { has_more_page: true } }))
      .mockResolvedValueOnce(envelope({ code: 0, customerpayments: [{ payment_id: "pay-2" }], page_context: { has_more_page: false } }));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoCustomerPayments } = await import("./books");

    await expect(listZohoCustomerPayments("customer-1")).resolves.toEqual([{ payment_id: "pay-1" }, { payment_id: "pay-2" }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("page=1");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("page=2");
  });

  it.each([
    ["the old customer_payments key", { code: 0, customer_payments: [{ payment_id: "pay-1" }], page_context: { has_more_page: false } }],
    ["a missing has_more_page flag", { code: 0, customerpayments: [], page_context: {} }],
    ["a non-boolean has_more_page flag", { code: 0, customerpayments: [], page_context: { has_more_page: "false" } }],
    ["a payment summary without payment_id", { code: 0, customerpayments: [{ payment_number: "PAY-1" }], page_context: { has_more_page: false } }],
    ["a non-array customerpayments value", { code: 0, customerpayments: null, page_context: { has_more_page: false } }],
  ])("throws fail-closed on %s", async (_label, body) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope(body));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoCustomerPayments } = await import("./books");

    await expect(listZohoCustomerPayments("customer-1")).rejects.toThrow("Zoho customer payment lookup returned an incomplete page");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("listZohoInvoicePayments and reference search", () => {
  it("matches a summary row without invoices through the full payment read", async () => {
    const match = {
      payment_id: "pay-match",
      customer_id: "customer-1",
      reference_number: "CRM-DW-2026-0025-BAL-1",
      invoices: [{ invoice_id: "invoice-1", amount_applied: 1250 }],
    };
    const otherInvoice = {
      payment_id: "pay-other-invoice",
      customer_id: "customer-1",
      reference_number: "CRM-DW-2026-0025-BAL-1",
      invoices: [{ invoice_id: "invoice-2", amount_applied: 1250 }],
    };
    const wrongReference = {
      payment_id: "pay-wrong-reference",
      customer_id: "customer-1",
      reference_number: "CRM-DW-2026-0025-BAL-2",
      invoices: [{ invoice_id: "invoice-1", amount_applied: 1250 }],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        customerpayments: [
          { payment_id: "pay-match", reference_number: "CRM-DW-2026-0025-BAL-1" },
          { payment_id: "pay-other-invoice", reference_number: "CRM-DW-2026-0025-BAL-1" },
          { payment_id: "pay-wrong-reference", reference_number: "CRM-DW-2026-0025-BAL-2" },
        ],
        page_context: { has_more_page: false },
      }))
      .mockResolvedValueOnce(envelope({ code: 0, payment: match }))
      .mockResolvedValueOnce(envelope({ code: 0, payment: otherInvoice }))
      .mockResolvedValueOnce(envelope({ code: 0, payment: wrongReference }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoPaymentsByReference } = await import("./books");

    await expect(findZohoPaymentsByReference("customer-1", "invoice-1", "CRM-DW-2026-0025-BAL-1")).resolves.toEqual([match]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("customer_id=customer-1");
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("reference_number=");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/customerpayments/pay-match");
  });

  it.each([
    ["the full read lacks invoices", { payment_id: "pay-1", customer_id: "customer-1" }],
    ["the full read has another id", { payment_id: "pay-other", customer_id: "customer-1", invoices: [] }],
    ["the full read has another customer", { payment_id: "pay-1", customer_id: "customer-2", invoices: [] }],
  ])("fails closed when %s", async (_label, fullPayment) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        customerpayments: [{ payment_id: "pay-1" }],
        page_context: { has_more_page: false },
      }))
      .mockResolvedValueOnce(envelope({ code: 0, payment: fullPayment }));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoInvoicePayments } = await import("./books");

    await expect(listZohoInvoicePayments("customer-1", "invoice-1")).rejects.toThrow("A Zoho payment could not be verified. Reconcile existing payments before continuing.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("createZohoContact", () => {
  it("creates an individual customer with a primary contact person carrying the CRM details", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await expect(createZohoContact({ name: "Jia Jun", email: "jia@example.com", mobile: "91234567", address: null })).resolves.toMatchObject({ contact_id: "c-1" });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ contact_name: "Jia Jun", contact_type: "customer", customer_sub_type: "individual" });
    expect(body.contact_persons).toEqual([{ first_name: "Jia Jun", email: "jia@example.com", mobile: "91234567", is_primary_contact: true }]);
    expect(body).not.toHaveProperty("email");
    expect(body).not.toHaveProperty("mobile");
  });

  it("omits the email key when the CRM has none", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Jia Jun", email: null, mobile: "91234567", address: null });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.contact_persons).toEqual([{ first_name: "Jia Jun", mobile: "91234567", is_primary_contact: true }]);
  });

  it("creates a primary person with only the name when no details exist", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Jia Jun", email: "", mobile: null, address: null });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.contact_persons).toEqual([{ first_name: "Jia Jun", is_primary_contact: true }]);
  });

  it("sends the site address as both billing and shipping address", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    const address = "Blk 123 Tampines St 11 #05-67 Singapore 521123";
    await createZohoContact({ name: "Jia Jun", email: null, mobile: null, address });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.billing_address).toEqual({ address });
    expect(body.shipping_address).toEqual({ address });
  });

  it("trims the address but preserves inner newlines", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Jia Jun", email: null, mobile: null, address: "  Blk 123 Tampines St 11\n#05-67 Singapore 521123  " });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.billing_address).toEqual({ address: "Blk 123 Tampines St 11\n#05-67 Singapore 521123" });
    expect(body.shipping_address).toEqual({ address: "Blk 123 Tampines St 11\n#05-67 Singapore 521123" });
  });

  it("omits the address keys when the order has no usable address", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-2", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Jia Jun", email: null, mobile: null, address: null });
    await createZohoContact({ name: "Jia Jun", email: null, mobile: null, address: "   " });

    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse(String(call[1]?.body));
      expect(body).not.toHaveProperty("billing_address");
      expect(body).not.toHaveProperty("shipping_address");
    }
  });

  it("carries the customer's canonical title onto the primary person and the display name", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Mrs. Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Jia Jun", salutation: "Mrs", email: null, mobile: "91234567", address: null });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.contact_persons).toEqual([{ first_name: "Jia Jun", salutation: "Mrs.", mobile: "91234567", is_primary_contact: true }]);
    expect(body.contact_name).toBe("Mrs. Jia Jun");
  });

  it("sends a custom title verbatim and keeps the base name free of a doubled prefix", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Mdm Siti" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-2", contact_name: "Mr. Mr Tan" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Siti", salutation: "Mdm", email: null, mobile: null, address: null });
    // A CRM name that already carries an equivalent title is canonicalized,
    // not double-prefixed.
    await createZohoContact({ name: "Mr Tan", salutation: "Mr", email: null, mobile: null, address: null });

    const first = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(first.contact_name).toBe("Mdm Siti");
    expect(first.contact_persons[0]).toMatchObject({ first_name: "Siti", salutation: "Mdm" });
    const second = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(second.contact_name).toBe("Mr. Tan");
    expect(second.contact_persons[0]).toMatchObject({ first_name: "Mr Tan", salutation: "Mr." });
  });

  it("rejects an over-long title before any network call — not behind the uncertain-create wrapper", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await expect(createZohoContact({ name: "Jia Jun", salutation: "x".repeat(26), email: null, mobile: null, address: null }))
      .rejects.toThrow("Zoho allows 25");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a 25-character custom title verbatim — the cap is not a shave", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Ahmad", salutation: "Y".repeat(25), email: null, mobile: null, address: null });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.contact_persons[0].salutation).toBe("Y".repeat(25));
  });

  it("omits the salutation key when no title was chosen", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact: { contact_id: "c-1", contact_name: "Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await createZohoContact({ name: "Jia Jun", salutation: null, email: null, mobile: null, address: null });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.contact_persons[0]).not.toHaveProperty("salutation");
  });

  it("never retries a non-idempotent contact POST", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 1, message: "uncertain" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoContact } = await import("./books");

    await expect(createZohoContact({ name: "Jia Jun", email: null, mobile: null, address: null })).rejects.toThrow("uncertain");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("updateZohoPrimaryContactSalutation", () => {
  const CONTACT = {
    contact_id: "c-1",
    contact_name: "Jia Jun",
    contact_persons: [
      {
        contact_person_id: "p-1",
        first_name: "Jia Jun",
        last_name: "Tan",
        email: "jia@example.com",
        mobile: "91234567",
        is_primary_contact: true,
      },
      { contact_person_id: "p-2", first_name: "Alt", is_primary_contact: false },
    ],
  };

  const withContactsScope = async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockResolvedValueOnce({
      accessToken: "token",
      organizationId: "org",
      apiBaseUrl: "https://www.zohoapis.com/books/v3",
      crmKeyApiName: "cf_crm_quote_key",
      crmKeyFieldId: "field",
      estimateTemplateId: "template",
      connectionId: "connection",
      tokenVersion: 1,
      requestedScopes: ["ZohoBooks.contacts.UPDATE"],
    } as unknown as Awaited<ReturnType<typeof connection.getZohoAccessContext>>);
  };

  it("re-reads the contact, merges the stored primary person into the PUT, then titles the display name", async () => {
    await withContactsScope();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact: CONTACT }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { ...CONTACT, contact_name: "Dr. Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockClear();

    await updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Dr", name: "Jia Jun" });

    expect(connection.getZohoAccessContext).toHaveBeenNthCalledWith(1, false, true);
    expect(vi.mocked(connection.getZohoAccessContext).mock.calls.every(([forceRefresh]) => forceRefresh === false)).toBe(true);
    // Documented endpoint: PUT /contacts/contactpersons/{contact_person_id},
    // with contact_id + first_name required and every WRITABLE stored field
    // preserved. Read-only fields must not go out — Zoho rejects them with
    // "Invalid Element" (seen in production on is_primary_contact).
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/contacts/c-1");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/contacts/contactpersons/p-1");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "PUT" });
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(body).toMatchObject({
      contact_id: "c-1",
      first_name: "Jia Jun",
      last_name: "Tan",
      email: "jia@example.com",
      mobile: "91234567",
      salutation: "Dr.",
    });
    expect(body).not.toHaveProperty("contact_person_id");
    expect(body).not.toHaveProperty("is_primary_contact");
    // Second write: the contact-level display name carries the title once.
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain("/contacts/c-1");
    expect(String(fetchMock.mock.calls[2]?.[0])).not.toContain("contactpersons");
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ contact_name: "Dr. Jia Jun" });
  });

  it("derives the display name from the CRM base name — never accumulating Zoho's old prefix", async () => {
    await withContactsScope();
    // Zoho currently holds a doubled prefix from an earlier partial sync.
    const contact = { ...CONTACT, contact_name: "Mrs. Mrs. Jia Jun" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { ...CONTACT, contact_name: "Mr. Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Mr", name: "Jia Jun" });

    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ contact_name: "Mr. Jia Jun" });
  });

  it("does not damage a real name that merely starts with the title's letters", async () => {
    await withContactsScope();
    const contact = {
      ...CONTACT,
      contact_name: "Mrinal Sharma",
      contact_persons: [{ contact_person_id: "p-1", first_name: "Mrinal", last_name: "Sharma", is_primary_contact: true }],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { ...contact, contact_name: "Mr. Mrinal Sharma" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Mr", name: "Mrinal Sharma" });

    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).first_name).toBe("Mrinal");
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ contact_name: "Mr. Mrinal Sharma" });
  });

  it("skips the display-name write when Zoho already shows the target", async () => {
    await withContactsScope();
    const contact = { ...CONTACT, contact_name: "Dr. Jia Jun" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Dr", name: "Jia Jun" });

    // The person PUT still runs — the display name alone is skipped.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/contacts/contactpersons/p-1");
  });

  it("stays failed after the person write when that write fails — the retry converges later", async () => {
    await withContactsScope();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact: CONTACT }))
      .mockResolvedValueOnce(envelope({ code: 4, message: "person update failed" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Dr", name: "Jia Jun" }))
      .rejects.toThrow("person update failed");
    // No display-name PUT was attempted on top of the failed person write.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("clears the title with an empty string and restores the bare display name", async () => {
    await withContactsScope();
    const contact = { ...CONTACT, contact_name: "Dr. Jia Jun" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: CONTACT }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: null, name: "Jia Jun" });

    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(body.salutation).toBe("");
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ contact_name: "Jia Jun" });
  });

  it("falls back to primary_contact_id when no person is flagged", async () => {
    await withContactsScope();
    const contact = {
      ...CONTACT,
      primary_contact_id: "p-2",
      contact_persons: CONTACT.contact_persons.map((person) => ({ ...person, is_primary_contact: false })),
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-2" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { ...contact, contact_name: "Mr. Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Mr", name: "Jia Jun" });

    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/contacts/contactpersons/p-2");
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ contact_name: "Mr. Jia Jun" });
  });

  it("refuses to guess when no primary can be identified — a retryable failure, not an arbitrary edit", async () => {
    await withContactsScope();
    const contact = {
      ...CONTACT,
      contact_persons: CONTACT.contact_persons.map((person) => ({ ...person, is_primary_contact: false })),
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Mr", name: "Jia Jun" }))
      .rejects.toThrow("no identifiable primary contact person");
    // The fetch happened once (the read); no PUT was issued.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses when more than one person claims to be primary", async () => {
    await withContactsScope();
    const contact = {
      ...CONTACT,
      contact_persons: CONTACT.contact_persons.map((person) => ({ ...person, is_primary_contact: true })),
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, contact }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Mr", name: "Jia Jun" }))
      .rejects.toThrow("more than one primary contact person");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an over-long title before the token context AND before any fetch", async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockClear();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "x".repeat(26), name: "Jia Jun" }))
      .rejects.toThrow("Zoho allows 25");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(connection.getZohoAccessContext).not.toHaveBeenCalled();
  });

  it("blocks the write before any Zoho call when contact-update consent is missing", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Mr", name: "Jia Jun" }))
      .rejects.toThrow("Zoho Books needs permission to update customers");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends only writable contact-person fields — a faithful validator rejects is_primary_contact and read-only fields", async () => {
    await withContactsScope();
    const contact = {
      ...CONTACT,
      contact_persons: [{
        contact_person_id: "p-1",
        first_name: "Jia Jun",
        last_name: "Tan",
        email: "jia@example.com",
        mobile: "91234567",
        phone: "67891234",
        is_primary_contact: true,
        photo: "https://zoho.test/p-1.png",
        created_time: "2026-01-01T00:00:00+08:00",
        last_modified_time: "2026-01-02T00:00:00+08:00",
      }],
    };
    // A faithful Zoho-side validator: the request body may only contain the
    // endpoint's writable fields.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact }))
      .mockImplementationOnce(async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        for (const key of ["is_primary_contact", "contact_person_id", "photo", "created_time", "last_modified_time", "contact_name"]) {
          if (key in body) return envelope({ code: 4, message: `Invalid Element ${key}` }, 400);
        }
        return envelope({ code: 0, contact_person: { contact_person_id: "p-1", ...body } });
      })
      .mockResolvedValueOnce(envelope({ code: 0, contact: { ...contact, contact_name: "Dr. Jia Jun" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Dr", name: "Jia Jun" })).resolves.toBeUndefined();
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["contact_id", "email", "first_name", "last_name", "mobile", "phone", "salutation"]);
    expect(body).toMatchObject({ first_name: "Jia Jun", last_name: "Tan", email: "jia@example.com", mobile: "91234567", phone: "67891234", salutation: "Dr." });
  });

  it("a partial salutation failure stays retryable and a later retry pushes the latest value", async () => {
    await withContactsScope();
    const firstAttempt = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact: CONTACT }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }))
      .mockResolvedValueOnce(envelope({ code: 4, message: "display name write failed" }, 400));
    vi.stubGlobal("fetch", firstAttempt);
    const { updateZohoPrimaryContactSalutation } = await import("./books");

    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Dr", name: "Jia Jun" })).rejects.toThrow("display name write failed");

    await withContactsScope();
    const retry = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, contact: CONTACT }))
      .mockResolvedValueOnce(envelope({ code: 0, contact_person: { contact_person_id: "p-1" } }))
      .mockResolvedValueOnce(envelope({ code: 0, contact: { ...CONTACT, contact_name: "Ms. Jia Jun" } }));
    vi.stubGlobal("fetch", retry);
    await expect(updateZohoPrimaryContactSalutation({ contactId: "c-1", salutation: "Ms", name: "Jia Jun" })).resolves.toBeUndefined();

    const personBody = JSON.parse(String(retry.mock.calls[1]?.[1]?.body));
    expect(personBody.salutation).toBe("Ms.");
    expect(JSON.parse(String(retry.mock.calls[2]?.[1]?.body))).toEqual({ contact_name: "Ms. Jia Jun" });
  });
});

describe("financial write outcome classification", () => {
  const paymentInput = {
    customerId: "customer-1", invoiceId: "invoice-1", amountCents: 75000,
    date: "2026-09-07", referenceNumber: "CRM-DW-2026-0025-DEPOSIT",
    accountId: "8639631000000122011", paymentMode: "PayNow",
  };

  it("a parsed 4xx refusal proves the invoice POST was never sent", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 1002, message: "Invalid customer" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoOrderInvoice, ZohoRequestRejectedError, ZohoRequestUncertainError } = await import("./books");
    const error = await createZohoOrderInvoice({ customerId: "customer-1", orderId: "order-1", lines: [], date: "2026-09-07" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZohoRequestRejectedError);
    expect(error).not.toBeInstanceOf(ZohoRequestUncertainError);
    expect((error as Error).message).toContain("Invalid customer");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a parsed 401/403 refusal proves the payment POST was never sent", async () => {
    for (const status of [401, 403]) {
      const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 57, message: "Not authorized" }, status));
      vi.stubGlobal("fetch", fetchMock);
      const { createZohoCustomerPayment, ZohoRequestRejectedError } = await import("./books");
      await expect(createZohoCustomerPayment(paymentInput)).rejects.toBeInstanceOf(ZohoRequestRejectedError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("a parsed 5xx stays unknown — the payment may already exist", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 20, message: "internal error" }, 500));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoCustomerPayment, ZohoRequestRejectedError, ZohoRequestUncertainError } = await import("./books");
    const error = await createZohoCustomerPayment(paymentInput).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZohoRequestUncertainError);
    expect(error).not.toBeInstanceOf(ZohoRequestRejectedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an unparsed error body stays unknown — it cannot prove a clean refusal", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoCustomerPayment, ZohoRequestUncertainError } = await import("./books");
    await expect(createZohoCustomerPayment(paymentInput)).rejects.toBeInstanceOf(ZohoRequestUncertainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a dropped connection after dispatch is unknown — the write may have arrived", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("socket hang up"));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoOrderInvoice, ZohoRequestUncertainError } = await import("./books");
    await expect(createZohoOrderInvoice({ customerId: "customer-1", orderId: "order-1", lines: [], date: "2026-09-07" }))
      .rejects.toBeInstanceOf(ZohoRequestUncertainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a successful acknowledgement missing the new id stays unknown", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 0, message: "The invoice has been created." }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoOrderInvoice, ZohoRequestUncertainError } = await import("./books");
    await expect(createZohoOrderInvoice({ customerId: "customer-1", orderId: "order-1", lines: [], date: "2026-09-07" }))
      .rejects.toBeInstanceOf(ZohoRequestUncertainError);
  });

  it("a missing create scope rejects before dispatch — no fetch at all", async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockResolvedValueOnce({
      accessToken: "token", organizationId: "org", apiBaseUrl: "https://www.zohoapis.com/books/v3",
      crmKeyApiName: "cf_crm_quote_key", crmKeyFieldId: "field", estimateTemplateId: "template",
      connectionId: "connection", tokenVersion: 1, requestedScopes: ["ZohoBooks.invoices.READ"],
    });
    vi.stubGlobal("fetch", vi.fn());
    const { createZohoOrderInvoice, ZohoRequestRejectedError } = await import("./books");
    await expect(createZohoOrderInvoice({ customerId: "customer-1", orderId: "order-1", lines: [], date: "2026-09-07" }))
      .rejects.toBeInstanceOf(ZohoRequestRejectedError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a refused commercial invoice PUT is not resent and releases its caller", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 1002, message: "Invoice cannot be edited" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoInvoiceCommercial, ZohoRequestRejectedError } = await import("./books");
    await expect(updateZohoInvoiceCommercial("inv-1", [], "customer-1")).rejects.toBeInstanceOf(ZohoRequestRejectedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a lost commercial invoice PUT stays unknown and is never retried", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({ code: 20, message: "internal error" }, 503));
    vi.stubGlobal("fetch", fetchMock);
    const { updateZohoInvoiceCommercial, ZohoRequestUncertainError } = await import("./books");
    await expect(updateZohoInvoiceCommercial("inv-1", [], "customer-1")).rejects.toBeInstanceOf(ZohoRequestUncertainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("safe read retry", () => {
  it("retries a GET whose error body is not JSON (HTML 502) before succeeding", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(envelope({ code: 0, items: [{ item_id: "i-1", name: "Item", rate: 1 }] }));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoItems } = await import("./books");
    await expect(listZohoItems()).resolves.toEqual([{ item_id: "i-1", name: "Item", rate: 1 }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a GET on a non-JSON 429 honoring Retry-After, then succeeds", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(envelope({ code: 0, items: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoItems } = await import("./books");
    await expect(listZohoItems()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces a clear error after GET retry exhaustion on persistent HTML 503s", async () => {
    const page = () => new Response("<html>unavailable</html>", { status: 503, headers: { "content-type": "text/html" } });
    const fetchMock = vi.fn().mockImplementation(async () => page());
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoItems } = await import("./books");
    await expect(listZohoItems()).rejects.toThrow("Zoho Books request failed (503)");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("retries a dropped GET connection without misclassifying it", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(envelope({ code: 0, items: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { listZohoItems } = await import("./books");
    await expect(listZohoItems()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("estimate CRM Quote Key scan", () => {
  it("uses the summary's configured api_name and skips full reads for non-matches", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(envelope({
      code: 0,
      estimates: [
        { estimate_id: "a", estimate_number: "QT-1", cf_crm_quote_key: "other-key", cf_crm_quote_key_formatted: "other-key" },
        { estimate_id: "b", estimate_number: "QT-2", cf_crm_quote_key: "wanted" },
      ],
      page_context: { has_more_page: false },
    })).mockResolvedValueOnce(envelope({
      code: 0,
      estimate: { estimate_id: "b", estimate_number: "QT-2", status: "draft", total: 100, custom_fields: [{ api_name: "cf_crm_quote_key", value: "wanted" }] },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("wanted")).resolves.toEqual([expect.objectContaining({ estimate_id: "b" })]);
    // Only one full GET — for the matching candidate, not the negative.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("proves absence without a full read when summaries lack the api_name key", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        estimates: [
          { estimate_id: "a", estimate_number: "QT-1" },
          { estimate_id: "b", estimate_number: "QT-2" },
        ],
        page_context: { has_more_page: false },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("wanted")).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips 84 keyless summaries and full-reads only the matching candidate", async () => {
    const keylessSummaries = Array.from({ length: 84 }, (_, index) => ({
      estimate_id: `keyless-${index}`,
      estimate_number: `QT-KEYLESS-${index}`,
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        estimates: [
          ...keylessSummaries,
          { estimate_id: "match", estimate_number: "QT-MATCH", cf_crm_quote_key: "wanted" },
        ],
        page_context: { has_more_page: false },
      }))
      .mockResolvedValueOnce(envelope({
        code: 0,
        estimate: { estimate_id: "match", estimate_number: "QT-MATCH", custom_fields: [{ api_name: "cf_crm_quote_key", value: "wanted" }] },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("wanted")).resolves.toEqual([expect.objectContaining({ estimate_id: "match" })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still full-reads a summary whose api_name value is malformed", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({
        code: 0,
        estimates: [{ estimate_id: "a", estimate_number: "QT-1", cf_crm_quote_key: { unexpected: true } }],
        page_context: { has_more_page: false },
      }))
      .mockResolvedValueOnce(envelope({ code: 0, estimate: { estimate_id: "a", custom_fields: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("wanted")).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/estimates/a");
  });

  it("fails closed when malformed summaries exceed the full-read budget", async () => {
    const malformedSummaries = Array.from({ length: 51 }, (_, index) => ({
      estimate_id: `malformed-${index}`,
      estimate_number: `QT-MALFORMED-${index}`,
      cf_crm_quote_key: { unexpected: true },
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimates: malformedSummaries, page_context: { has_more_page: false } }))
      .mockImplementation(async () => envelope({ code: 0, estimate: { estimate_id: "full", custom_fields: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("wanted")).rejects.toThrow("could not verify 51 estimate summaries (CRM Quote Key unreadable in list data)");
    expect(fetchMock).toHaveBeenCalledTimes(51);
  });

  it("paginates completely and fails closed on a malformed page", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [], page_context: { has_more_page: true } }))
      .mockResolvedValueOnce(envelope({ code: 0, estimates: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { findZohoEstimatesByCrmQuoteKey } = await import("./books");
    await expect(findZohoEstimatesByCrmQuoteKey("wanted")).rejects.toThrow("incomplete page");
  });
});


describe("financial authentication recovery", () => {
  it("refreshes credentials after a parsed 401 but does not automatically resend the invoice POST", async () => {
    const connection = await import("./connection");
    vi.mocked(connection.getZohoAccessContext).mockClear();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(envelope({ code: 57, message: "Invalid OAuth token" }, 401))
      .mockResolvedValueOnce(envelope({ code: 0, invoice: { invoice_id: "invoice-after-explicit-retry" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { createZohoOrderInvoice, ZohoRequestRejectedError } = await import("./books");
    const input = { customerId: "customer", orderId: "order", date: "2026-12-04", lines: [{ name: "Curtain", description: "", quantity: 1, rate: 10, discount: "0%" }] };
    await expect(createZohoOrderInvoice(input)).rejects.toBeInstanceOf(ZohoRequestRejectedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(connection.getZohoAccessContext).toHaveBeenCalledWith({ staleTokenVersion: 1 }, true);
    await expect(createZohoOrderInvoice(input)).resolves.toMatchObject({ invoice_id: "invoice-after-explicit-retry" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


describe("numbered invoices and payment PDFs", () => {
  it.each(["INV-000123", undefined])("creates once with the requested numbering mode %s", async invoiceNumber => {
    const fetchMock=vi.fn().mockResolvedValue(envelope({code:0,invoice:{invoice_id:"new",invoice_number:invoiceNumber??"INV-900"}}));
    vi.stubGlobal("fetch",fetchMock);
    const {createZohoOrderInvoice}=await import("./books");
    await createZohoOrderInvoice({customerId:"c",orderId:"o",lines:[],date:"2026-12-05",invoiceNumber});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url,options]=fetchMock.mock.calls[0];
    expect(new URL(String(url)).searchParams.get("ignore_auto_number_generation")).toBe(invoiceNumber?"true":null);
    expect(JSON.parse(options.body).invoice_number).toBe(invoiceNumber);
  });
  it("does not retry a duplicate number with automatic numbering",async()=>{
    const fetchMock=vi.fn().mockResolvedValue(envelope({code:1001,message:"Invoice number already exists"},400));vi.stubGlobal("fetch",fetchMock);
    const {createZohoOrderInvoice}=await import("./books");
    await expect(createZohoOrderInvoice({customerId:"c",orderId:"o",lines:[],date:"2026-12-05",invoiceNumber:"INV-000123"})).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("downloads the official payment PDF using the read endpoint",async()=>{
    const pdf=`%PDF-${"x".repeat(120)}`;const fetchMock=vi.fn().mockResolvedValue(new Response(pdf,{headers:{"content-type":"application/pdf"}}));vi.stubGlobal("fetch",fetchMock);
    const {getZohoCustomerPaymentPdf}=await import("./books");
    expect(await getZohoCustomerPaymentPdf("pay/1")).toEqual(new TextEncoder().encode(pdf));
    expect(String(fetchMock.mock.calls[0][0])).toContain("/customerpayments/pay%2F1?");
    expect(String(fetchMock.mock.calls[0][0])).toContain("accept=pdf");
    expect(fetchMock.mock.calls[0][1].method).toBeUndefined();
  });
  it.each([new Response("<html>login</html>",{headers:{"content-type":"application/pdf"}}),new Response("%PDF-short",{headers:{"content-type":"application/pdf"}}),new Response("unavailable",{status:503})])("fails closed on invalid/unavailable payment PDF %#",async response=>{
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(response));const {getZohoCustomerPaymentPdf}=await import("./books");
    await expect(getZohoCustomerPaymentPdf("pay-1")).rejects.toThrow();
  });
});
