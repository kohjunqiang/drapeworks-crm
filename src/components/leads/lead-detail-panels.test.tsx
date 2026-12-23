import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/leads/book-appointment-dialog", () => ({
  BookAppointmentDialog: () => <button type="button">Book appointment</button>,
}));
vi.mock("@/components/leads/phase16-forms", () => ({ LogUpdateForm: () => <form aria-label="Log update form"/> }));
vi.mock("@/components/leads/reopen-dialog", () => ({ ReopenDialog: () => null }));
vi.mock("@/components/leads/this-enquiry", () => ({ ThisEnquiry: () => <section>This enquiry</section> }));

import { LeadDetailPanels } from "./lead-detail-panels";

const lead = {
  id: "00000000-0000-4000-8000-000000000001", name: "Bren", mobile: null, development: null,
  funnel_stage: "Qualify Lead" as const, is_archived: false, updated_at: "2026-12-01T00:00:00.000Z",
  interaction_summary: null, action_detail: null,
};

describe("LeadDetailPanels", () => {
  it("puts the linkable Appointment section and its booking button ahead of Log update", () => {
    const markup = renderToStaticMarkup(
      <LeadDetailPanels lead={lead} consultants={[]} appointmentCard={null} hasScheduledAppointment={false} hasEarlierScheduledAppointment={false}/>,
    );
    const order = ["This enquiry", 'id="appointment"', "Book appointment", "Log update"].map(text => markup.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("keeps showing the scheduled visit instead of a second booking button", () => {
    const markup = renderToStaticMarkup(
      <LeadDetailPanels lead={lead} consultants={[]} appointmentCard={<p>Visit on 5 Dec</p>} hasScheduledAppointment={true} hasEarlierScheduledAppointment={false}/>,
    );
    expect(markup).toContain("Visit on 5 Dec");
    expect(markup).not.toContain("Book appointment");
  });
});
