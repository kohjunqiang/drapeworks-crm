import { InstallationBookingSettingsForm } from "@/components/installations/booking-settings-form";
import { Button } from "@/components/ui/button";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { installationBookingSettingsSchema } from "@/lib/fulfilment/installation-notice-validation";
import { todayInSingapore } from "@/lib/leads/sg-date";

export const dynamic = "force-dynamic";
export const metadata = { title: "Installation booking settings — Drapeworks CRM" };

export default async function InstallationBookingSettingsPage() {
  await requireRole(["admin"]);
  const row = await db
    .selectFrom("installation_booking_settings")
    .select(["customer_notice_days", "version"])
    .where("singleton", "=", true)
    .executeTakeFirst()
    .catch((error: unknown) => {
      console.error("Unable to load installation booking settings", error);
      return undefined;
    });
  const settings = installationBookingSettingsSchema.safeParse({
    customerNoticeDays: row?.customer_notice_days,
    expectedVersion: row?.version,
  });

  return (
    <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
      <header className="mb-6 space-y-1">
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">Installation booking settings</h1>
        <p className="text-sm text-slate-600">
          Customer online booking is planned for a future release. Staff can still arrange installations manually.
        </p>
      </header>
      {settings.success ? (
        <InstallationBookingSettingsForm initialSettings={settings.data} singaporeToday={todayInSingapore()} />
      ) : (
        <form method="get" className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 sm:p-6">
          <p role="alert" className="text-sm text-slate-700">Could not load installation booking settings.</p>
          <Button variant="outline" className="min-h-11" type="submit">Try again</Button>
        </form>
      )}
    </main>
  );
}
