import { describe, expect, it } from "vitest";

import { meshMountSurface, meshPanelValues } from "./mesh-panel-values";

const unset = {
  top_track_install: null, bottom_track_install: null,
  top_track_concrete: null, bottom_track_concrete: null,
  has_support_frame: null, frame_top_install: null,
  frame_bottom_install: null, frame_side_install: null,
  track_width: null, door_base: null, is_inverted: null, blind_code: null,
};

const air = {
  drill_holes: true, allows_support_frame: true, allows_track_choice: false,
  allows_door_choice: false, allows_invert: false, po_requires_blind_choice: false,
};
const max = {
  ...air, drill_holes: false, allows_support_frame: false, allows_door_choice: true,
};
const combo = {
  ...max, allows_track_choice: true, allows_invert: true, po_requires_blind_choice: true,
};
const tracks = {
  top_track_install: "upward", bottom_track_install: "downward",
  top_track_concrete: false, bottom_track_concrete: true,
} as const;
const frame = {
  has_support_frame: true, frame_top_install: "front",
  frame_bottom_install: "downward", frame_side_install: "outward",
} as const;
const choices = {
  track_width: "wide", door_base: "double", is_inverted: false, blind_code: "NF-0107",
} as const;
const stale = { ...tracks, ...frame, ...choices };

describe("meshPanelValues installation details", () => {
  it("clears stale choices when switching to MaxGuard or a legacy order", () => {
    expect(meshPanelValues(stale, 0, max)).toMatchObject({ ...unset, door_base: "double" });
    expect(meshPanelValues(stale, 0, null)).toMatchObject(unset);
  });

  it("keeps only applicable inputs for each product, including explicit false", () => {
    expect(meshPanelValues(stale, 0, air)).toMatchObject({ ...unset, ...tracks, ...frame });
    expect(meshPanelValues(stale, 0, { ...air, allows_support_frame: false }))
      .toMatchObject({ ...unset, ...tracks });
    expect(meshPanelValues(stale, 0, combo)).toMatchObject({ ...unset, ...choices });
  });

  it.each([false, null, undefined])("nulls frame directions for support frame %s", (value) => {
    expect(meshPanelValues({ ...stale, has_support_frame: value }, 0, air))
      .toMatchObject({ ...unset, ...tracks, has_support_frame: value ?? null });
  });

  it("never defaults an unanswered choice", () => {
    expect(meshPanelValues({}, 0, air)).toMatchObject(unset);
    expect(meshPanelValues({}, 0, combo)).toMatchObject(unset);
  });
});

describe("meshPanelValues", () => {
  it("maps every column and preserves the position", () => {
    const v = meshPanelValues(
      {
        label: "Window 1 (smaller window)",
        category_id: "cat",
        colour_id: "col",
        width_cm: 240,
        height_cm: 150,
        has_window: false,
        has_inset_horizontal: true,
        has_inset_vertical: false,
        draw: "Single Left",
        notes: "bare opening",
      },
      3,
    );
    expect(v).toEqual({
      ...unset,
      position: 3,
      label: "Window 1 (smaller window)",
      category_id: "cat",
      colour_id: "col",
      width_cm: 240,
      height_cm: 150,
      has_window: false,
      has_inset_horizontal: true,
      has_inset_vertical: false,
      draw: "Single Left",
      split_left_cm: null,
      split_right_cm: null,
      opening_type: "window",
      is_l_shape: false,
      draw_rules_exempt: false,
      notes: "bare opening",
    });
  });

  it("persists a sliding door, an L shape and a grandfather exemption", () => {
    expect(
      meshPanelValues(
        {
          opening_type: "sliding_door",
          is_l_shape: true,
          draw_rules_exempt: true,
        },
        0,
      ),
    ).toMatchObject({
      opening_type: "sliding_door",
      is_l_shape: true,
      draw_rules_exempt: true,
    });
  });

  it("keeps the split for a double draw", () => {
    const v = meshPanelValues(
      {
        category_id: "cat",
        width_cm: 240,
        draw: "Double",
        split_left_cm: 60,
        split_right_cm: 180,
      },
      0,
    );
    expect(v.split_left_cm).toBe(60);
    expect(v.split_right_cm).toBe(180);
  });

  it("keeps a split that does not sum to the width", () => {
    // A 1 cm discrepancy on site must never be silently corrected — the
    // factory reads exactly what was measured.
    const v = meshPanelValues(
      {
        width_cm: 240,
        draw: "Double",
        split_left_cm: 60,
        split_right_cm: 179,
      },
      0,
    );
    expect(v.split_left_cm).toBe(60);
    expect(v.split_right_cm).toBe(179);
  });

  it("NULLS the split for every single draw, even if values were submitted", () => {
    // The form hides these fields, but the form is not the only writer. Stale
    // values from a draw the consultant changed their mind about must not
    // survive on the row.
    for (const draw of [
      "Single Left",
      "Single Right",
      "Single Top",
      "Single Bottom",
    ] as const) {
      const v = meshPanelValues(
        { draw, split_left_cm: 60, split_right_cm: 180 },
        0,
      );
      expect(v.split_left_cm, draw).toBeNull();
      expect(v.split_right_cm, draw).toBeNull();
    }
  });

  it("nulls the split when no draw is chosen at all", () => {
    const v = meshPanelValues({ split_left_cm: 60, split_right_cm: 180 }, 0);
    expect(v.draw).toBeNull();
    expect(v.split_left_cm).toBeNull();
    expect(v.split_right_cm).toBeNull();
  });

  it("maps a blank draft panel to nulls, but defaults the two flags", () => {
    // The booleans are the non-null columns: neither a mount surface nor an
    // inset has a meaningful "unset". Their defaults are the normal window
    // installation, and no inset.
    expect(meshPanelValues({}, 0)).toEqual({
      ...unset,
      position: 0,
      label: null,
      category_id: null,
      colour_id: null,
      width_cm: null,
      height_cm: null,
      has_window: true,
      has_inset_horizontal: false,
      has_inset_vertical: false,
      draw: null,
      split_left_cm: null,
      split_right_cm: null,
      opening_type: "window",
      is_l_shape: false,
      draw_rules_exempt: false,
      notes: null,
    });
  });

  it("normalises an empty notes string to null", () => {
    expect(meshPanelValues({ notes: "" }, 0).notes).toBeNull();
  });

  it("stores the window name verbatim, and a blank one as null", () => {
    // Case and punctuation are the consultant's — only surrounding spaces go.
    expect(
      meshPanelValues({ label: "  living RM window 2 (bigger)  " }, 0).label,
    ).toBe("living RM window 2 (bigger)");
    expect(meshPanelValues({ label: "" }, 0).label).toBeNull();
    expect(meshPanelValues({ label: "   " }, 0).label).toBeNull();
    expect(meshPanelValues({ label: null }, 0).label).toBeNull();
  });
});

describe("meshMountSurface", () => {
  it("names what the frame is screwed to", () => {
    expect(meshMountSurface(true)).toBe("Window grille");
    expect(meshMountSurface(false)).toBe("Wall");
  });
});
