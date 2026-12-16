import Link from "next/link";

import { RemindersQueueRefresh } from "@/components/reminders/queue-refresh";
import { ReminderWorkQueue } from "@/components/reminders/work-queue";
import { requireSession } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { loadRemindersForSession } from "@/lib/reminders/load";
import type { RemindersPayload } from "@/lib/reminders/engine";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reminders — Drapeworks CRM" };

function LoadError() {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center">
      <p className="font-medium text-slate-900">Reminders could not be loaded</p>
      <p className="mt-1 text-sm text-slate-600">
        This may be a temporary problem — nothing was changed.
      </p>
      <Link
        href="/reminders"
        className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
      >
        Retry
      </Link>
    </div>
  );
}

function PausedReminders({ isAdmin }: { isAdmin: boolean }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-8 sm:px-6">
      <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">
        Reminders are paused
      </h1>
      <p className="mt-2 max-w-2xl text-sm text-slate-600">
        No reminder alerts are active. Reminders are paused right now. When
        they are turned on, follow-up, production, delivery and installation
        reminders will appear here.
      </p>
      {isAdmin && (
        <Link
          href="/admin/reminders"
          className="mt-4 inline-flex min-h-11 items-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
        >
          Open reminder settings
        </Link>
      )}
    </div>
  );
}

export default async function RemindersPage() {
  const session = await requireSession();

  let data: RemindersPayload | null = null;
  try {
    data = await loadRemindersForSession(db, {
      session,
      includeCompletedWork: true,
    });
  } catch {
    data = null;
  }

  const isAdmin = session.profile.role === "admin";
  const workActive = data?.work?.pilotEnabled === true;

  return (
    <main className="mx-auto max-w-[1536px] px-4 py-0 sm:px-6 md:py-8">
      <RemindersQueueRefresh />
      {data === null ? (
        <div className="py-6 md:py-0">
          <LoadError />
        </div>
      ) : workActive ? (
        <ReminderWorkQueue
          payload={data}
          viewerProfileId={session.profile.id}
          viewerRole={session.profile.role}
          isAdmin={isAdmin}
        />
      ) : (
        <div className="py-6 md:py-0">
          <PausedReminders isAdmin={isAdmin} />
        </div>
      )}
    </main>
  );
}
