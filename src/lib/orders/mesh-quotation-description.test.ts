import { describe, expect, it } from "vitest";

import {
  buildMeshQuotationDescription,
  catalogueItemDescription,
  meshDrawDescription,
  MESH_DESCRIPTION_HEADER,
  type MeshDescriptionPanel,
  type MeshDescriptionRoom,
} from "./mesh-quotation-description";

const room = (id: string, label: string, position: number): MeshDescriptionRoom => ({
  id,
  label,
  position,
});

const panel = (
  roomId: string,
  position: number,
  over: Partial<MeshDescriptionPanel> = {},
): MeshDescriptionPanel => ({
  room_id: roomId,
  position,
  label: null,
  draw: "Single Left",
  split_left_cm: null,
  split_right_cm: null,
  ...over,
});

const double = (left: number | null, right: number | null) =>
  meshDrawDescription({ draw: "Double", split_left_cm: left, split_right_cm: right });

describe("meshDrawDescription", () => {
  it("spells out each single draw direction", () => {
    const single = (draw: string) =>
      meshDrawDescription({ draw, split_left_cm: null, split_right_cm: null });
    expect(single("Single Left")).toBe("Single draw left");
    expect(single("Single Right")).toBe("Single draw right");
    expect(single("Single Top")).toBe("Single draw top");
    expect(single("Single Bottom")).toBe("Single draw bottom");
  });

  it("calls an even double split equal halves", () => {
    expect(double(120, 120)).toBe("Double draw, equal halves");
  });

  it("names a two-thirds split from either side", () => {
    expect(double(120, 60)).toBe("Double draw, left 2/3, right 1/3");
    expect(double(60, 120)).toBe("Double draw, left 1/3, right 2/3");
  });

  it("names quarter splits", () => {
    expect(double(150, 50)).toBe("Double draw, left 3/4, right 1/4");
    expect(double(50, 150)).toBe("Double draw, left 1/4, right 3/4");
  });

  it("snaps a split measured a little off a named fraction", () => {
    // 119 / 240 = 0.496 — within tolerance of a half.
    expect(double(119, 121)).toBe("Double draw, equal halves");
  });

  it("falls back to centimetres when the split is no named fraction", () => {
    expect(double(100, 37)).toBe("Double draw, left 100 cm, right 37 cm");
    expect(double(90.5, 60)).toBe("Double draw, left 90.5 cm, right 60 cm");
  });

  it("says Double draw alone when the split is missing or partial", () => {
    expect(double(null, null)).toBe("Double draw");
    expect(double(120, null)).toBe("Double draw");
    expect(double(null, 60)).toBe("Double draw");
  });

  it("flags a panel whose draw was never chosen", () => {
    expect(
      meshDrawDescription({ draw: null, split_left_cm: null, split_right_cm: null }),
    ).toBe("Draw not set");
  });
});

