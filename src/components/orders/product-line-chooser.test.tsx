import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ProductLineChooser } from "./product-line-chooser";

const appointmentId = "00000000-0000-4000-8000-000000000010";
const leadId = "00000000-0000-4000-8000-000000000020";

describe("ProductLineChooser appointment carry-through", () => {
  it.each(["curtain", "mesh"] as const)("preserves the booking and lead IDs on the %s path", (product) => {
    const html = renderToStaticMarkup(
      <ProductLineChooser meshEnabled appointmentId={appointmentId} leadId={leadId} />,
    );
    const query = `appointmentId=${appointmentId}&amp;leadId=${leadId}`;
    expect(html).toContain(`/orders/new?product=${product}&amp;${query}`);
  });

  it("does not invent booking parameters for a brand-new consultation", () => {
    const html = renderToStaticMarkup(<ProductLineChooser meshEnabled />);
    expect(html).toContain('/orders/new?product=curtain"');
    expect(html).toContain('/orders/new?product=mesh"');
    expect(html).not.toContain("appointmentId=");
    expect(html).not.toContain("leadId=");
  });
});
