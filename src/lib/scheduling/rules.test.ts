import { describe, expect, it } from "vitest";

import { defaults, estimate, fits, offer, shippingMinimum, type Slot } from "./rules";

type InstallationWindow = Parameters<typeof estimate>[0][number];

function window(values: Partial<InstallationWindow> = {}): InstallationWindow {
  return {
    no_installation: false,
    blind_type_id: null,
    track_only: false,
    track_kind: null,
    day_track_required: false,
    night_track_required: false,
    day_curtain_type_id: null,
    night_curtain_type_id: null,
    ...values,
  };
}

describe("estimate", () => {
  it("counts each opening once and combines blinds, curtains, track-only jobs and mesh", () => {
    const result = estimate([
      window({ blind_type_id: "blind" }),
      window({ day_curtain_type_id: "day", day_track_required: true }),
      window({ day_curtain_type_id: "day", night_curtain_type_id: "night" }),
      window({ track_only: true, track_kind: "single" }),
      window({ track_only: true, track_kind: "double" }),
      window({ blind_type_id: "excluded", no_installation: true }),
    ], 2);

    expect(result).toEqual({
      minutes: 330,
      route: "crew",
      summary: "1 blind · 1 double curtain · 1 single curtain · 1 double track · 1 single track · 2 mesh panels",
    });
  });

  it("shows that the booked job includes two double curtains and one single curtain", () => {
    const double = window({ day_curtain_type_id: "day", night_curtain_type_id: "night", day_track_required: true });
    const single = window({ night_curtain_type_id: "night", night_track_required: true });

    expect(estimate([double, single, double], 0)).toEqual({
      minutes: 135,
      route: "crew",
      summary: "2 double curtains · 1 single curtain",
    });
  });

  it("applies each configured rate independently and excludes opt-out openings", () => {
    const rates = {
      blindMinutes: 15,
      singleMinutes: 30,
      doubleMinutes: 60,
      meshMinutes: 90,
      trackOnlyMinutes: 120,
    };
    const blind = window({ blind_type_id: "blind" });
    const single = window({ night_curtain_type_id: "night" });
    const double = window({ day_curtain_type_id: "day", night_curtain_type_id: "night" });
    const track = window({ track_only: true, track_kind: "double" });

    expect(estimate([blind, blind, single, double, track, { ...track, no_installation: true }], 3, rates))
      .toEqual({
        minutes: 510,
        route: "crew",
        summary: "2 blinds · 1 double curtain · 1 single curtain · 1 double track · 3 mesh panels",
      });
  });

  it("assigns existing-track hanging to Jason and mixed work to the crew", () => {
    const hanging = window({
      night_curtain_type_id: "night",
      day_track_required: true,
    });
    expect(estimate([hanging], 0)).toMatchObject({ minutes: 45, route: "jason" });
    expect(estimate([hanging], 1)).toMatchObject({ minutes: 105, route: "crew" });
    expect(estimate([hanging, window({ blind_type_id: "blind" })], 0)).toMatchObject({
      minutes: 75,
      route: "crew",
    });
    expect(estimate([{ ...hanging, night_track_required: true }], 0)).toMatchObject({
      minutes: 45,
      route: "crew",
    });
  });

  it("keeps opt-out and empty windows out of the scheduling routes", () => {
    expect(
      estimate([
        window(),
        window({ track_only: true, track_kind: "double", no_installation: true }),
        window({ day_curtain_type_id: "day", no_installation: true }),
      ], 0),
    ).toMatchObject({ minutes: 0, route: "none" });
  });
});

