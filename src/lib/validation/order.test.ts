import { describe, expect, it } from "vitest";

import {
  orderCreateSchema,
  orderDraftSchema,
  orderEditSchema,
  windowSchema,
} from "./order";

const UUID = "550e8400-e29b-41d4-a716-446655440000";

describe("windowSchema — curtain type ids (option A)", () => {
  it("accepts a regular window with day/night curtain type ids", () => {
    const parsed = windowSchema.parse({
      variant: "regular",
      position: 0,
      day_curtain_type_id: UUID,
      night_curtain_type_id: UUID,
    });
    expect(parsed).toMatchObject({
      variant: "regular",
      day_curtain_type_id: UUID,
      night_curtain_type_id: UUID,
    });
  });

  it("rejects the retired toilet variant — a toilet window is a blind", () => {
    const r = windowSchema.safeParse({
      variant: "toilet",
      position: 0,
      curtain_type_id: UUID,
    });
    expect(r.success).toBe(false);
  });

  it("carries addon_ids on either variant, defaulting to none", () => {
    expect(
      windowSchema.parse({ variant: "regular", position: 0, addon_ids: [UUID] }),
    ).toMatchObject({ addon_ids: [UUID] });
    expect(
      windowSchema.parse({ variant: "blind", position: 0, addon_ids: [UUID] }),
    ).toMatchObject({ addon_ids: [UUID] });
    expect(
      windowSchema.parse({ variant: "blind", position: 0 }).addon_ids,
    ).toEqual([]);
  });

  it("accepts each saved curtain drop on a regular window", () => {
    for (const preference of [
      "default",
      "touch",
      "sweep",
      "more_sweep",
      "cover_track",
    ]) {
      const parsed = windowSchema.parse({
        variant: "regular",
        position: 0,
        curtain_height_preference: preference,
      });
      expect(parsed).toMatchObject({ curtain_height_preference: preference });
    }
  });

  it("rejects a curtain drop outside the enum", () => {
    const r = windowSchema.safeParse({
      variant: "regular",
      position: 0,
      curtain_height_preference: "puddle",
    });
    expect(r.success).toBe(false);
  });

  it("normalises an empty string, absent key and explicit null to the legacy null", () => {
    for (const curtain_height_preference of ["", undefined, null]) {
      const parsed = windowSchema.parse({
        variant: "regular",
        position: 0,
        curtain_height_preference,
      });
      expect(parsed).toMatchObject({ curtain_height_preference: null });
    }
  });

  it("drops the field on a blind window — the blind schema carries no drop", () => {
    const parsed = windowSchema.parse({
      variant: "blind",
      position: 0,
      curtain_height_preference: "touch",
    });
    expect(parsed).not.toHaveProperty("curtain_height_preference");
  });

  it("preserves the drop through the relaxed draft window schema", () => {
    const parsed = orderDraftSchema.parse({
      customer: { name: "A" },
      order: {},
      rooms: [
        {
          type: "Living Room",
          label: "Living",
          position: 0,
          windows: [
            {
              variant: "regular",
              position: 0,
              curtain_height_preference: "more_sweep",
            },
          ],
        },
      ],
    });
    expect(parsed.rooms[0].windows[0]).toMatchObject({
      curtain_height_preference: "more_sweep",
    });
  });

  it("treats an empty-string select value as no selection", () => {
    const parsed = windowSchema.parse({
      variant: "regular",
      position: 0,
      day_curtain_type_id: "",
      night_curtain_type_id: "",
    });
    expect(parsed).toMatchObject({
      day_curtain_type_id: undefined,
      night_curtain_type_id: undefined,
    });
  });

  it("is valid when no curtain type is selected at all", () => {
    expect(() =>
      windowSchema.parse({ variant: "regular", position: 0 }),
    ).not.toThrow();
  });

  it("rejects a malformed curtain type id", () => {
    expect(() =>
      windowSchema.parse({
        variant: "regular",
        position: 0,
        day_curtain_type_id: "not-a-uuid",
      }),
    ).toThrow();
  });

  it("rejects a malformed add-on id", () => {
    expect(() =>
      windowSchema.parse({
        variant: "blind",
        position: 0,
        addon_ids: ["not-a-uuid"],
      }),
    ).toThrow();
  });
});

