"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import type { SessionData } from "@/lib/auth/get-session";

import { ReminderBell } from "@/components/reminders/reminder-bell";

import { linksForRole } from "./links";
import { MobileMenu } from "./mobile-menu";
import { UserMenu } from "./user-menu";

type Props = {
  profile: SessionData["profile"];
};

export function TopNav({ profile }: Props) {
  const pathname = usePathname();
  const links = linksForRole(profile.role);

  return (
    <nav className="bg-white border-b border-slate-200">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between">
        <div className="flex items-center gap-4 md:gap-8">
          <Link href="/orders" className="flex items-center gap-2">
            <div className="w-8 h-8 rounded bg-teal-600 flex items-center justify-center text-white font-bold">
              D
            </div>
            <span className="font-semibold text-slate-900 text-sm sm:text-base">
              Drapeworks CRM
            </span>
          </Link>
          <div className="hidden xl:flex items-center gap-1 text-sm">
            {links.map((l) => {
              const active = l.match(pathname);
              return (
                <Link
                  key={l.href}
                  href={l.href}
                  className={
                    active
                      ? "px-3 py-1.5 rounded bg-slate-100 text-slate-900 font-medium"
                      : "px-3 py-1.5 rounded text-slate-600 hover:bg-slate-100"
                  }
                >
                  {l.label}
                </Link>
              );
            })}
          </div>
        </div>
        <div className="flex items-center gap-2 sm:gap-3">
          <ReminderBell />
          <UserMenu profile={profile} />
          <MobileMenu role={profile.role} />
        </div>
      </div>
    </nav>
  );
}