describe("fits", () => {
  const am: Slot = { date: "2026-12-17", session: "am" };
  const pm: Slot = { date: am.date, session: "pm" };

  it("permits only one appointment per session and limits the afternoon", () => {
    expect(fits(pm, 120, [], defaults)).toBe(true);
    expect(fits(pm, 121, [], defaults)).toBe(false);
    expect(fits(pm, 60, [], { ...defaults, afternoonMaxMinutes: 45 })).toBe(false);
    expect(fits(am, 180, [], defaults)).toBe(true);
    expect(fits(am, 45, [{ ...am, minutes: 30 }], defaults)).toBe(false);
    expect(fits(pm, 45, [{ ...pm, minutes: 30 }], defaults)).toBe(false);
    expect(fits(pm, 0, [], defaults)).toBe(false);
    expect(fits(am, 45, [{ ...am, date: "2026-12-18", minutes: 30 }], defaults)).toBe(true);
  });

  it("applies the buffer in either booking order and permits an exact boundary", () => {
    expect(fits(pm, 120, [{ ...am, minutes: 90 }], defaults)).toBe(true);
    expect(fits(pm, 120, [{ ...am, minutes: 91 }], defaults)).toBe(false);
    expect(fits(am, 90, [{ ...pm, minutes: 120 }], defaults)).toBe(true);
    expect(fits(am, 91, [{ ...pm, minutes: 120 }], defaults)).toBe(false);
    expect(fits(am, 91, [{ ...pm, minutes: 120 }], { ...defaults, bufferMinutes: 59 })).toBe(true);
  });
});

describe("offer", () => {
  it("returns submitted slots only, ordered and unique, inside the weekday window", () => {
    const start = "2026-12-18";
    const available: Slot[] = [
      { date: "2026-12-17", session: "am" },
      { date: "2026-12-19", session: "am" },
      { date: "2026-12-20", session: "pm" },
      { date: "2027-01-01", session: "pm" },
      { date: "2026-12-31", session: "pm" },
      { date: "2026-12-18", session: "pm" },
      { date: "2026-12-21", session: "am" },
      { date: "2026-12-18", session: "am" },
      { date: "2026-12-18", session: "am" },
    ];

    expect(offer(start, 45, available, [{ date: "2026-12-21", session: "am", minutes: 60 }], defaults)).toEqual([
      { date: "2026-12-18", session: "am" },
      { date: "2026-12-18", session: "pm" },
      { date: "2026-12-31", session: "pm" },
    ]);
    expect(offer(start, 45, available, [], { ...defaults, windowDays: 2 })).toEqual([
      { date: "2026-12-18", session: "am" },
      { date: "2026-12-18", session: "pm" },
    ]);
  });
});

describe("shippingMinimum", () => {
  const assigned = {
    not_needed: false,
    overseas_freight_number: "FREIGHT-1",
    overseas_freight_assigned_at: new Date("2026-12-23T16:00:00Z"),
  };

  it("uses the latest required Singapore assignment date and the configured lead time", () => {
    const shipments = [
      assigned,
      { ...assigned, overseas_freight_assigned_at: new Date("2026-12-23T15:59:59Z") },
      { ...assigned, not_needed: true, overseas_freight_assigned_at: new Date("2026-12-30T00:00:00Z") },
    ];
    expect(shippingMinimum(shipments, defaults.shippingDays)).toBe("2026-12-31");
    expect(shippingMinimum(shipments, 0)).toBe("2026-12-24");
  });

  it.each([null, "", " N/A ", "not yet", "-"])(
    "withholds a shipping minimum when a required freight number is %j",
    (overseas_freight_number) => {
      expect(shippingMinimum([assigned, { ...assigned, overseas_freight_number }], 7)).toBeNull();
    },
  );

  it("withholds a shipping minimum when required assignment evidence is missing or unusable", () => {
    expect(shippingMinimum([], 7)).toBeNull();
    expect(shippingMinimum([{ ...assigned, not_needed: true }], 7)).toBeNull();
    expect(shippingMinimum([assigned, { ...assigned, overseas_freight_assigned_at: null }], 7)).toBeNull();
    expect(shippingMinimum([assigned, { ...assigned, overseas_freight_assigned_at: new Date(NaN) }], 7)).toBeNull();
  });
});