const BLIND = "550e8400-e29b-41d4-a716-446655440003";

describe("windowSchema — blind windows", () => {
  it("accepts a blind window with a control side", () => {
    const parsed = windowSchema.parse({
      variant: "blind",
      position: 0,
      blind_type_id: BLIND,
      draw: "Single Left",
    });
    expect(parsed).toMatchObject({
      variant: "blind",
      blind_type_id: BLIND,
      draw: "Single Left",
    });
  });

  it("strips curtain fields from a blind window — never both", () => {
    // The union member has no day/night/curtain keys at all, so Zod drops them
    // rather than carrying a window that is a curtain and a blind at once.
    const parsed = windowSchema.parse({
      variant: "blind",
      position: 0,
      blind_type_id: BLIND,
      day_curtain_type_id: UUID,
      night_curtain_type_id: UUID,
      combo_id: UUID,
    });
    expect(parsed).not.toHaveProperty("day_curtain_type_id");
    expect(parsed).not.toHaveProperty("night_curtain_type_id");
    expect(parsed).not.toHaveProperty("combo_id");
    // addon_ids IS carried on a blind — Phase 14 gave blinds add-ons. Scope is
    // what keeps a curtain add-on off one, and that lives in the resolver.
    expect(parsed).toHaveProperty("addon_ids");
  });

  it("rejects Double as a control side — a blind has no two leaves", () => {
    expect(() =>
      windowSchema.parse({
        variant: "blind",
        position: 0,
        blind_type_id: BLIND,
        draw: "Double",
      }),
    ).toThrow();
  });

  it("still accepts Double on a curtain window", () => {
    expect(() =>
      windowSchema.parse({ variant: "regular", position: 0, draw: "Double" }),
    ).not.toThrow();
  });

  it("is valid when no blind is selected yet", () => {
    expect(() =>
      windowSchema.parse({ variant: "blind", position: 0 }),
    ).not.toThrow();
  });

  it("rejects a malformed blind type id", () => {
    expect(() =>
      windowSchema.parse({
        variant: "blind",
        position: 0,
        blind_type_id: "not-a-uuid",
      }),
    ).toThrow();
  });
});

describe("windowSchema — unequal double draw", () => {
  it("accepts left and right widths that add up to the total", () => {
    const parsed = windowSchema.parse({
      variant: "regular",
      position: 0,
      draw: "Double",
      width_cm: 300,
      split_left_cm: 120,
      split_right_cm: 180,
    });
    expect(parsed).toMatchObject({ split_left_cm: 120, split_right_cm: 180 });
  });

  it("keeps an ordinary Double draw valid with no explicit split", () => {
    expect(
      windowSchema.safeParse({
        variant: "regular",
        position: 0,
        draw: "Double",
        width_cm: 300,
      }).success,
    ).toBe(true);
  });

  it.each([
    { split_left_cm: 120 },
    { split_right_cm: 180 },
    { split_left_cm: 120, split_right_cm: 170 },
  ])("rejects an incomplete or mismatched split: %j", (split) => {
    expect(
      windowSchema.safeParse({
        variant: "regular",
        position: 0,
        draw: "Double",
        width_cm: 300,
        ...split,
      }).success,
    ).toBe(false);
  });

  it("does not strand a user when switching from Double to a single draw", () => {
    expect(
      windowSchema.safeParse({
        variant: "regular",
        position: 0,
        draw: "Single Left",
        width_cm: 300,
        split_left_cm: 120,
        split_right_cm: 180,
      }).success,
    ).toBe(true);
  });
});

const APPOINTMENT = "550e8400-e29b-41d4-a716-446655440009";

