import Link from "next/link";

import { ReminderRuleSettingsForm } from "@/components/reminders/rule-settings-form";
import { requireRole } from "@/lib/auth/require-role";
import { loadReminderRuleConfigs } from "@/lib/reminders/load";

export const dynamic = "force-dynamic";
export const metadata = { title: "Configure Reminders — Drapeworks CRM" };

export default async function AdminRemindersPage() {
  await requireRole(["admin"]);
  const rules = await loadReminderRuleConfigs();

  return (
    <main className="mx-auto max-w-[1536px] px-4 py-6 sm:px-6 sm:py-8">
      <div className="mb-6">
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">
          Configure reminders
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          Enable a rule and set how many days to wait before it is due, and
          optionally how often it repeats until the work advances.
        </p>
      </div>
      <ReminderRuleSettingsForm rules={rules} />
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
