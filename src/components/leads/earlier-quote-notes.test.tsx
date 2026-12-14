import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { formatSGD } from "@/lib/money";
import { EarlierQuoteNotes, type LegacyQuoteNote } from "./earlier-quote-notes";

// PM should-fix 1: the imported quote text stays readable on the lead page.
// Synthetic values only.

const empty: LegacyQuoteNote = {
  leadRef: null, latestQuoteCents: null, quotationSentAt: null, quoteValidDays: null, latestQuoteNote: null, quotationBreakdown: null,
};

describe("EarlierQuoteNotes", () => {
  it("shows the legacy quote, sent date, validity, note and breakdown read-only", () => {
    const html = renderToStaticMarkup(<EarlierQuoteNotes notes={[{
      ...empty,
      latestQuoteCents: 240_000,
      quotationSentAt: "2026-03-01T17:00:00.000Z",
      quoteValidDays: 14,
      latestQuoteNote: "Fixture note: waiting on fabric choice",
      quotationBreakdown: "Living room 2 sets",
    }]} />);
    expect(html).toContain("Earlier quote notes");
    expect(html).toContain(formatSGD(240_000));
    // 17:00 UTC is the next day in Singapore.
    expect(html).toContain("2 Mar 2026");
    expect(html).toContain("14 days");
    expect(html).toContain("Fixture note: waiting on fabric choice");
    expect(html).toContain("Living room 2 sets");
    expect(html).not.toMatch(/<(input|textarea|button)/);
  });

  it("labels a merged lead's notes and renders nothing when every row is empty", () => {
    expect(renderToStaticMarkup(<EarlierQuoteNotes notes={[{ ...empty, leadRef: "WA-0002", latestQuoteNote: "Merged fixture" }]} />))
      .toContain("From merged lead WA-0002");
    expect(renderToStaticMarkup(<EarlierQuoteNotes notes={[empty, { ...empty, latestQuoteNote: "  " }]} />)).toBe("");
  });
});
