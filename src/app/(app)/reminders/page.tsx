import Link from "next/link";

import { LegacyReminders } from "@/components/reminders/legacy-reminders";
import { RemindersQueueRefresh } from "@/components/reminders/queue-refresh";
import { ReminderWorkQueue } from "@/components/reminders/work-queue";
import { requireSession } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { loadRemindersForSession } from "@/lib/reminders/load";
import type { RemindersPayload } from "@/lib/reminders/engine";
import type { ReminderFunction } from "@/lib/reminders/rules";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reminders — Drapeworks CRM" };

function LoadError({ retryHref }: { retryHref: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center">
      <p className="font-medium text-slate-900">Reminders could not be loaded</p>
      <p className="mt-1 text-sm text-slate-600">
        This may be a temporary problem — nothing was changed.
      </p>
      <Link
        href={retryHref}
        className="mt-4 inline-flex min-h-11 items-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
      >
        Retry
      </Link>
    </div>
  );
}

export default async function RemindersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const session = await requireSession();
  const p = await searchParams;

  let data: RemindersPayload | null = null;
  try {
    data = await loadRemindersForSession(db, {
      session,
      includeCompletedWork: true,
    });
  } catch {
    data = null;
  }

  const canSeePreSales = session.profile.role !== "ops";
  const requestedFn = p.fn === "postsales" ? "postsales" : "presales";
  const fn: ReminderFunction = canSeePreSales ? requestedFn : "postsales";
  const isAdmin = session.profile.role === "admin";
  const legacyMode = p.legacy === "1";
  const liveWork = data?.work?.pilotEnabled === true;

  return (
    <main className="mx-auto max-w-[1536px] px-4 py-0 sm:px-6 md:py-8">
      <RemindersQueueRefresh />
      {data === null ? (
        <div className="py-6 md:py-0">
          <LoadError retryHref={legacyMode ? `/reminders?legacy=1&fn=${fn}` : "/reminders"} />
        </div>
      ) : liveWork && !legacyMode ? (
        <ReminderWorkQueue
          payload={data}
          viewerProfileId={session.profile.id}
          viewerRole={session.profile.role}
          isAdmin={isAdmin}
        />
      ) : (
        <div className="py-6 md:py-0">
          <LegacyReminders
            data={data}
            fn={fn}
            canSeePreSales={canSeePreSales}
            isAdmin={isAdmin}
            legacyMode={legacyMode}
          />
        </div>
      )}
    </main>
  );
}
