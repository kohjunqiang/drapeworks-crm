import { sql } from "kysely";
import { z } from "zod";

import { InstallationBookingSettingsForm } from "@/components/installations/booking-settings-form";
import { SchedulingLimitsForm } from "@/components/installations/scheduling-limits";
import { Button } from "@/components/ui/button";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { todayInSingapore } from "@/lib/leads/sg-date";

export const dynamic = "force-dynamic";
export const metadata = { title: "Installation booking settings — Drapeworks CRM" };

const installationSettingsRowSchema = z.object({
  customer_notice_days: z.number().int(),
  shipping_days: z.number().int(),
  window_days: z.number().int(),
  afternoon_max_minutes: z.number().int(),
  buffer_minutes: z.number().int(),
  minimum_dates: z.number().int(),
  blind_minutes: z.number().int(),
  single_minutes: z.number().int(),
  double_minutes: z.number().int(),
  mesh_minutes: z.number().int(),
  track_only_minutes: z.number().int(),
  version: z.number().int(),
});

export default async function InstallationBookingSettingsPage() {
  await requireRole(["admin"]);
  const settings = await sql`
    select customer_notice_days, shipping_days, window_days, afternoon_max_minutes,
           buffer_minutes, minimum_dates, blind_minutes, single_minutes,
           double_minutes, mesh_minutes, track_only_minutes, version
      from installation_booking_settings
     where singleton = true
  `.execute(db)
    .then((result) => installationSettingsRowSchema.safeParse(result.rows[0]))
    .catch(() => undefined);

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-6 space-y-1">
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">Installation booking settings</h1>
        <p className="text-sm text-slate-600">
          Configure customer notice and the scheduling limits used for installation date offers.
        </p>
      </header>
      {settings?.success ? (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
          <InstallationBookingSettingsForm
            initialSettings={{
              customerNoticeDays: settings.data.customer_notice_days,
              expectedVersion: settings.data.version,
            }}
            singaporeToday={todayInSingapore()}
          />
          <SchedulingLimitsForm
            initialSettings={{
              shippingDays: settings.data.shipping_days,
              windowDays: settings.data.window_days,
              afternoonMaxMinutes: settings.data.afternoon_max_minutes,
              bufferMinutes: settings.data.buffer_minutes,
              minimumDates: settings.data.minimum_dates,
              blindMinutes: settings.data.blind_minutes,
              singleMinutes: settings.data.single_minutes,
              doubleMinutes: settings.data.double_minutes,
              meshMinutes: settings.data.mesh_minutes,
              trackOnlyMinutes: settings.data.track_only_minutes,
              version: settings.data.version,
            }}
          />
        </div>
      ) : (
        <form method="get" className="max-w-3xl space-y-3 rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
          <p role="alert" className="text-sm text-slate-700">
            Could not load installation booking settings. The scheduling settings storage may not be ready yet.
          </p>
          <Button variant="outline" className="min-h-11" type="submit">Try again</Button>
        </form>
      )}
    </main>
  );
}
