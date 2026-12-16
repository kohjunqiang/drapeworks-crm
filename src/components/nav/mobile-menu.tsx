"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronDown, Menu, X } from "lucide-react";

import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import type { Role } from "@/lib/auth/get-session";

import {
  mobileNavForRole,
  navMenuIsActive,
  type NavLink,
  type NavMenuEntry,
  type NavSearchParams,
} from "./links";

type Props = {
  role: Role;
};

function mobileItemClass(active: boolean): string {
  return active
    ? "flex min-h-11 items-center rounded bg-slate-100 px-3 py-2 text-sm font-medium leading-5 text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
    : "flex min-h-11 items-center rounded px-3 py-2 text-sm leading-5 text-slate-600 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500";
}

function MobileNavLink({
  link,
  pathname,
  searchParams,
  onSelect,
}: {
  link: NavLink;
  pathname: string;
  searchParams: NavSearchParams;
  onSelect: () => void;
}) {
  const active = link.match(pathname, searchParams);
  return (
    <Link
      href={link.href}
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      className={mobileItemClass(active)}
    >
      <span className="min-w-0 break-words">{link.label}</span>
    </Link>
  );
}

function MobileNavGroup({
  menu,
  pathname,
  searchParams,
  onSelect,
}: {
  menu: NavMenuEntry;
  pathname: string;
  searchParams: NavSearchParams;
  onSelect: () => void;
}) {
  const active = navMenuIsActive(menu, pathname, searchParams);
  const [expanded, setExpanded] = useState(active);
  const contentId = `mobile-nav-${menu.id}`;

  return (
    <li>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded((value) => !value)}
        className={`${mobileItemClass(active)} w-full justify-between text-left`}
      >
        <span className="min-w-0 flex-1 break-words">{menu.label}</span>
        <ChevronDown
          aria-hidden
          className={`ml-3 h-4 w-4 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`}
        />
      </button>
      {expanded && (
        <div id={contentId} className="mt-1 space-y-1 border-l border-slate-200 pl-3">
          {menu.sections
            ? menu.sections.map((section) => (
                <div key={section.id} className="space-y-1 pb-1">
                  <p className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {section.label}
                  </p>
                  {section.items.map((item) => (
                    <MobileNavLink
                      key={item.href}
                      link={item}
                      pathname={pathname}
                      searchParams={searchParams}
                      onSelect={onSelect}
                    />
                  ))}
                </div>
              ))
            : menu.items.map((item) => (
                <MobileNavLink
                  key={item.href}
                  link={item}
                  pathname={pathname}
                  searchParams={searchParams}
                  onSelect={onSelect}
                />
              ))}
        </div>
      )}
    </li>
  );
}

export function MobileMenu({ role }: Props) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [open, setOpen] = useState(false);
  const entries = mobileNavForRole(role);
  const locationKey = `${pathname}?${searchParams.toString()}`;
  const closeMenu = () => setOpen(false);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        aria-label="Open menu"
        className="xl:hidden flex min-h-11 min-w-11 shrink-0 items-center justify-center p-1.5 text-slate-600 hover:bg-slate-100 rounded"
      >
        <Menu className="w-5 h-5" />
      </SheetTrigger>
      <SheetContent
        side="left"
        showCloseButton={false}
        className="w-[calc(100vw-2rem)] max-w-xs gap-0 overflow-hidden p-0 sm:max-w-xs"
      >
        <SheetHeader className="border-b border-slate-200 px-4 py-3 pr-14">
          <SheetTitle className="text-base">Menu</SheetTitle>
        </SheetHeader>
        <SheetClose
          aria-label="Close menu"
          className="absolute right-2 top-2 flex min-h-11 min-w-11 items-center justify-center rounded text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
        >
          <X className="h-5 w-5" />
        </SheetClose>
        <nav aria-label="Mobile navigation" className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <ul className="space-y-1">
            {entries.map((entry) => {
              if (entry.type === "menu") {
                return (
                  <MobileNavGroup
                    key={`${entry.id}:${locationKey}`}
                    menu={entry}
                    pathname={pathname}
                    searchParams={searchParams}
                    onSelect={closeMenu}
                  />
                );
              }
              return (
                <li key={entry.link.href}>
                  <MobileNavLink
                    link={entry.link}
                    pathname={pathname}
                    searchParams={searchParams}
                    onSelect={closeMenu}
                  />
                </li>
              );
            })}
          </ul>
        </nav>
      </SheetContent>
    </Sheet>
  );
}
