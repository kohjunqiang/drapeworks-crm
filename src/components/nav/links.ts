import type { Role } from "@/lib/auth/get-session";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { LEAD_WORKSPACE_PRESETS } from "@/lib/leads/workspace-filters";
import { STATUS_LABELS } from "@/lib/status-flow";

// One list, two menus. top-nav and mobile-menu previously carried near-duplicate
// arrays, which is exactly how the two drift apart on the next product line —
// Phase 12 would have meant making the same edit twice.

export type NavSearchParams = {
  get(name: string): string | null;
};

export type NavLink = {
  href: string;
  label: string;
  roles?: Role[];
  /** Whether a given pathname should light this item up. */
  match: (pathname: string, searchParams?: NavSearchParams) => boolean;
};

export type NavMenuSection = {
  id: string;
  label: string;
  items: NavLink[];
};

export type NavMenuEntry = {
  type: "menu";
  id: "installations" | "settings";
  label: string;
  roles?: Role[];
  items: NavLink[];
  sections?: NavMenuSection[];
};

export type NavEntry =
  | { type: "link"; link: NavLink }
  | NavMenuEntry;

const LEADS_LINK: NavLink = {
  // The front of the funnel. Everything else in this nav starts after a
  // customer has already said yes.
  href: LEAD_WORKSPACE_PRESETS.my.href,
  label: "Leads",
  roles: ["consultant", "admin"],
  match: (p) => p.startsWith("/leads"),
};

const CUSTOMERS_LINK: NavLink = {
  href: "/customers",
  label: "Customers",
  roles: ["consultant", "admin"],
  match: (p) => p.startsWith("/customers"),
};

const ORDERS_LINK: NavLink = {
  href: "/orders",
  label: "Orders",
  match: (p) =>
    p === "/orders" || (p.startsWith("/orders/") && !p.startsWith("/orders/new")),
};

const REMINDERS_LINK: NavLink = {
  // Due work from both sides of the funnel — every role has a tab here.
  href: "/reminders",
  label: "Reminders",
  match: (p) => p === "/reminders" || p.startsWith("/admin/reminders"),
};

const CALCULATOR_LINK: NavLink = {
  href: "/pricing-calculator",
  label: "Calculator",
  roles: ["consultant", "admin"],
  match: (p) => p.startsWith("/pricing-calculator"),
};

const INSTALLATION_STATUSES = [
  "shipping_sg",
  "delivered_checked",
  "fulfilment",
] as const satisfies readonly FulfilmentStatus[];

function installationHref(status: FulfilmentStatus): string {
  return `/orders?tab=orders&status=${status}`;
}

function installationMatch(status: FulfilmentStatus) {
  return (pathname: string, searchParams?: NavSearchParams) => {
    const tab = searchParams?.get("tab") ?? null;
    return (
      pathname === "/orders" &&
      (tab === null || tab === "orders") &&
      searchParams?.get("status") === status
    );
  };
}

const INSTALLATION_SCHEDULE_LINK: NavLink = {
  href: "/installations",
  label: "Schedule & follow-ups",
  roles: ["admin", "ops"],
  match: (p) =>
    p === "/installations" ||
    (p.startsWith("/installations/") && !p.startsWith("/installations/crew")),
};

const CREW_AVAILABILITY_LINK: NavLink = {
  href: "/installations/crew",
  label: "Crew availability",
  roles: ["admin", "ops"],
  match: (p) => p.startsWith("/installations/crew"),
};

const INSTALLATION_LINKS: NavLink[] = INSTALLATION_STATUSES.map((status) => ({
  href: installationHref(status),
  label: STATUS_LABELS[status],
  roles: ["admin", "ops"],
  match: installationMatch(status),
}));

const INSTALLATION_BOOKING_SETTINGS_LINK: NavLink = {
  href: "/admin/installations/settings",
  label: "Booking settings",
  roles: ["admin"],
  match: (p) => p === "/admin/installations/settings",
};

const PRODUCT_LINK: NavLink = {
  // Curtains, blinds and mesh all live here — one section, three tabs.
  href: "/admin/product",
  label: "Product catalogue",
  roles: ["admin"],
  match: (p) => p.startsWith("/admin/product"),
};

const PRICING_LINK: NavLink = {
  href: "/admin/pricing-settings/curtains",
  label: "Pricing rules",
  roles: ["admin"],
  match: (p) => p.startsWith("/admin/pricing-settings"),
};

const VENDORS_LINK: NavLink = {
  href: "/admin/vendors",
  label: "Vendors",
  roles: ["admin"],
  match: (p) => p.startsWith("/admin/vendors"),
};

