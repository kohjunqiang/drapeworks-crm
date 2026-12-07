import { describe, expect, it } from "vitest";

import { orderCreateSchema, orderDraftSchema, orderEditSchema } from "./order";

const customer = {
  name: "Test Customer",
  salutation: "Mr",
  mobile: "+6581234567",
  email: "",
};
const order = {
  property_type: "HDB",
  development: "",
  site_address: "1 Test Street",
  unit_type: "",
  move_in_date: "",
  price_quoted_cents: 0,
  deposit_cents: 0,
  general_notes: "",
  is_draft: false,
  freight_mode: "air",
  channel: "standard",
  extra_install_cents: 0,
  discount_bps: 0,
  curtain_package_id: "",
  curtain_package_single_layer: "night",
  curtain_package_tier: "essential",
} as const;

function payload(blindSeriesKey?: string) {
  return {
    customer,
    order,
    rooms: [{
      type: "Living Room",
      label: "Living Room",
      position: 0,
      windows: [{
        variant: "blind",
        position: 0,
        label: "",
        blind_type_id: "",
        blind_series_key: blindSeriesKey,
        width_cm: null,
        height_cm: null,
        notes: "",
        side_installation: false,
        no_installation: false,
        addon_ids: [],
      }],
    }],
  };
}

describe("blind series validation", () => {
  it("rejects an incomplete blind group on create and edit schemas", () => {
    for (const schema of [orderCreateSchema, orderEditSchema]) {
      const result = schema.safeParse(payload("roller"));
      expect(result.success).toBe(false);
      expect(result.success ? "" : result.error.issues[0]?.message).toBe(
        "Select a blind or set the Blind Series back to None",
      );
    }
  });

  it("rejects the same incomplete catalogue pair on an explicit draft", () => {
    const result = orderDraftSchema.safeParse(payload("roller"));
    expect(result.success).toBe(false);
  });

  it("accepts None as an explicit incomplete blind state", () => {
    expect(orderEditSchema.safeParse(payload(undefined)).success).toBe(true);
    expect(orderDraftSchema.safeParse(payload(undefined)).success).toBe(true);
  });
});