const MINIMAL_ORDER = {
  customer: { name: "Tan Wei Ming", mobile: "9123 4567" },
  order: { site_address: "12 Lynwood Grove, Singapore 358172" },
  rooms: [
    {
      type: "Living Room",
      label: "Living Room",
      position: 0,
      windows: [{ variant: "regular", position: 0 }],
    },
  ],
};

describe("customer mobile", () => {
  const withMobile = (mobile: string) => ({
    ...MINIMAL_ORDER,
    customer: { ...MINIMAL_ORDER.customer, mobile },
  });

  it.each([
    "9123 4567",
    "81234567",
    "6562 3456",
    "+65 9123 4567",
    "+6591234567",
  ])("accepts Singapore number %s on create", (mobile) => {
    expect(orderCreateSchema.safeParse(withMobile(mobile)).success).toBe(true);
  });

  it.each([
    "+60 12 345 6789",
    "+61 412 345 678",
    "+1 (555) 123-4567",
    "+442079460958",
    "+852 6123 4567",
  ])("accepts international number %s on create", (mobile) => {
    expect(orderCreateSchema.safeParse(withMobile(mobile)).success).toBe(true);
  });

  it("strips formatting before storing the international number", () => {
    const parsed = orderCreateSchema.parse(withMobile("+60 12-345 6789"));
    expect(parsed.customer.mobile).toBe("+60123456789");
  });

  it("accepts an international number on edit", () => {
    expect(
      orderEditSchema.safeParse(withMobile("+60 12 345 6789")).success,
    ).toBe(true);
  });

  it.each([
    "12345",
    "12345678",
    "60123456789",
    "abc",
    "+",
    "+0 1234567",
    "+1234567890123456",
  ])("rejects malformed number %s", (mobile) => {
    expect(orderCreateSchema.safeParse(withMobile(mobile)).success).toBe(false);
  });

  it("still requires the field — an empty string is not a number", () => {
    expect(orderCreateSchema.safeParse(withMobile("")).success).toBe(false);
  });
});

