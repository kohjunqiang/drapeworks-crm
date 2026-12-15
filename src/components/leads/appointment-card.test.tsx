import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { AppointmentStatus } from "@/lib/db/schema";
import { formatSGD } from "@/lib/money";

const mocks = vi.hoisted(() => ({
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  usePathname: () => "/leads",
  useSearchParams: () => new URLSearchParams(),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));
vi.mock("@/lib/actions/appointments", () => ({
  retryAppointmentSync: vi.fn(),
  setAppointmentStatus: vi.fn(),
  rescheduleAppointment: vi.fn(),
}));

import { AppointmentCard, type AppointmentSummary } from "./appointment-card";

const APPOINTMENT = "00000000-0000-4000-8000-000000000004";

function appointment(status: AppointmentStatus = "scheduled"): AppointmentSummary {
  return {
    id: APPOINTMENT,
    scheduled_at: "2026-12-12T06:00:00.000Z",
    duration_mins: 90,
    development: "Seaside Residences",
    address: null,
    notes: null,
    status,
    google_event_id: "event",
    google_sync_state: "synced",
    google_sync_error: null,
    draft_order_id: null,
  };
}

const estimate = {
  finalPriceCents: 220000,
  updatedAt: new Date("2026-12-10T16:30:00Z"),
  updatedByName: "Alicia",
};
const clean = (html: string) => html.replace(/<!-- -->/g, "");

describe("AppointmentCard estimate line", () => {
  it.each(["scheduled", "completed", "cancelled", "no_show"] as const)("renders the estimate link for a %s appointment without cost or margin", (status) => {
    const html = clean(renderToStaticMarkup(
      <AppointmentCard appointment={appointment(status)} estimate={estimate} calendarConfigured={false} />,
    ));

    expect(html).toContain(`Estimate ${formatSGD(220000)}`);
    expect(html).toContain("11 Dec 2026");
    expect(html).toContain("by Alicia");
    expect(html).toContain("Open in calculator");
    expect(html).toContain(`href="/pricing-calculator?estimate=${APPOINTMENT}"`);
    expect(html).not.toMatch(/cost|margin/i);
  });

  it("omits the estimate line when no active estimate is supplied", () => {
    const html = clean(renderToStaticMarkup(
      <AppointmentCard appointment={appointment()} estimate={null} calendarConfigured={false} />,
    ));

    expect(html).not.toContain("Open in calculator");
    expect(html).not.toContain(`Estimate ${formatSGD(220000)}`);
  });
});

describe("AppointmentCard consultation entry", () => {
  it("offers Start consultation for a current-cycle scheduled visit", () => {
    const html = clean(renderToStaticMarkup(
      <AppointmentCard appointment={appointment()} calendarConfigured={false} />,
    ));

    expect(html).toContain("Start consultation");
    expect(html).toContain(`href="/orders/new?appointmentId=${APPOINTMENT}"`);
  });

  it("hides Start consultation on an earlier-enquiry visit while keeping it resolvable", () => {
    const html = clean(renderToStaticMarkup(
      <AppointmentCard appointment={appointment()} calendarConfigured={false} allowStartConsultation={false} />,
    ));

    expect(html).not.toContain("Start consultation");
    expect(html).not.toContain(`href="/orders/new?appointmentId=${APPOINTMENT}"`);
    expect(html).toContain("Reschedule");
    expect(html).toContain("No-show");
  });

  it("keeps Continue consultation available for an earlier visit's existing draft", () => {
    const html = clean(renderToStaticMarkup(
      <AppointmentCard appointment={{ ...appointment(), draft_order_id: "order-1" }} calendarConfigured={false} allowStartConsultation={false} />,
    ));

    expect(html).not.toContain("Start consultation");
    expect(html).toContain("Continue consultation");
    expect(html).toContain('href="/orders/order-1/edit"');
  });
});
