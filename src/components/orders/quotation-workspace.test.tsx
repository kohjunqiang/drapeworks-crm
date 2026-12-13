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

import { QuotationWorkspace } from "./quotation-workspace";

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