// Phase 15 — a consultation started from a booked appointment carries that
// appointment's id so the write path can reuse its customer instead of
// inserting a second row for the same person.
describe("orderCreateSchema / orderDraftSchema — appointment_id", () => {
  it("carries a valid template room id used to copy photos", () => {
    const parsed = orderCreateSchema.parse({
      ...MINIMAL_ORDER,
      rooms: [{ ...MINIMAL_ORDER.rooms[0], template_room_id: UUID }],
    });
    expect(parsed.rooms[0].template_room_id).toBe(UUID);
  });

  it("rejects a malformed template room id", () => {
    const parsed = orderCreateSchema.safeParse({
      ...MINIMAL_ORDER,
      rooms: [{ ...MINIMAL_ORDER.rooms[0], template_room_id: "not-a-uuid" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("requires the installation address before creating an order", () => {
    expect(
      orderCreateSchema.safeParse({
        ...MINIMAL_ORDER,
        order: { ...MINIMAL_ORDER.order, site_address: "" },
      }).success,
    ).toBe(false);
  });

  it("carries an appointment id through a create", () => {
    const parsed = orderCreateSchema.parse({
      ...MINIMAL_ORDER,
      appointment_id: APPOINTMENT,
    });
    expect(parsed.appointment_id).toBe(APPOINTMENT);
  });

  it("is optional — a walk-in consultation has no appointment", () => {
    const parsed = orderCreateSchema.parse(MINIMAL_ORDER);
    expect(parsed.appointment_id).toBeUndefined();
  });

  it("rejects a malformed appointment id", () => {
    const r = orderCreateSchema.safeParse({
      ...MINIMAL_ORDER,
      appointment_id: "not-a-uuid",
    });
    expect(r.success).toBe(false);
  });

  it("carries it through a draft save too", () => {
    const parsed = orderDraftSchema.parse({
      customer: { name: "Tan Wei Ming" },
      order: {},
      rooms: [],
      appointment_id: APPOINTMENT,
    });
    expect(parsed.appointment_id).toBe(APPOINTMENT);
  });
});

describe("orderCreateSchema / orderDraftSchema — lead_id", () => {
  it("carries a direct Attend Appointment lead link", () => {
    const parsed = orderCreateSchema.parse({ ...MINIMAL_ORDER, lead_id: APPOINTMENT });
    expect(parsed.lead_id).toBe(APPOINTMENT);
  });

  it("rejects a free-text lead status or identifier", () => {
    expect(orderCreateSchema.safeParse({ ...MINIMAL_ORDER, lead_id: "Attend Appointment" }).success).toBe(false);
  });

  it("carries the lead link through a draft", () => {
    const parsed = orderDraftSchema.parse({ customer: { name: "Tan Wei Ming" }, order: {}, rooms: [], lead_id: APPOINTMENT });
    expect(parsed.lead_id).toBe(APPOINTMENT);
  });
});

describe("orderEditSchema — installation address", () => {
  const editOrder = (order: Record<string, unknown>) => ({
    ...MINIMAL_ORDER,
    order: { ...MINIMAL_ORDER.order, ...order },
  });

  it("rejects a blank address once the order is submitted", () => {
    const r = orderEditSchema.safeParse(
      editOrder({ site_address: "", is_draft: false }),
    );
    expect(r.success).toBe(false);
    if (!r.success) {
      const issue = r.error.issues.find(
        (i) => i.message === "Installation address is required",
      );
      expect(issue?.path).toEqual(["order", "site_address"]);
    }
  });

  it("rejects a whitespace-only address on submit", () => {
    expect(
      orderEditSchema.safeParse(editOrder({ site_address: "   " })).success,
    ).toBe(false);
  });

  it("still saves a draft with a blank address", () => {
    expect(
      orderEditSchema.safeParse(
        editOrder({ site_address: "", is_draft: true }),
      ).success,
    ).toBe(true);
  });

  it("accepts a submitted order once the address is filled", () => {
    expect(
      orderEditSchema.safeParse(editOrder({ is_draft: false })).success,
    ).toBe(true);
  });
});

describe("orderCreateSchema / orderDraftSchema — customer_id", () => {
  it("accepts an existing customer id for a repeat quote", () => {
    const customerId = crypto.randomUUID();
    expect(orderCreateSchema.parse({ ...MINIMAL_ORDER, customer_id: customerId }).customer_id)
      .toBe(customerId);
    expect(orderDraftSchema.parse({
      customer: { name: "Tan Wei Ming" },
      order: {},
      rooms: [],
      customer_id: customerId,
    }).customer_id).toBe(customerId);
  });
});

describe("windowSchema — no_installation", () => {
  it("round-trips true and false on both variants", () => {
    for (const variant of ["regular", "blind"] as const) {
      for (const flag of [true, false]) {
        expect(
          windowSchema.parse({ variant, position: 0, no_installation: flag })
            .no_installation,
        ).toBe(flag);
      }
    }
  });

  it("defaults to installed when the field is omitted (legacy rows)", () => {
    expect(
      windowSchema.parse({ variant: "regular", position: 0 }).no_installation,
    ).toBe(false);
    expect(
      windowSchema.parse({ variant: "blind", position: 0 }).no_installation,
    ).toBe(false);
  });

  it("rejects a string boolean — the flag is a real boolean, not a checkbox value", () => {
    for (const variant of ["regular", "blind"]) {
      expect(
        windowSchema.safeParse({
          variant,
          position: 0,
          no_installation: "true",
        }).success,
      ).toBe(false);
    }
  });

  it("carries through create, edit and draft parses", () => {
    const window = { variant: "blind" as const, position: 0, no_installation: true };
    const room = { ...MINIMAL_ORDER.rooms[0], windows: [window] };
    expect(
      orderCreateSchema.parse({ ...MINIMAL_ORDER, rooms: [room] })
        .rooms[0].windows[0].no_installation,
    ).toBe(true);
    expect(
      orderEditSchema.parse({ ...MINIMAL_ORDER, rooms: [room] })
        .rooms[0].windows[0].no_installation,
    ).toBe(true);
    expect(
      orderDraftSchema.parse({
        customer: { name: "Tan Wei Ming" },
        order: {},
        rooms: [room],
      }).rooms[0].windows[0].no_installation,
    ).toBe(true);
  });
});

it.each([1000, 1001, 1500])("accepts whole-centimetre order dimensions above 10 metres: %s", (dimension) => {
  for (const variant of ["regular", "blind"]) {
    const parsed = windowSchema.parse({ variant, position: 0, width_cm: String(dimension), height_cm: dimension, split_left_cm: dimension, split_right_cm: dimension });
    expect(parsed).toMatchObject({ width_cm: dimension, height_cm: dimension });
    if (variant === "regular") expect(parsed).toMatchObject({ split_left_cm: dimension, split_right_cm: dimension });
  }
});
it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid numeric order measurements: %s", (dimension) => {
  expect(windowSchema.safeParse({ variant: "regular", position: 0, width_cm: dimension }).success).toBe(false);
});

const SERIES_ID = "550e8400-e29b-41d4-a716-4466554400aa";

describe("series-first pickers — a chosen series requires its curtain", () => {
  it("rejects a series with no fabric, on the product field", () => {
    const r = windowSchema.safeParse({
      variant: "regular",
      position: 0,
      day_series_id: SERIES_ID,
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      const issue = r.error.issues.find((i) =>
        i.message.includes("Day Series"),
      );
      expect(issue?.path).toEqual(["day_curtain_type_id"]);
    }
  });

  it("accepts a series once its fabric is picked", () => {
    const parsed = windowSchema.parse({
      variant: "regular",
      position: 0,
      day_series_id: SERIES_ID,
      day_curtain_type_id: UUID,
      night_series_id: SERIES_ID,
      night_curtain_type_id: UUID,
    });
    expect(parsed).toMatchObject({
      day_series_id: SERIES_ID,
      night_series_id: SERIES_ID,
    });
  });

  it("normalises an empty-string series to no selection — the None option", () => {
    const parsed = windowSchema.parse({
      variant: "regular",
      position: 0,
      day_series_id: "",
      night_series_id: "",
    });
    expect(parsed).toMatchObject({
      day_series_id: undefined,
      night_series_id: undefined,
    });
  });

  it("blocks the relaxed draft save too — incomplete layers stay browser-only", () => {
    const r = orderDraftSchema.safeParse({
      customer: { name: "Tan Wei Ming" },
      order: {},
      rooms: [
        {
          type: "Living Room",
          label: "Living",
          position: 0,
          windows: [
            { variant: "regular", position: 0, night_series_id: SERIES_ID },
          ],
        },
      ],
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      const issue = r.error.issues.find((i) =>
        i.message.includes("Night Series"),
      );
      expect(issue?.path).toEqual([
        "rooms",
        0,
        "windows",
        0,
        "night_curtain_type_id",
      ]);
    }
  });

  it("blocks the edit schema identically", () => {
    const r = orderEditSchema.safeParse({
      ...MINIMAL_ORDER,
      order: { ...MINIMAL_ORDER.order, is_draft: true, site_address: "" },
      rooms: [
        {
          ...MINIMAL_ORDER.rooms[0],
          windows: [
            { variant: "regular", position: 0, day_series_id: SERIES_ID },
          ],
        },
      ],
    });
    expect(r.success).toBe(false);
  });

  it("ignores series fields on a blind window — they are stripped by the union", () => {
    const parsed = windowSchema.parse({
      variant: "blind",
      position: 0,
      day_series_id: SERIES_ID,
    });
    expect(parsed).not.toHaveProperty("day_series_id");
  });
});
