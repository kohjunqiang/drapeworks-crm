import { describe, expect, it } from "vitest";

import { calculatorDefaults, newCalculatorWindow, type CalculatorRoom } from "@/lib/validation/pricing-calculator";
import { attachEstimateSchema, boundedPricingCalculatorSchema, listAttachableAppointmentsSchema } from "./appointment-estimate";

function room(id: string, windowCount = 1): CalculatorRoom {
  return {
    id,
    label: "Room",
    windows: Array.from({ length: windowCount }, (_, index) => newCalculatorWindow(`${id}-window-${index}`)),
  };
}

const boundedBaseline = {
  ...calculatorDefaults,
  rooms: [room("room-1")],
};

describe("appointment estimate input bounds", () => {
  it("accepts a worksheet inside the resource bounds", () => {
    expect(boundedPricingCalculatorSchema.safeParse(boundedBaseline).success).toBe(true);
  });

  it("rejects more than 40 rooms", () => {
    expect(boundedPricingCalculatorSchema.safeParse({
      ...boundedBaseline,
      rooms: Array.from({ length: 41 }, (_, index) => room(`room-${index}`)),
    }).success).toBe(false);
  });

  it("rejects more than 10 windows in a room", () => {
    expect(boundedPricingCalculatorSchema.safeParse({
      ...boundedBaseline,
      rooms: [room("room-1", 11)],
    }).success).toBe(false);
  });

  it("rejects strings longer than 200 characters", () => {
    expect(boundedPricingCalculatorSchema.safeParse({
      ...boundedBaseline,
      rooms: [{ ...room("room-1"), label: "x".repeat(201) }],
    }).success).toBe(false);
  });

  it("bounds the manual override and appointment-picker query", () => {
    const attachmentInput = {
      appointmentId: "550e8400-e29b-41d4-a716-446655440000",
      values: boundedBaseline,
      override: null,
      expectedCalculatedCents: 1,
      expectedNetCostCents: 0,
      expectedRevision: null,
    };
    expect(attachEstimateSchema.safeParse({ ...attachmentInput, override: "x".repeat(201) }).success).toBe(false);
    expect(listAttachableAppointmentsSchema.safeParse({ query: "x".repeat(81) }).success).toBe(false);
    expect(listAttachableAppointmentsSchema.safeParse({ query: `${" ".repeat(77)}room` }).success).toBe(false);
  });
});
