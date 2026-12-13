import { describe, expect, it } from "vitest";

import {
  meshDrawIsDouble,
  meshOrderCreateSchema,
  meshOrderDraftSchema,
  meshOrderEditSchema,
  meshPanelSchema,
} from "./mesh";

const UUID = "11111111-1111-4111-8111-111111111111";

const panel = (over: Record<string, unknown> = {}) => ({
  position: 0,
  category_id: UUID,
  colour_id: UUID,
  width_cm: 120,
  height_cm: 150,
  draw: "Single Left",
  ...over,
});

const order = (over: Record<string, unknown> = {}) => ({
  customer: { name: "Tan", mobile: "9123 4567" },
  order: { site_address: "12 Lynwood Grove, Singapore 358172" },
  rooms: [{ type: "Living Room", label: "Living", position: 0, panels: [panel()] }],
  ...over,
});

describe("meshPanelSchema", () => {
  it("accepts a fully specified panel", () => {
    expect(meshPanelSchema.safeParse(panel()).success).toBe(true);
  });

  it("accepts a blank panel — drafts save half-finished", () => {
    const r = meshPanelSchema.safeParse({ position: 0 });
    expect(r.success).toBe(true);
  });

  it("normalises empty-string selects to undefined, not a uuid error", () => {
    const r = meshPanelSchema.safeParse(
      panel({ category_id: "", colour_id: "" }),
    );
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.category_id).toBeUndefined();
      expect(r.data.colour_id).toBeUndefined();
    }
  });

  it("coerces measurement strings from the form to numbers", () => {
    const r = meshPanelSchema.safeParse(
      panel({ width_cm: "120", height_cm: "150" }),
    );
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.width_cm).toBe(120);
      expect(r.data.height_cm).toBe(150);
    }
  });

  it("defaults the mount to the window grille when unstated", () => {
    const r = meshPanelSchema.safeParse(panel());
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.has_window).toBe(true);
  });

  it("accepts a bare opening that fixes to the wall", () => {
    const r = meshPanelSchema.safeParse(panel({ has_window: false }));
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.has_window).toBe(false);
  });

  it("defaults both inset axes to false", () => {
    const r = meshPanelSchema.safeParse(panel());
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.has_inset_horizontal).toBe(false);
      expect(r.data.has_inset_vertical).toBe(false);
    }
  });

  it("accepts each inset axis independently", () => {
    // They constrain different things, so one must not imply the other.
    const h = meshPanelSchema.safeParse(panel({ has_inset_horizontal: true }));
    expect(h.success).toBe(true);
    if (h.success) {
      expect(h.data.has_inset_horizontal).toBe(true);
      expect(h.data.has_inset_vertical).toBe(false);
    }

    const both = meshPanelSchema.safeParse(
      panel({ has_inset_horizontal: true, has_inset_vertical: true }),
    );
    expect(both.success).toBe(true);
    if (both.success) expect(both.data.has_inset_vertical).toBe(true);
  });

  it("defaults opening_type to window and is_l_shape to false for old saved drafts", () => {
    const r = meshPanelSchema.safeParse(panel());
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.opening_type).toBe("window");
      expect(r.data.is_l_shape).toBe(false);
    }
  });

  it("accepts a sliding door and an L shape, and rejects an unknown opening type", () => {
    const r = meshPanelSchema.safeParse(
      panel({ opening_type: "sliding_door", is_l_shape: true }),
    );
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.opening_type).toBe("sliding_door");
      expect(r.data.is_l_shape).toBe(true);
    }
    expect(meshPanelSchema.safeParse(panel({ opening_type: "door" })).success).toBe(false);
  });

  it("accepts dimensions beyond 10 metres", () => {
    expect(meshPanelSchema.safeParse(panel({ width_cm: 1500, height_cm: 1000.01 })).success).toBe(
      true,
    );
  });

  it("accepts all five draw directions and rejects a curtain-only one", () => {
    for (const draw of [
      "Single Left",
      "Single Right",
      "Single Top",
      "Single Bottom",
      "Double",
    ]) {
      expect(meshPanelSchema.safeParse(panel({ draw })).success).toBe(true);
    }
    // "Double Left" is not a mesh draw.
    expect(meshPanelSchema.safeParse(panel({ draw: "Double Left" })).success).toBe(
      false,
    );
  });

  it("does NOT reject a split that fails to sum to the width", () => {
    // Deliberate: a 1 cm discrepancy on site must never block a consultant.
    // The form warns; the schema accepts.
    const r = meshPanelSchema.safeParse(
      panel({ draw: "Double", width_cm: 240, split_left_cm: 60, split_right_cm: 179 }),
    );
    expect(r.success).toBe(true);
  });

  it("accepts fractional leaf widths, as numbers and form strings", () => {
    for (const value of [119.5, 119.25, "119.5", "119.25", "0.01"]) {
      const r = meshPanelSchema.safeParse(
        panel({ draw: "Double", split_left_cm: value, split_right_cm: value }),
      );
      expect(r.success).toBe(true);
      if (r.success) {
        expect(r.data.split_left_cm).toBe(Number(value));
        expect(r.data.split_right_cm).toBe(Number(value));
      }
    }
  });

  it("accepts the reported case: 120 + 119.5 across a 239.5 opening", () => {
    const r = meshPanelSchema.safeParse(
      panel({
        draw: "Double",
        width_cm: 239.5,
        split_left_cm: 120,
        split_right_cm: 119.5,
      }),
    );
    expect(r.success).toBe(true);
  });

  it("accepts a valid decimal split that mismatches the width", () => {
    // Still warning-only — a fractional mismatch is no more blocking than an
    // integer one. 120.1 + 119.2 = 239.3, genuinely short of the 240 width.
    const r = meshPanelSchema.safeParse(
      panel({
        draw: "Double",
        width_cm: 240,
        split_left_cm: 120.1,
        split_right_cm: 119.2,
      }),
    );
    expect(r.success).toBe(true);
  });

  it("normalises blank splits to null, not a validation error", () => {
    const r = meshPanelSchema.safeParse(
      panel({ draw: "Double", split_left_cm: "", split_right_cm: null }),
    );
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.split_left_cm).toBeNull();
      expect(r.data.split_right_cm).toBeNull();
    }
  });

  it("rejects splits past 2 decimals, non-positive, or non-finite", () => {
    for (const value of [119.255, "119.255", 0, -1, NaN, Infinity, "Infinity", "invalid"]) {
      expect(
        meshPanelSchema.safeParse(panel({ split_left_cm: value })).success,
      ).toBe(false);
      expect(
        meshPanelSchema.safeParse(panel({ split_right_cm: value })).success,
      ).toBe(false);
    }
  });

  it("still accepts splits on a non-double draw — nulling is persistence's job", () => {
    // meshPanelValues nulls splits when draw isn't Double; the schema itself
    // has never rejected them, and that stays unchanged.
    const r = meshPanelSchema.safeParse(
      panel({ draw: "Single Left", split_left_cm: 119.5, split_right_cm: 120 }),
    );
    expect(r.success).toBe(true);
  });
});

