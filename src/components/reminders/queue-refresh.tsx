"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

const POLL_MS = 60_000;
const MIN_GAP_MS = 5_000;

/**
 * Keeps the open queue fresh without a manual reload. Reminders are derived
 * server-side, so a source advancing — a stage change, a next action slipping
 * past today, a repeat boundary — only appears on re-render. Refresh on
 * window focus/visibility return and on a modest interval while the tab is
 * visible. The minimum gap stops focus + visibility + interval from racing
 * each other into duplicate renders.
 */
export function RemindersQueueRefresh() {
  const router = useRouter();
  const lastRefresh = useRef(0);

  useEffect(() => {
    const refresh = () => {
      const now = Date.now();
      if (now - lastRefresh.current < MIN_GAP_MS) return;
      lastRefresh.current = now;
      router.refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, POLL_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [router]);

  return null;
}
