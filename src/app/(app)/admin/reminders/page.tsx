import Link from "next/link";

import { ReminderWorkAdminSettings } from "@/components/reminders/work-admin-settings";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { loadReminderWorkReadModel } from "@/lib/reminders/work-load";
import type { ReminderWorkReadModel } from "@/lib/reminders/work-types";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reminder settings — Drapeworks CRM" };

export default async function AdminRemindersPage() {
  const session = await requireRole(["admin"]);
  const workResult = await loadReminderWorkReadModel(db, {
    session,
    preview: true,
    includeCompleted: true,
  }).catch(() => null);
  const work: ReminderWorkReadModel | null = workResult?.work ?? null;

  return (
    <main className="mx-auto max-w-[1536px] px-4 py-6 sm:px-6 sm:py-8">
      <div className="mb-6">
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">
          Reminder settings
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          Choose which reminders are active, who is responsible for each kind
          of work, and who receives overdue alerts.
        </p>
      </div>
      <ReminderWorkAdminSettings
        key={work ? `v${work.settings.version}` : "unavailable"}
        work={work}
      />
      <div className="mt-8">
        <Link
          href="/reminders"
          className="text-sm font-medium text-teal-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
        >
          Back to reminders
        </Link>
      </div>
    </main>
  );
}
