import Link from "next/link";

import { ReminderRuleSettingsForm } from "@/components/reminders/rule-settings-form";
import { ReminderWorkAdminSettings } from "@/components/reminders/work-admin-settings";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { loadReminderRuleConfigs } from "@/lib/reminders/load";
import { loadReminderWorkReadModel } from "@/lib/reminders/work-load";
import type { ReminderWorkReadModel } from "@/lib/reminders/work-types";

export const dynamic = "force-dynamic";
export const metadata = { title: "Configure Reminders — Drapeworks CRM" };

export default async function AdminRemindersPage() {
  const session = await requireRole(["admin"]);
  const [rules, workResult] = await Promise.all([
    loadReminderRuleConfigs(),
    loadReminderWorkReadModel(db, {
      session,
      preview: true,
      includeCompleted: true,
    }).catch(() => null),
  ]);
  const work: ReminderWorkReadModel | null = workResult?.work ?? null;

  return (
    <main className="mx-auto max-w-[1536px] px-4 py-6 sm:px-6 sm:py-8">
      <div className="mb-6">
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">
          Configure reminders
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          Configure the opt-in replacement work queue, preview it before activation, and preserve the legacy timing controls underneath.
        </p>
      </div>
      <ReminderWorkAdminSettings
        key={work ? `v${work.settings.version}` : "unavailable"}
        work={work}
      />
      <section aria-labelledby="legacy-rule-settings" className="border-t border-slate-200 pt-6">
        <div className="mb-4">
          <h2 id="legacy-rule-settings" className="text-lg font-semibold text-slate-900">
            Legacy reminder rules
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            These original controls remain available for non-replaced rows and for rollback while the replacement pilot is off.
          </p>
        </div>
        <ReminderRuleSettingsForm rules={rules} />
      </section>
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
