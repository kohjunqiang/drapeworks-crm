import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CustomerBooking } from "./customer-booking";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/actions/customer-booking", () => ({
  bookCustomer: vi.fn(),
  requestCustomer: vi.fn(),
}));

const work = { minutes: 45, summary: "1 single curtain", route: "crew" } as const;
const view = { reference: "DW-1001", summary: work.summary, pending: [] };
const token = "11111111-1111-4111-8111-111111111111";

describe("customer booking display", () => {
  it("shows the saved time for a manual appointment with no replacement windows", () => {
    const html = renderToStaticMarkup(
      <CustomerBooking
        token={token}
        view={{
          ...view,
          pending: ["preferences"],
          offer: {
            start: "2027-01-13",
            end: "2027-01-20",
            slots: [],
            work,
            locked: false,
            reason: "no_availability",
            booking: { date: "2027-01-25", session: "pm", time: "16:45", version: "saved", durationMinutes: 45, capacityMinutes: 45 },
            minimumDates: 2,
          },
        }}
      />,
    ).replace(/\s+/g, " ");

    expect(html).toContain("Appointment confirmed");
    expect(html).toContain("4:45 pm Singapore time");
    expect(html).toContain("Booked for 45 min");
    expect(html).not.toContain("2–3 pm");
    expect(html).not.toContain("No arrival windows available");
    expect(html).toContain("Our team has your preferences. Your appointment is confirmed.");
    expect(html).not.toContain("Our team will follow up to help arrange your installation.");
  });

  it("ends the last offer group on the configured final date", () => {
    const html = renderToStaticMarkup(
      <CustomerBooking
        token={token}
        view={{
          ...view,
          offer: {
            start: "2027-01-26",
            end: "2027-02-02",
            slots: [{ date: "2027-02-02", session: "am" }],
            work,
            locked: false,
            reason: null,
            booking: null,
            minimumDates: 2,
          },
        }}
      />,
    );

    expect(html).toContain("26 Jan – 1 Feb");
    expect(html).toContain("2 Feb");
    expect(html).not.toContain("8 Feb");
  });
});
