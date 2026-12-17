import { ArrowLeft, CalendarDays, ClipboardList, ExternalLink, PackageCheck } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";

import { Badge } from "@/components/ui/badge";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { appointmentClockTime, arrivalWindow } from "@/lib/scheduling/appointment-label";
import { ready } from "@/lib/scheduling/capacity";
import { getDeskOrder } from "@/lib/scheduling/desk";

import { OrderInstallationLinkActions, ResolveTaskButton } from "../installation-actions";
import {
  distinctSlotDates,
  EligibleDates,
  FeatureUnavailable,
  formatSgDate,
  SectionHeader,
  sessionName,
  TaskList,
  WarningCallout,
} from "../shared";

export const dynamic = "force-dynamic";
export const metadata = { title: "Installation scheduling — Drapeworks CRM" };

const orderIdSchema = z.string().uuid();

type Params = { orderId: string };

function routeLabel(route: "crew" | "jason" | "none"): string {
  if (route === "jason") return "Jason · in-house hanging";
  if (route === "none") return "No installation";
  return "Installer crew";
}

const bookingReason: Record<string, string> = {
  order_not_ready: "This order is outside the installation scheduling stage.",
  no_installation_required: "This order has no installation work.",
  jason_required: "Arrange existing-track curtain hanging directly with Jason.",
  work_exceeds_booking_limit: "The work exceeds the online booking duration limit. Arrange it from the order.",
  missing_address: "Add the installation site address on the order before sending an invitation.",
  invalid_mobile: "Add a valid customer mobile number so the customer can unlock their invitation.",
  crew_unavailable: "The installer crew is unavailable. Review crew settings before sending an invitation.",
  shipping_pending: "Record a reliable shipping assignment for the required shipments before sending an invitation.",
  reschedule_locked: "The existing appointment is inside the customer notice window. Staff can still arrange a change from the order.",
};

