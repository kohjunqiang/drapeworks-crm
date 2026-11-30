"use client";

import { useTransition } from "react";
import { toast } from "sonner";

import { setReminderRead } from "@/lib/actions/reminders";
import { REMINDERS_CHANGED_EVENT } from "@/lib/reminders/rules";

/**
 * Personal read/unread control for a due occurrence. The server re-derives
 * the key before writing, so this button is only meaningful for reminders the
 * current render actually produced. On success it broadcasts
 * REMINDERS_CHANGED_EVENT so every live consumer (bell badge, panel) refetches
 * immediately rather than showing a stale count until the next poll.
 */
export function ReminderReadToggle({
  reminderKey,
  read,
  compact = false,
}: {
  reminderKey: string;
  read: boolean;
  compact?: boolean;
}) {
  const [pending, startTransition] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          try {
            await setReminderRead({ key: reminderKey, read: !read });
            window.dispatchEvent(new CustomEvent(REMINDERS_CHANGED_EVENT));
          } catch (e) {
            toast.error(
              e instanceof Error ? e.message : "Could not update reminder",
            );
          }
        })
      }
      className={
        compact
          ? "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded px-1.5 text-xs font-medium text-teal-700 hover:bg-teal-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50"
          : "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50 xl:min-h-0 xl:py-1.5"
      }
    >
      {pending ? "…" : read ? "Mark unread" : "Mark read"}
    </button>
  );
}
