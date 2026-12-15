import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { EARLIER_SCHEDULED_BOOKING_REFUSAL } from "@/lib/leads/booking";

vi.mock("@/components/leads/book-appointment-dialog", () => ({
  BookAppointmentDialog: () => <button type="button">Book appointment</button>,
}));

import { AppointmentBookingControl } from "./appointment-booking-control";

const dialogProps = {
  leadId: "00000000-0000-4000-8000-000000000001",
  leadName: "Bren",
  leadMobile: null,
  development: null,
  consultants: [],
};

describe("AppointmentBookingControl", () => {
  it("replaces the booking control with earlier-enquiry resolution guidance", () => {
    const html = renderToStaticMarkup(
      <AppointmentBookingControl {...dialogProps} blockedReason={null} hasEarlierScheduledAppointment={true} />,
    );

    expect(html).toContain(EARLIER_SCHEDULED_BOOKING_REFUSAL);
    expect(html).not.toContain("Book appointment");
  });

  it("keeps the earlier-enquiry guidance ahead of other booking refusals", () => {
    const html = renderToStaticMarkup(
      <AppointmentBookingControl {...dialogProps} blockedReason="This lead is closed." hasEarlierScheduledAppointment={true} />,
    );

    expect(html).toContain(EARLIER_SCHEDULED_BOOKING_REFUSAL);
    expect(html).not.toContain("This lead is closed.");
  });

  it("shows the ordinary refusal when no earlier visit is scheduled", () => {
    const html = renderToStaticMarkup(
      <AppointmentBookingControl {...dialogProps} blockedReason="This lead is closed." hasEarlierScheduledAppointment={false} />,
    );

    expect(html).toContain("This lead is closed.");
    expect(html).not.toContain("Book appointment");
  });

  it("renders the booking dialog when nothing blocks it", () => {
    const html = renderToStaticMarkup(
      <AppointmentBookingControl {...dialogProps} blockedReason={null} hasEarlierScheduledAppointment={false} />,
    );

    expect(html).toContain("Book appointment");
  });
});
