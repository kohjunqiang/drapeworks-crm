import type { Role } from "@/lib/auth/get-session";
import { LEAD_WORKSPACE_PRESETS } from "@/lib/leads/workspace-filters";

// One list, two menus. top-nav and mobile-menu previously carried near-duplicate
// arrays, which is exactly how the two drift apart on the next product line —
// Phase 12 would have meant making the same edit twice.

export type NavLink = {
  href: string;
  label: string;
  roles?: Role[];
  /** Whether a given pathname should light this item up. */
  match: (pathname: string) => boolean;
};

export const NAV_LINKS: NavLink[] = [
  {
    // The front of the funnel. Everything else in this nav starts after a
    // customer has already said yes.
    href: LEAD_WORKSPACE_PRESETS.my.href,
    label: "Leads",
    roles: ["consultant", "admin"],
    match: (p) => p.startsWith("/leads"),
  },
  {
    href: "/customers",
    label: "Customers",
    roles: ["consultant", "admin"],
    match: (p) => p.startsWith("/customers"),
  },
  {
    href: "/orders",
    label: "Orders",
    match: (p) =>
      p === "/orders" || (p.startsWith("/orders/") && !p.startsWith("/orders/new")),
  },
  {
    // Due work from both sides of the funnel — every role has a tab here.
    href: "/reminders",
    label: "Reminders",
    match: (p) => p === "/reminders" || p.startsWith("/admin/reminders"),
  },
  {
    href: "/pricing-calculator",
    label: "Pricing Calculator",
    roles: ["consultant", "admin"],
    match: (p) => p.startsWith("/pricing-calculator"),
  },
  {
    // Curtains, blinds and mesh all live here — one section, three tabs.
    href: "/admin/product",
    label: "Product",
    roles: ["admin"],
    match: (p) => p.startsWith("/admin/product"),
  },
  {
    href: "/admin/vendors",
    label: "Vendors",
    roles: ["admin"],
    match: (p) => p.startsWith("/admin/vendors"),
  },
  {
    href: "/admin/pricing-settings/curtains",
    label: "Assumption",
    roles: ["admin"],
    match: (p) => p.startsWith("/admin/pricing-settings"),
  },
  {
    // The Chinese labels and company block a purchase order is built from.
    href: "/admin/procurement",
    label: "Procurement",
    roles: ["admin"],
    match: (p) => p.startsWith("/admin/procurement"),
  },
  {
    href: "/admin/integrations/zoho",
    label: "Integrations",
    roles: ["admin"],
    match: (p) => p.startsWith("/admin/integrations"),
  },
];

export function linksForRole(role: Role): NavLink[] {
  return NAV_LINKS.filter((l) => !l.roles || l.roles.includes(role));
}
