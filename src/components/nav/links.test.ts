import { describe, expect, it } from "vitest";

import { LEAD_WORKSPACE_PRESETS } from "@/lib/leads/workspace-filters";
import { STATUS_LABELS } from "@/lib/status-flow";

import {
  desktopNavForRole,
  linksForRole,
  mobileNavForRole,
  navMenuIsActive,
  type NavEntry,
  type NavLink,
  type NavMenuEntry,
} from "./links";

function entryLabels(entries: NavEntry[]): string[] {
  return entries.map((entry) =>
    entry.type === "link" ? entry.link.label : entry.label,
  );
}

function menuEntry(entries: NavEntry[], id: NavMenuEntry["id"]): NavMenuEntry {
  const entry = entries.find(
    (item): item is NavMenuEntry => item.type === "menu" && item.id === id,
  );
  if (!entry) throw new Error(`Missing ${id} menu`);
  return entry;
}

function linkEntry(entries: NavEntry[], label: string): NavLink {
  const entry = entries.find(
    (item) => item.type === "link" && item.link.label === label,
  );
  if (!entry || entry.type !== "link") throw new Error(`Missing ${label} link`);
  return entry.link;
}

describe("shared navigation structure", () => {
  it("builds the approved desktop row for each role without duplicating reminders", () => {
    expect(entryLabels(desktopNavForRole("admin"))).toEqual([
      "Leads",
      "Customers",
      "Orders",
      "Installations",
      "Calculator",
      "Settings",
    ]);
    expect(entryLabels(desktopNavForRole("consultant"))).toEqual([
      "Leads",
      "Customers",
      "Orders",
      "Calculator",
    ]);
    expect(entryLabels(desktopNavForRole("ops"))).toEqual([
      "Orders",
      "Installations",
    ]);
  });

  it("builds role-filtered mobile entries with a direct reminders link", () => {
    expect(entryLabels(mobileNavForRole("admin"))).toEqual([
      "Leads",
      "Customers",
      "Orders",
      "Installations",
      "Reminders",
      "Calculator",
      "Settings",
    ]);
    expect(entryLabels(mobileNavForRole("consultant"))).toEqual([
      "Leads",
      "Customers",
      "Orders",
      "Reminders",
      "Calculator",
    ]);
    expect(entryLabels(mobileNavForRole("ops"))).toEqual([
      "Orders",
      "Installations",
      "Reminders",
    ]);
  });

  it("keeps the existing flat link access and lead queue preset", () => {
    const consultant = linksForRole("consultant");
    expect(consultant.find((link) => link.label === "Leads")?.href).toBe(
      LEAD_WORKSPACE_PRESETS.my.href,
    );
    expect(consultant.some((link) => link.href === "/reminders")).toBe(true);
    expect(linksForRole("ops").some((link) => link.href === "/customers")).toBe(false);
    expect(linksForRole("ops").some((link) => link.href === "/pricing-calculator")).toBe(false);
  });

  it("uses filtered orders pages and existing status labels for installations", () => {
    for (const navForRole of [desktopNavForRole, mobileNavForRole]) {
      const ops = menuEntry(navForRole("ops"), "installations");
      expect(ops.items.map((item) => item.label)).toEqual([
        STATUS_LABELS.shipping_sg,
        STATUS_LABELS.delivered_checked,
        STATUS_LABELS.fulfilment,
      ]);
      expect(ops.items.map((item) => item.href)).toEqual([
        "/orders?tab=orders&status=shipping_sg",
        "/orders?tab=orders&status=delivered_checked",
        "/orders?tab=orders&status=fulfilment",
      ]);
      const admin = menuEntry(navForRole("admin"), "installations");
      const path = "/admin/installations/settings";
      expect(admin.items).toEqual([
        ...ops.items,
        expect.objectContaining({ href: path, label: "Booking settings" }),
      ]);
      expect(navMenuIsActive(admin, path)).toBe(true);
      expect(navMenuIsActive(ops, path)).toBe(false);
      expect(navForRole("consultant")).not.toContainEqual(
        expect.objectContaining({ id: "installations" }),
      );
    }
  });

  it("groups admin settings without repeating items", () => {
    const settings = menuEntry(desktopNavForRole("admin"), "settings");
    expect(settings.sections?.map((section) => section.label)).toEqual([
      "Products & Pricing",
      "Supply Chain",
      "System",
    ]);
    expect(
      settings.sections?.map((section) => section.items.map((item) => [item.label, item.href])),
    ).toEqual([
      [
        ["Product catalogue", "/admin/product"],
        ["Pricing rules", "/admin/pricing-settings/curtains"],
      ],
      [
        ["Vendors", "/admin/vendors"],
        ["Purchase order settings", "/admin/procurement"],
      ],
      [["Integrations", "/admin/integrations/zoho"]],
    ]);
    const hrefs = settings.items.map((item) => item.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("marks the filtered orders page active in orders and the matching installation child", () => {
    const entries = desktopNavForRole("ops");
    const orders = linkEntry(entries, "Orders");
    const installations = menuEntry(entries, "installations");
    const searchParams = new URLSearchParams("tab=orders&status=shipping_sg");

    expect(orders.match("/orders", searchParams)).toBe(true);
    expect(installations.items[0].match("/orders", searchParams)).toBe(true);
    expect(installations.items[1].match("/orders", searchParams)).toBe(false);
    expect(navMenuIsActive(installations, "/orders", searchParams)).toBe(true);
    expect(navMenuIsActive(installations, "/orders", new URLSearchParams())).toBe(false);
  });

  it("marks the current settings section and child active", () => {
    const settings = menuEntry(desktopNavForRole("admin"), "settings");
    const procurement = settings.items.find((item) => item.href === "/admin/procurement");

    expect(navMenuIsActive(settings, "/admin/procurement")).toBe(true);
    expect(procurement?.match("/admin/procurement")).toBe(true);
    expect(navMenuIsActive(settings, "/orders")).toBe(false);
  });
});
