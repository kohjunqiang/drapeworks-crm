import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("@/lib/actions/quotations", () => ({
  adoptZohoQuotationUi: vi.fn(),
  confirmQuotationSentUi: vi.fn(),
  confirmZohoCustomerUi: vi.fn(),
  createAndConfirmZohoCustomerUi: vi.fn(),
  getQuotationPdfUrlUi: vi.fn(),
  getZohoQuotationOptionsUi: vi.fn(),
  importExistingZohoQuotation: vi.fn(),
  overwriteZohoWithCrmQuotationUi: vi.fn(),
  previewQuotationZohoDiffUi: vi.fn(),
  recoverStaleQuotationClaimUi: vi.fn(),
  reconcileUncertainQuotationUi: vi.fn(),
  retrySalutationSyncUi: vi.fn(),
  saveQuotationUi: vi.fn(),
  searchZohoCustomersUi: vi.fn(),
  syncQuotationUi: vi.fn(),
}));

import { expiryFocusAction, QuotationWorkspace } from "./quotation-workspace";

const GENERATED = [
  "For the following rooms and configurations,",
  "- Living Room - Window 1 (smaller window): Single draw left",
  "- Living Room - Window 2: Double draw, equal halves",
].join("\n");

type Props = Parameters<typeof QuotationWorkspace>[0];

function render(over: Partial<Props> = {}): string {
  const props: Props = {
    orderId: "order-1",
    displayId: "DW-2026-0102",
    customerName: "Nicholas",
    productLine: "mesh",
    quotedCents: 120_000,
    depositCents: 0,
    defaultNotes: "",
    quote: null,
    history: [],
    versions: [],
    linkedContactId: "contact-1",
    canManage: true,
    canReviewZoho: false,
    canConfirmDeposit: false,
    canRepairDeposit: false,
    configured: false,
    quotationStageComplete: false,
    currentOrderStatus: "order_recorded",
    ...over,
  };
  return renderToStaticMarkup(<QuotationWorkspace {...props} />);
}

const escaped = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

describe("QuotationWorkspace mesh description", () => {
  it("prefills a new mesh quotation's first line with the generated room summary", () => {
    const html = render({ generatedDescription: GENERATED });
    expect(html).toContain(`>${escaped(GENERATED)}</textarea>`);
    expect(html).toContain("Fill from rooms");
  });

  it("keeps a saved quotation's own description and still offers the fill", () => {
    const html = render({
      generatedDescription: GENERATED,
      quote: {
        id: "q-1",
        revision: 1,
        status: "draft",
        issueDate: "2026-12-13",
        expiryDate: null,
        lines: [
          {
            zohoItemId: null,
            name: "Mesh",
            description: "Hand-written description",
            quantity: 1,
            rateCents: 120_000,
            discountPercent: 0,
          },
        ],
        totalCents: 120_000,
        customerMessage: "",
        notes: "",
        terms: "",
        estimateNumber: null,
        invoiceNumber: null,
        updatedAt: "2026-12-13T00:00:00.000Z",
        syncError: null,
        invoiceSyncState: "none",
        invoiceSyncError: null,
        paymentNumber: null,
        paymentSyncState: "none",
        paymentSyncError: null,
        hasZohoEstimate: false,
        hasZohoInvoice: false,
        hasPdf: false,
        sentAt: null,
      },
    });
    expect(html).toContain(">Hand-written description</textarea>");
    expect(html).not.toContain(escaped(GENERATED));
    expect(html).toContain("Fill from rooms");
  });

  it("leaves curtain orders untouched: empty description and no fill button", () => {
    const html = render({ productLine: "curtain", generatedDescription: GENERATED });
    expect(html).not.toContain(escaped(GENERATED));
    expect(html).not.toContain("Fill from rooms");
  });

  it("offers no fill button for a mesh order with nothing to generate", () => {
    const html = render({ generatedDescription: "" });
    expect(html).not.toContain("Fill from rooms");
  });
});

// X1: the Extend deep link renders the quotation workspace on a SENT quote
// (invoice stage) with the details open and an editable Valid until.
describe("QuotationWorkspace Extend deep link", () => {
  const sentQuote: NonNullable<Props["quote"]> = {
    id: "q-sent",
    revision: 1,
    status: "sent",
    issueDate: "2026-12-01",
    expiryDate: "2026-12-08",
    lines: [{ zohoItemId: null, name: "Curtains", description: "Synthetic", quantity: 1, rateCents: 240_000, discountPercent: 0 }],
    totalCents: 240_000,
    customerMessage: "",
    notes: "",
    terms: "",
    estimateNumber: "EST-0001",
    invoiceNumber: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    syncError: null,
    invoiceSyncState: "none",
    invoiceSyncError: null,
    paymentNumber: null,
    paymentSyncState: "none",
    paymentSyncError: null,
    hasZohoEstimate: true,
    hasZohoInvoice: false,
    hasPdf: true,
    sentAt: "2026-12-01T02:00:00.000Z",
  };

  it("opens the details with an editable Valid until for a sent quote the user manages", () => {
    const html = render({
      productLine: "curtain",
      currentOrderStatus: "quotation_sent",
      focusExpiry: true,
      quote: { ...sentQuote },
    });
    expect(html).toMatch(/Valid until<input[^>]*type="date"[^>]*value="2026-12-08"/);
  });

  it("shows Valid until read-only to someone who cannot manage the quote", () => {
    const html = render({
      productLine: "curtain",
      currentOrderStatus: "quotation_sent",
      focusExpiry: true,
      canManage: false,
      quote: { ...sentQuote },
    });
    expect(html).not.toMatch(/Valid until<input/);
    expect(html).toContain("2026-12-08");
  });
});

describe("expiryFocusAction (X1 ?focus=expiry)", () => {
  const base = { focusExpiry: true, done: false, inputEnabled: true, activeIsInput: false, activeIsNeutral: true };

  it("focuses Valid until once it is enabled, whatever held it disabled", () => {
    expect(expiryFocusAction({ ...base, inputEnabled: false })).toBe("wait");
    expect(expiryFocusAction(base)).toBe("focus");
  });

  it("re-focuses after the options load disabled the fieldset and dropped focus to <body>", () => {
    // focused → fieldset disabled (focus lost) → enabled again, user never left
    expect(expiryFocusAction({ ...base, activeIsInput: true })).toBe("wait");
    expect(expiryFocusAction({ ...base, inputEnabled: false })).toBe("wait");
    expect(expiryFocusAction({ ...base, inputEnabled: true, activeIsNeutral: true })).toBe("focus");
  });

  it("stops once the user has left the input or focused something else", () => {
    expect(expiryFocusAction({ ...base, done: true })).toBe("stop");
    expect(expiryFocusAction({ ...base, activeIsNeutral: false })).toBe("stop");
    expect(expiryFocusAction({ ...base, focusExpiry: false })).toBe("stop");
  });
});