const PROCUREMENT_LINK: NavLink = {
  // The Chinese labels and company block a purchase order is built from.
  href: "/admin/procurement",
  label: "Purchase order settings",
  roles: ["admin"],
  match: (p) => p.startsWith("/admin/procurement"),
};

const INTEGRATIONS_LINK: NavLink = {
  href: "/admin/integrations/zoho",
  label: "Integrations",
  roles: ["admin"],
  match: (p) => p.startsWith("/admin/integrations"),
};

const SETTINGS_SECTIONS: NavMenuSection[] = [
  {
    id: "products-pricing",
    label: "Products & Pricing",
    items: [PRODUCT_LINK, PRICING_LINK],
  },
  {
    id: "supply-chain",
    label: "Supply Chain",
    items: [VENDORS_LINK, PROCUREMENT_LINK],
  },
  {
    id: "system",
    label: "System",
    items: [INTEGRATIONS_LINK],
  },
];

const SETTINGS_LINKS = SETTINGS_SECTIONS.flatMap((section) => section.items);

export const NAV_LINKS: NavLink[] = [
  LEADS_LINK,
  CUSTOMERS_LINK,
  ORDERS_LINK,
  REMINDERS_LINK,
  CALCULATOR_LINK,
  INSTALLATION_SCHEDULE_LINK,
  CREW_AVAILABILITY_LINK,
  ...INSTALLATION_LINKS,
  INSTALLATION_BOOKING_SETTINGS_LINK,
  ...SETTINGS_LINKS,
];

const INSTALLATIONS_MENU: NavMenuEntry = {
  type: "menu",
  id: "installations",
  label: "Installations",
  roles: ["admin", "ops"],
  items: [
    INSTALLATION_SCHEDULE_LINK,
    CREW_AVAILABILITY_LINK,
    ...INSTALLATION_LINKS,
    INSTALLATION_BOOKING_SETTINGS_LINK,
  ],
};

const SETTINGS_MENU: NavMenuEntry = {
  type: "menu",
  id: "settings",
  label: "Settings",
  roles: ["admin"],
  items: SETTINGS_LINKS,
  sections: SETTINGS_SECTIONS,
};

const DESKTOP_NAV_ENTRIES: NavEntry[] = [
  { type: "link", link: LEADS_LINK },
  { type: "link", link: CUSTOMERS_LINK },
  { type: "link", link: ORDERS_LINK },
  INSTALLATIONS_MENU,
  { type: "link", link: CALCULATOR_LINK },
  SETTINGS_MENU,
];

const MOBILE_NAV_ENTRIES: NavEntry[] = [
  { type: "link", link: LEADS_LINK },
  { type: "link", link: CUSTOMERS_LINK },
  { type: "link", link: ORDERS_LINK },
  INSTALLATIONS_MENU,
  { type: "link", link: REMINDERS_LINK },
  { type: "link", link: CALCULATOR_LINK },
  SETTINGS_MENU,
];

function includesRole(roles: Role[] | undefined, role: Role): boolean {
  return !roles || roles.includes(role);
}

function filterMenuForRole(menu: NavMenuEntry, role: Role): NavMenuEntry | null {
  if (!includesRole(menu.roles, role)) return null;
  const items = menu.items.filter((item) => includesRole(item.roles, role));
  if (items.length === 0) return null;
  const sections = menu.sections
    ?.map((section) => ({
      ...section,
      items: section.items.filter((item) => includesRole(item.roles, role)),
    }))
    .filter((section) => section.items.length > 0);
  return {
    ...menu,
    items,
    ...(sections ? { sections } : {}),
  };
}

function filterEntriesForRole(entries: NavEntry[], role: Role): NavEntry[] {
  return entries.flatMap<NavEntry>((entry) => {
    if (entry.type === "link") {
      return includesRole(entry.link.roles, role) ? [entry] : [];
    }
    const menu = filterMenuForRole(entry, role);
    return menu ? [menu] : [];
  });
}

export function desktopNavForRole(role: Role): NavEntry[] {
  return filterEntriesForRole(DESKTOP_NAV_ENTRIES, role);
}

export function mobileNavForRole(role: Role): NavEntry[] {
  return filterEntriesForRole(MOBILE_NAV_ENTRIES, role);
}

export function navMenuIsActive(
  menu: NavMenuEntry,
  pathname: string,
  searchParams?: NavSearchParams,
): boolean {
  return menu.items.some((item) => item.match(pathname, searchParams));
}

export function linksForRole(role: Role): NavLink[] {
  return NAV_LINKS.filter((l) => !l.roles || l.roles.includes(role));
}
