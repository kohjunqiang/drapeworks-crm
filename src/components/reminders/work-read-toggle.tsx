"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { markReminderWorkTaskRead } from "@/lib/actions/reminder-work";
import { REMINDERS_CHANGED_EVENT } from "@/lib/reminders/rules";

export function WorkTaskReadToggle({
  stateKey,
  expectedTaskVersion,
  expectedStreamVersion,
  settingsVersion,
  readOn,
  today,
  compact = false,
}: {
  stateKey: string;
  expectedTaskVersion: number;
  expectedStreamVersion: number;
  settingsVersion: number;
  readOn: string | null;
  today: string;
  compact?: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const alreadyRead = readOn === today;

  async function markRead() {
    if (pending || alreadyRead) return;
    setPending(true);
    try {
      const result = await markReminderWorkTaskRead({
        stateKey,
        expectedTaskVersion,
        expectedStreamVersion,
        settingsVersion,
      });
      if (result.ok) {
        window.dispatchEvent(new CustomEvent(REMINDERS_CHANGED_EVENT));
        router.refresh();
      } else if (result.code === "conflict" || result.code === "stale") {
        toast.error(`${result.error} Refresh reminders, then retry.`);
      } else {
        toast.error(result.error);
      }
    } catch {
      toast.error("Could not mark this reminder read");
    } finally {
      setPending(false);
    }
  }

  return (
    <button
      type="button"
      disabled={pending || alreadyRead}
      onClick={() => void markRead()}
      className={
        compact
          ? "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded px-1.5 text-xs font-medium text-teal-700 hover:bg-teal-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50"
          : "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50"
      }
    >
      {pending ? "Saving…" : alreadyRead ? "Read today" : "Mark read"}
    </button>
  );
}
