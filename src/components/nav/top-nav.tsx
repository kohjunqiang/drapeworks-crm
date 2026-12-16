"use client";

import { Fragment } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronDown } from "lucide-react";

import type { SessionData } from "@/lib/auth/get-session";

import { ReminderBell } from "@/components/reminders/reminder-bell";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import {
  desktopNavForRole,
  navMenuIsActive,
  type NavLink,
  type NavMenuEntry,
  type NavSearchParams,
} from "./links";
import { MobileMenu } from "./mobile-menu";
import { UserMenu } from "./user-menu";

type Props = {
  profile: SessionData["profile"];
};

function topLevelClass(active: boolean): string {
  return active
    ? "px-3 py-1.5 rounded bg-slate-100 text-slate-900 font-medium"
    : "px-3 py-1.5 rounded text-slate-600 hover:bg-slate-100";
}

function menuItemClass(active: boolean): string {
  return active
    ? "min-h-9 cursor-pointer bg-slate-100 px-2 py-1.5 font-medium text-slate-900 focus:bg-slate-100 focus:text-slate-900"
    : "min-h-9 cursor-pointer px-2 py-1.5 text-slate-600 focus:bg-slate-100 focus:text-slate-900";
}

function DropdownLink({
  item,
  pathname,
  searchParams,
}: {
  item: NavLink;
  pathname: string;
  searchParams: NavSearchParams;
}) {
  const active = item.match(pathname, searchParams);
  return (
    <DropdownMenuItem
      render={
        <Link
          href={item.href}
          aria-current={active ? "page" : undefined}
        />
      }
      className={menuItemClass(active)}
    >
      <span className="min-w-0 flex-1 whitespace-normal leading-5">
        {item.label}
      </span>
    </DropdownMenuItem>
  );
}

function NavDropdown({
  menu,
  pathname,
  searchParams,
}: {
  menu: NavMenuEntry;
  pathname: string;
  searchParams: NavSearchParams;
}) {
  const active = navMenuIsActive(menu, pathname, searchParams);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${menu.label} menu`}
        className={`${topLevelClass(active)} flex items-center gap-1 outline-none focus-visible:ring-2 focus-visible:ring-teal-500`}
      >
        {menu.label}
        <ChevronDown aria-hidden className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        {menu.sections
          ? menu.sections.map((section, index) => (
              <Fragment key={section.id}>
                {index > 0 && <DropdownMenuSeparator />}
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="px-2 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {section.label}
                  </DropdownMenuLabel>
                  {section.items.map((item) => (
                    <DropdownLink
                      key={item.href}
                      item={item}
                      pathname={pathname}
                      searchParams={searchParams}
                    />
                  ))}
                </DropdownMenuGroup>
              </Fragment>
            ))
          : menu.items.map((item) => (
              <DropdownLink
                key={item.href}
                item={item}
                pathname={pathname}
                searchParams={searchParams}
              />
            ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TopNav({ profile }: Props) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const entries = desktopNavForRole(profile.role);

  return (
    <nav className="bg-white border-b border-slate-200" aria-label="Primary">
      <div className="max-w-7xl mx-auto px-2 sm:px-6 py-2 sm:py-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-4 xl:gap-6">
          <MobileMenu role={profile.role} />
          <Link href="/orders" className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <div className="w-8 h-8 shrink-0 rounded bg-teal-600 flex items-center justify-center text-white font-bold">
              D
            </div>
            <span className="truncate font-semibold text-slate-900 text-sm sm:text-base">
              Drapeworks CRM
            </span>
          </Link>
          <div className="hidden xl:flex items-center gap-1 text-sm">
            {entries.map((entry) => {
              if (entry.type === "menu") {
                return (
                  <NavDropdown
                    key={entry.id}
                    menu={entry}
                    pathname={pathname}
                    searchParams={searchParams}
                  />
                );
              }
              const active = entry.link.match(pathname, searchParams);
              return (
                <Link
                  key={entry.link.href}
                  href={entry.link.href}
                  aria-current={active ? "page" : undefined}
                  className={topLevelClass(active)}
                >
                  {entry.link.label}
                </Link>
              );
            })}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <ReminderBell />
          <UserMenu profile={profile} />
        </div>
      </div>
    </nav>
  );
}