export default async function InstallationOrderPage({
  params,
}: {
  params: Promise<Params>;
}) {
  await requireRole(["admin", "ops"]);
  const { orderId: rawOrderId } = await params;
  const parsedOrderId = orderIdSchema.safeParse(rawOrderId);
  if (!parsedOrderId.success) notFound();
  const orderId = parsedOrderId.data;

  if (!(await ready(db))) {
    return (
      <main className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
        <FeatureUnavailable />
      </main>
    );
  }

  const detail = await getDeskOrder(orderId);
  const offer = detail.offer;
  const dateCount = distinctSlotDates(offer.slots);
  const minimumDates = offer.minimumDates;
  const hasBooking = Boolean(offer.booking);
  const requirement = hasBooking
    ? "This order already has an appointment."
    : offer.reason && bookingReason[offer.reason]
      ? bookingReason[offer.reason]
      : dateCount < minimumDates
        ? `At least ${minimumDates} distinct dates must be open. ${dateCount} currently available.`
        : null;
  const canIssue = requirement === null && offer.work.route === "crew";
  const shortage = !hasBooking && offer.work.route === "crew" && dateCount < minimumDates;
  const hasShortageTask = detail.tasks.some((task) => task.kind === "shortage");
  const reschedulePending = detail.tasks.some((task) => task.kind === "reschedule");

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
      <nav aria-label="Breadcrumb" className="mb-4 flex flex-wrap items-center gap-2 text-sm text-slate-500">
        <Link href="/installations" className="inline-flex min-h-11 items-center gap-1 text-teal-700 underline-offset-4 hover:underline">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Installations
        </Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{detail.reference}</span>
      </nav>

      <header className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">Installation scheduling</h1>
          <p className="mt-1 text-sm text-slate-600">{detail.reference} · {detail.customer}</p>
        </div>
        <Link
          href={`/orders/${orderId}`}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 hover:bg-slate-50"
        >
          Open manual order
          <ExternalLink className="h-4 w-4" aria-hidden="true" />
        </Link>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(280px,0.65fr)]">
        <div className="space-y-4">
          <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
            <SectionHeader
              icon={<PackageCheck className="h-5 w-5 text-teal-600" aria-hidden="true" />}
              title="Order installation summary"
              description="Estimated work, route, and current booking state."
            />
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Items</p>
                <p className="mt-1 break-words text-sm font-medium text-slate-900">{offer.work.summary}</p>
              </div>
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-500">{offer.booking ? "Booked duration" : "Estimate"}</p>
                <p className="mt-1 text-sm font-medium text-slate-900">{offer.work.minutes} minutes</p>
              </div>
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Route</p>
                <p className="mt-1 text-sm font-medium text-slate-900">{routeLabel(offer.work.route)}</p>
              </div>
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Earliest eligible date</p>
                <p className="mt-1 text-sm font-medium text-slate-900">{offer.start ? formatSgDate(offer.start) : "Not currently eligible"}</p>
              </div>
            </div>
            {offer.booking ? (
              <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge className="bg-teal-100 text-teal-800">Booked</Badge>
                  <p className="text-sm font-semibold text-slate-900">
                    {formatSgDate(offer.booking.date)} · {offer.booking.time
                      ? `${appointmentClockTime(offer.booking.time)} Singapore time`
                      : `${sessionName(offer.booking.session)} · ${arrivalWindow(offer.booking.session)}`}
                  </p>
                </div>
                <p className="mt-1 text-sm text-slate-600">The existing appointment stays active unless replaced through the booking flow or manual order.</p>
              </div>
            ) : null}
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
            <SectionHeader
              title="Eligible customer dates"
              description={`${dateCount} distinct date${dateCount === 1 ? "" : "s"} open · minimum ${minimumDates} required before a new invitation may be generated.`}
            />
            <div className="mt-4 space-y-3">
              {shortage ? (
                <WarningCallout title={detail.linked ? "Already-sent link is short on dates" : "Invitation withheld"}>
                  <p>
                    {detail.linked
                      ? dateCount === 1
                        ? "The link still works. The customer can book the remaining date or send preferences."
                        : "The link still works and the customer can send preferences."
                      : `At least ${minimumDates} distinct eligible dates are required before generation.`}
                  </p>
                  <p>Review crew availability or arrange the installation from the order.{hasShortageTask && " An Ops follow-up is assigned below."}</p>
                </WarningCallout>
              ) : null}
              {offer.reason && bookingReason[offer.reason] ? (
                <WarningCallout title="Online scheduling">
                  <p>{bookingReason[offer.reason]}</p>
                </WarningCallout>
              ) : null}
              {offer.locked && offer.reason !== "reschedule_locked" && (
                <WarningCallout title="Appointment changes">
                  <p>{bookingReason.reschedule_locked}</p>
                </WarningCallout>
              )}
              {reschedulePending ? (
                <WarningCallout title="Pending reschedule needs follow-up">
                  <p>The customer request remains assigned below until someone explicitly resolves it.</p>
                </WarningCallout>
              ) : null}
              <EligibleDates slots={offer.slots} />
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
            <SectionHeader
              icon={<ClipboardList className="h-5 w-5 text-teal-600" aria-hidden="true" />}
              title="Assigned follow-ups"
              description="Shortage, preference, reschedule, and Jason hanging tasks are durable until explicitly resolved."
            />
            <div className="mt-4">
              <TaskList tasks={detail.tasks} resolveButton={(task) => <ResolveTaskButton taskId={task.id} />} />
            </div>
          </section>
        </div>

        <aside className="space-y-4">
          <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
            <SectionHeader
              icon={<CalendarDays className="h-5 w-5 text-teal-600" aria-hidden="true" />}
              title="Customer invitation"
              description="Copy the active link, or explicitly rotate or revoke it. A new link is active immediately."
            />
            <div className="mt-4">
              {offer.work.route === "crew" || detail.linked ? (
                <OrderInstallationLinkActions
                  orderId={orderId}
                  linked={detail.linked}
                  canIssue={canIssue}
                  issueBlockedReason={requirement}
                />
              ) : (
                <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
                  {offer.work.route === "jason"
                    ? "This is a Jason hanging job. Use the manual order to arrange it; no crew customer link is needed."
                    : "This order has no installation work to book."}
                </div>
              )}
            </div>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
            <h2 className="text-base font-semibold text-slate-900">Staff options</h2>
            <div className="mt-3 space-y-3 text-sm text-slate-600">
              <p>Use the manual order for staff-arranged appointments, existing-track hanging, or cases where the customer cannot use the link.</p>
              <Link
                href={`/orders/${orderId}`}
                className="flex min-h-11 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700"
              >
                Manual order
              </Link>
              <Link
                href="/installations/crew"
                className="flex min-h-11 items-center justify-center rounded-lg border border-slate-300 px-4 text-sm font-medium text-slate-800 hover:bg-slate-50"
              >
                Review crew availability
              </Link>
            </div>
          </section>
        </aside>
      </div>
    </main>
  );
}
