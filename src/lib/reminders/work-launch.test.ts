import { describe, expect, it } from "vitest";

import {
  hypotheticalActivationInstant,
  reminderWorkActivationAnchor,
} from "./work-launch";

describe("reminder-work activation anchor", () => {
  it("keeps the exact audited instant and derives the fixed Singapore cutoff", () => {
    const anchor = reminderWorkActivationAnchor({
      firstActivationAt: "2026-11-29T16:30:00.000Z",
      basis: "recorded_activation",
    });
    expect(anchor).toEqual({
      firstActivationAt: "2026-11-29T16:30:00.000Z",
      firstActivationOn: "2026-11-30",
      historicalConsultationCutoffOn: "2026-10-31",
      basis: "recorded_activation",
    });
  });

  it("uses the real now for a same-day hypothetical preview", () => {
    const now = new Date("2026-12-16T03:04:05.000Z");
    expect(
      hypotheticalActivationInstant({ today: "2026-12-16", now }).toISOString(),
    ).toBe(now.toISOString());
  });

  it("keeps an explicitly clocked preview inside that Singapore evaluation day", () => {
    const instant = hypotheticalActivationInstant({
      today: "2026-11-30",
      now: new Date("2026-12-16T03:04:05.000Z"),
    });
    expect(instant.toISOString()).toBe("2026-11-30T03:04:05.000Z");
    const anchor = reminderWorkActivationAnchor({
      firstActivationAt: instant,
      basis: "preview_hypothetical",
    });
    expect(anchor.firstActivationOn).toBe("2026-11-30");
    expect(anchor.historicalConsultationCutoffOn).toBe("2026-10-31");
  });
});