describe("buildMeshQuotationDescription", () => {
  it("reproduces the DW-2026-0102 shape the team typed by hand", () => {
    const rooms = [
      room("living", "Living Room", 0),
      room("master", "Master Bedroom", 1),
      room("bed1", "Bedroom 1", 2),
      room("yard", "Service Yard", 3),
    ];
    const panels = [
      panel("living", 0, { label: "Window 1 (smaller window)", draw: "Single Left" }),
      panel("living", 1, {
        label: "Window 2 (bigger window)",
        draw: "Double",
        split_left_cm: 120,
        split_right_cm: 120,
      }),
      panel("master", 0, { draw: "Double", split_left_cm: 120, split_right_cm: 60 }),
      panel("bed1", 0, { draw: "Double", split_left_cm: 60, split_right_cm: 120 }),
      panel("yard", 0, { draw: "Single Left" }),
    ];
    expect(buildMeshQuotationDescription(rooms, panels)).toBe(
      [
        "For the following rooms and configurations,",
        "- Living Room - Window 1 (smaller window): Single draw left",
        "- Living Room - Window 2 (bigger window): Double draw, equal halves",
        "- Master Bedroom: Double draw, left 2/3, right 1/3",
        "- Bedroom 1: Double draw, left 1/3, right 2/3",
        "- Service Yard: Single draw left",
      ].join("\n"),
    );
  });

  it("numbers unnamed panels in a shared room and keeps a lone unnamed panel as the room", () => {
    const text = buildMeshQuotationDescription(
      [room("living", "Living Room", 0), room("yard", "Service Yard", 1)],
      [
        panel("living", 0),
        panel("living", 1, { draw: "Double", split_left_cm: 100, split_right_cm: 37 }),
        panel("yard", 0, { draw: null }),
      ],
    );
    expect(text.split("\n")).toEqual([
      MESH_DESCRIPTION_HEADER,
      "- Living Room - Panel 1: Single draw left",
      "- Living Room - Panel 2: Double draw, left 100 cm, right 37 cm",
      "- Service Yard: Draw not set",
    ]);
  });

  it("names a lone panel when the consultant gave it a name", () => {
    expect(
      buildMeshQuotationDescription(
        [room("bed", "Bedroom 2", 0)],
        [panel("bed", 0, { label: "Bay window" })],
      ),
    ).toBe(`${MESH_DESCRIPTION_HEADER}\n- Bedroom 2 - Bay window: Single draw left`);
  });

  it("orders rooms and panels by position, not by input order", () => {
    const text = buildMeshQuotationDescription(
      [room("b", "Second", 1), room("a", "First", 0)],
      [
        panel("a", 1, { draw: "Single Right" }),
        panel("b", 0),
        panel("a", 0, { draw: "Single Top" }),
      ],
    );
    expect(text.split("\n").slice(1)).toEqual([
      "- First - Panel 1: Single draw top",
      "- First - Panel 2: Single draw right",
      "- Second: Single draw left",
    ]);
  });

  it("keeps names verbatim but on one line each", () => {
    const text = buildMeshQuotationDescription(
      [room("r", "  Living RM ", 0)],
      [panel("r", 0, { label: "window\n2 (TOP)" })],
    );
    expect(text).toBe(`${MESH_DESCRIPTION_HEADER}\n- Living RM - window 2 (TOP): Single draw left`);
  });

  it("skips rooms without panels and returns empty text for an order with none", () => {
    expect(buildMeshQuotationDescription([room("r", "Living", 0)], [])).toBe("");
    expect(buildMeshQuotationDescription([], [])).toBe("");
    expect(
      buildMeshQuotationDescription(
        [room("empty", "Store", 0), room("r", "Living", 1)],
        [panel("r", 0)],
      ),
    ).toBe(`${MESH_DESCRIPTION_HEADER}\n- Living: Single draw left`);
  });

  it("never ends in whitespace and truncates on whole lines within 2000 characters", () => {
    const rooms = Array.from({ length: 60 }, (_, i) =>
      room(`r${i}`, `Room ${i + 1} ${"x".repeat(30)}`, i),
    );
    const panels = rooms.map((r) =>
      panel(r.id, 0, { draw: "Double", split_left_cm: 100, split_right_cm: 37 }),
    );
    const text = buildMeshQuotationDescription(rooms, panels);
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toBe(text.trimEnd());
    const lines = text.split("\n");
    expect(lines[0]).toBe(MESH_DESCRIPTION_HEADER);
    // Every kept line is complete; the overflow rooms are dropped whole.
    for (const line of lines.slice(1)) {
      expect(line).toMatch(/^- Room \d+ x{30}: Double draw, left 100 cm, right 37 cm$/);
    }
    expect(lines.length).toBeLessThan(61);
    // Adding the next room's line would have crossed the limit.
    const nextLine = `- Room ${lines.length} ${"x".repeat(30)}: Double draw, left 100 cm, right 37 cm`;
    expect(text.length + 1 + nextLine.length).toBeGreaterThan(2000);
  });
});

describe("catalogueItemDescription", () => {
  it("keeps a mesh line's existing description when a catalogue item is picked", () => {
    expect(catalogueItemDescription("mesh", "For the following rooms…", "Stock text")).toBe(
      "For the following rooms…",
    );
  });

  it("takes the item's description for an empty mesh line", () => {
    expect(catalogueItemDescription("mesh", "", "Stock text")).toBe("Stock text");
    expect(catalogueItemDescription("mesh", "  \n ", "Stock text")).toBe("Stock text");
  });

  it("leaves curtain lines on the item's description as before", () => {
    expect(catalogueItemDescription("curtain", "Typed text", "Stock text")).toBe("Stock text");
  });
});