describe("meshPanelSchema window name", () => {
  it("is optional — an unnamed panel still parses", () => {
    const r = meshPanelSchema.safeParse(panel());
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.label).toBeUndefined();
  });

  it("keeps the name verbatim apart from surrounding spaces", () => {
    const r = meshPanelSchema.safeParse(
      panel({ label: "  Window 1 (smaller window)  " }),
    );
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.label).toBe("Window 1 (smaller window)");
  });

  it("trims a whitespace-only name to empty, which persists as null", () => {
    const r = meshPanelSchema.safeParse(panel({ label: "   " }));
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.label).toBe("");
  });

  it("accepts 200 characters and rejects 201 with a field error on label", () => {
    expect(meshPanelSchema.safeParse(panel({ label: "a".repeat(200) })).success).toBe(true);
    const r = meshPanelSchema.safeParse(panel({ label: "a".repeat(201) }));
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues).toHaveLength(1);
      expect(r.error.issues[0].path).toEqual(["label"]);
      expect(r.error.issues[0].message).toBe(
        "Window name must be 200 characters or fewer",
      );
    }
  });

  it("carries the name through create, edit and draft payloads", () => {
    const named = panel({ label: "Window 2" });
    const rooms = [{ type: "Living Room", label: "Living", position: 0, panels: [named] }];
    const created = meshOrderCreateSchema.parse(order({ rooms }));
    expect(created.rooms[0].panels[0].label).toBe("Window 2");
    const edited = meshOrderEditSchema.parse(order({ rooms }));
    expect(edited.rooms[0].panels[0].label).toBe("Window 2");
    const draft = meshOrderDraftSchema.parse(order({ rooms }));
    expect(draft.rooms[0].panels[0].label).toBe("Window 2");
  });
});

describe("meshDrawIsDouble", () => {
  it("is true only for Double", () => {
    expect(meshDrawIsDouble("Double")).toBe(true);
    expect(meshDrawIsDouble("Single Left")).toBe(false);
    expect(meshDrawIsDouble(undefined)).toBe(false);
  });
});

