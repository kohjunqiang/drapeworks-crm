import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RoomSummaryCard } from "./room-summary-card";

type WindowSummary = Parameters<typeof RoomSummaryCard>[0]["windows"][number];

function blind(over: Partial<WindowSummary> = {}): WindowSummary {
  return {
    position: 1,
    width_cm: 120,
    height_cm: 150,
    notes: "Site note",
    draw: "Single Left",
    is_blind: true,
    blind_label: "Roller Blind",
    ...over,
  };
}

function curtain(over: Partial<WindowSummary> = {}): WindowSummary {
  return {
    position: 1,
    width_cm: 200,
    height_cm: 260,
    notes: "Site note",
    draw: "Double",
    day_curtain_label: "Linen Day",
    night_curtain_label: "Dimout Night",
    ...over,
  };
}

function render(
  windows: WindowSummary[],
  stackTablesOnMobile = false,
): string {
  return renderToStaticMarkup(
    createElement(RoomSummaryCard, {
      label: "Bedroom 1",
      type: "Bedroom",
      windows,
      photos: [],
      stackTablesOnMobile,
    }),
  );
}

// The card renders one table per covering kind — curtains ("Day Curtain")
// then blinds ("Control side"). Splitting on "<table" scopes an assertion to
// a single table: each chunk runs to the next table's opening tag.
function tableWith(html: string, header: string): string {
  const table = html.split("<table").find((t) => t.includes(header));
  if (table === undefined) throw new Error(`no table headed "${header}"`);
  return table;
}

function blindTable(html: string): string {
  return tableWith(html, "Control side");
}

function rowWith(table: string, needle: string): string {
  const row = table.split("<tr").find((r) => r.includes(needle));
  if (row === undefined) throw new Error(`no row containing "${needle}"`);
  return row;
}

function expectMobileLabel(html: string, label: string): void {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(html).toMatch(
    new RegExp(`<span class="[^"]*md:hidden[^"]*">${escaped}</span>`),
  );
}

describe("RoomSummaryCard — blind add-ons", () => {
  it("renders a blind's add-ons in an Add-ons column", () => {
    const table = blindTable(render([blind({ addon_labels: ["Blackout"] })]));
    expect(table).toContain("Add-ons");
    expect(table).toContain("Blackout");
  });

  it("joins a blind's multiple add-ons", () => {
    const table = blindTable(
      render([blind({ addon_labels: ["Blackout", "Extra shipping"] })]),
    );
    expect(table).toContain("Blackout, Extra shipping");
  });

  it("shows a dash in the Add-ons cell when a blind has none", () => {
    const table = blindTable(
      render([
        blind({ position: 1, blind_label: "Roller A", addon_labels: [] }),
        blind({ position: 2, blind_label: "Roller B" }),
      ]),
    );
    for (const label of ["Roller A", "Roller B"]) {
      // Every other cell is populated, so the row's only "—" is the Add-ons
      // cell — not an empty cell, and not a stray label.
      expect(rowWith(table, label).match(/—/g)).toHaveLength(1);
    }
  });

  it("keeps curtain and blind add-ons in their own tables", () => {
    const html = render([
      curtain({ position: 1, addon_labels: ["S-Fold"] }),
      blind({ position: 2, addon_labels: ["Blackout"] }),
    ]);
    const curtains = tableWith(html, "Day Curtain");
    const blinds = blindTable(html);
    expect(curtains).toContain("S-Fold");
    expect(curtains).not.toContain("Blackout");
    expect(blinds).toContain("Blackout");
    expect(blinds).not.toContain("S-Fold");
  });

  // Combos price curtains only, so a blind never shows the badge.
  it("does not render a combo badge on a blind", () => {
    const table = blindTable(
      render([blind({ addon_labels: ["Blackout"], combo_label: "Bundle" })]),
    );
    expect(table).not.toContain("Bundle");
  });
});

describe("RoomSummaryCard — installer mobile stacking", () => {
  it("uses one responsive table whose rows become labelled fields below md", () => {
    const html = render(
      [
        curtain({
          position: 1,
          installation_width_cm: 198,
          installation_height_cm: 258,
          installation_overridden: true,
          addon_labels: ["S-Fold"],
          notes: "Use the ceiling battens",
        }),
        blind({ position: 2, blind_label: "Roller Blind", draw: "Single Right" }),
        {
          position: 3,
          width_cm: 90,
          height_cm: 210,
          notes: "Drill into concrete",
          draw: null,
          track_only: true,
          track_kind: "double",
          addon_labels: ["Ceiling bracket"],
        },
      ],
      true,
    );

    expect(html).toContain(
      'class="block w-full text-sm md:table md:min-w-[640px] md:text-xs"',
    );
    expect(html).toContain("md:table-cell");
    expect(html).toContain("hidden md:table-header-group");
    for (const label of [
      "Window",
      "Day Curtain",
      "Night Curtain",
      "Measured W × H",
      "Installation W × H",
      "Draw",
      "Add-ons",
      "Installation note",
      "Blind",
      "Control side",
      "Track",
    ]) {
      expectMobileLabel(html, label);
    }

    // The same cell content is reused rather than rendered again in a second
    // mobile card: each distinct measurement appears exactly once.
    expect(html.match(/200 × 260/g)).toHaveLength(1);
    expect(html.match(/198 × 258/g)).toHaveLength(1);
    expect(html).toContain("Installation correction — original measurement unchanged");
    expect(html).toContain("Use the ceiling battens");
    expect(html).toContain("Drill into concrete");
  });

  it("keeps the internal order-page table untouched unless opted in", () => {
    const html = render([curtain()], false);
    expect(html).toContain('class="w-full text-xs min-w-[640px]"');
    expect(html).not.toContain("md:table-cell");
    expect(html).not.toContain("hidden md:table-header-group");
  });
});
