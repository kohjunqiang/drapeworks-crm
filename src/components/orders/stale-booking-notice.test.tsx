import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StaleBookingNotice } from "./stale-booking-notice";

describe("StaleBookingNotice", () => {
  it("fails visibly and states that no customer was prefilled", () => {
    const html = renderToStaticMarkup(
      <StaleBookingNotice recoveryHref="/leads/lead-1" canOpenLead />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("This booking link is no longer available.");
    expect(html).toContain("No customer was prefilled");
    expect(html).toContain('href="/leads/lead-1"');
    expect(html).toContain("Open the lead to start again");
  });

  it("returns to the queue when the stale link did not carry a usable lead", () => {
    const html = renderToStaticMarkup(
      <StaleBookingNotice recoveryHref="/leads?view=work" canOpenLead={false} />,
    );
    expect(html).toContain("Back to Active Queue");
  });
});
