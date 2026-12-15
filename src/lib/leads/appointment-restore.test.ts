import { describe, expect, it } from "vitest";

import { appointmentSnapshotRestore } from "./appointment-restore";

const scheduledAt = new Date("2026-12-05T06:00:00Z");
const applicable = {
  appointmentCycle: 1,
  leadCycle: 1,
  leadStage: "Attend Appointment",
  leadOutcome: "Appointment Booked",
  leadActionDateText: "2026-12-05",
  scheduledAt,
  stageBefore: "Decision Pending",
  outcomeBefore: "Awaiting Customer",
  actionDateBeforeText: "2026-11-20",
} as const;

describe("appointmentSnapshotRestore", () => {
  it("restores a snapshot only while the booking's own write still applies", () => {
    expect(appointmentSnapshotRestore(applicable)).toEqual({
      funnelStage: "Decision Pending",
      lastOutcome: "Awaiting Customer",
      nextActionDateText: "2026-11-20",
    });
  });

  it("does not undo a quote decline in the same cycle", () => {
    expect(appointmentSnapshotRestore({
      ...applicable,
      leadStage: "Lost",
      leadOutcome: "Customer Declined",
      leadActionDateText: null,
    })).toBeNull();
  });

  it("does not overwrite a reopened enquiry cycle", () => {
    expect(appointmentSnapshotRestore({ ...applicable, leadCycle: 2 })).toBeNull();
  });

  it("does not restore when the booking never moved the lead", () => {
    expect(appointmentSnapshotRestore({
      ...applicable,
      stageBefore: null,
      outcomeBefore: null,
      actionDateBeforeText: null,
    })).toBeNull();
    expect(appointmentSnapshotRestore({ ...applicable, stageBefore: "Attend Appointment" })).toBeNull();
  });

  it("does not restore after the outcome or action date moved", () => {
    expect(appointmentSnapshotRestore({ ...applicable, leadOutcome: "Customer Replied" })).toBeNull();
    expect(appointmentSnapshotRestore({ ...applicable, leadActionDateText: "2026-12-06" })).toBeNull();
  });
});