describe("meshOrderCreateSchema", () => {
  it("accepts a minimal complete order", () => {
    expect(meshOrderCreateSchema.safeParse(order()).success).toBe(true);
  });

  it("carries a valid template room id used to copy photos", () => {
    const input = order();
    input.rooms[0] = { ...input.rooms[0], template_room_id: UUID } as typeof input.rooms[0];
    const parsed = meshOrderCreateSchema.parse(input);
    expect(parsed.rooms[0].template_room_id).toBe(UUID);
  });

  it("rejects a malformed template room id", () => {
    const input = order();
    input.rooms[0] = { ...input.rooms[0], template_room_id: "not-a-uuid" } as typeof input.rooms[0];
    expect(meshOrderCreateSchema.safeParse(input).success).toBe(false);
  });

  it("defaults mesh freight to sea without changing the shared curtain default", () => {
    const input = order();
    delete (input.order as { freight_mode?: string }).freight_mode;
    const parsed = meshOrderCreateSchema.parse(input);
    expect(parsed.order.freight_mode).toBe("sea");
  });

  it("requires at least one room", () => {
    expect(meshOrderCreateSchema.safeParse(order({ rooms: [] })).success).toBe(
      false,
    );
  });

  it("requires at least one panel per room", () => {
    const r = meshOrderCreateSchema.safeParse(
      order({
        rooms: [{ type: "Bedroom", label: "Bed 1", position: 0, panels: [] }],
      }),
    );
    expect(r.success).toBe(false);
  });

  it("rejects a malformed customer mobile", () => {
    const r = meshOrderCreateSchema.safeParse(
      order({ customer: { name: "Tan", mobile: "12345" } }),
    );
    expect(r.success).toBe(false);
  });

  it("accepts an international customer mobile on create and edit", () => {
    const foreign = order({ customer: { name: "Tan", mobile: "+60 12 345 6789" } });
    expect(meshOrderCreateSchema.safeParse(foreign).success).toBe(true);
    expect(meshOrderEditSchema.safeParse(foreign).success).toBe(true);
  });

  it("requires the installation address before creating an order", () => {
    const r = meshOrderCreateSchema.safeParse(
      order({ order: { site_address: "" } }),
    );
    expect(r.success).toBe(false);
  });

  it("has no product_line field — it cannot be set through the schema", () => {
    const r = meshOrderCreateSchema.safeParse({
      ...order(),
      order: {
        site_address: "12 Lynwood Grove, Singapore 358172",
        product_line: "curtain",
      },
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect("product_line" in r.data.order).toBe(false);
    }
  });
});

describe("meshOrderEditSchema", () => {
  it("requires the installation address once the order is submitted", () => {
    const r = meshOrderEditSchema.safeParse(
      order({ order: { site_address: "", is_draft: false } }),
    );
    expect(r.success).toBe(false);
    if (!r.success) {
      const issue = r.error.issues.find(
        (i) => i.message === "Installation address is required",
      );
      expect(issue?.path).toEqual(["order", "site_address"]);
    }
  });

  it("still saves a draft with a blank address", () => {
    expect(
      meshOrderEditSchema.safeParse(
        order({ order: { site_address: "", is_draft: true } }),
      ).success,
    ).toBe(true);
  });
});

describe("meshOrderDraftSchema", () => {
  it("accepts a draft with only a customer name and no rooms", () => {
    const r = meshOrderDraftSchema.safeParse({
      customer: { name: "Tan" },
      order: {},
      rooms: [],
    });
    expect(r.success).toBe(true);
  });

  it("still requires a customer name", () => {
    const r = meshOrderDraftSchema.safeParse({
      customer: { name: "" },
      order: {},
      rooms: [],
    });
    expect(r.success).toBe(false);
  });
});

it.each([120, 120.2, 120.25, "120.25", "0.01", 1000, 1000.01, 1500])("preserves two-decimal dimensions: %s", (value) => {
  const result = meshPanelSchema.parse(panel({ width_cm: value, height_cm: value }));
  expect(result.width_cm).toBe(Number(value));
  expect(result.height_cm).toBe(Number(value));
});
it.each([120.255, "120.255", 0, -1, NaN, Infinity, "Infinity", "invalid"])("rejects invalid dimensions: %s", (value) => {
  expect(meshPanelSchema.safeParse(panel({ width_cm: value })).success).toBe(false);
  expect(meshPanelSchema.safeParse(panel({ height_cm: value })).success).toBe(false);
});
