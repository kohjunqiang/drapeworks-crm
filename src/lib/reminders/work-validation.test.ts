import { describe, expect, it } from "vitest";

import {
  parseReminderWorkStateKey,
  reminderWorkActualDateSchema,
  reminderWorkPoHandoverSchema,
  reminderWorkSettingsSaveSchema,
  reminderWorkTaskReferenceSchema,
} from "./work-validation";

const orderId = "00000000-0000-4000-8000-000000000101";
const profileId = "00000000-0000-4000-8000-000000000102";

describe("reminder work validation contracts", () => {
  it("accepts the atomic settings contract and rejects duplicate selectors", () => {
    const valid = {
      expectedVersion: 3,
      pilotEnabled: true,
      enabledMilestones: ["vendor_send", "vendor_check"],
      coverage: [{ profileId, responsibility: "vendor_management" }],
      escalationRecipientProfileId: profileId,
    };
    expect(reminderWorkSettingsSaveSchema.parse(valid)).toEqual(valid);
    expect(
      reminderWorkSettingsSaveSchema.safeParse({
        ...valid,
        enabledMilestones: ["vendor_send", "vendor_send"],
      }).success,
    ).toBe(false);
    expect(
      reminderWorkSettingsSaveSchema.safeParse({
        ...valid,
        coverage: [
          { profileId, responsibility: "vendor_management" },
          { profileId, responsibility: "vendor_management" },
        ],
      }).success,
    ).toBe(false);
  });

  it("requires explicit optimistic tokens on every task write", () => {
    const reference = {
      stateKey: `order|${orderId}|episode-1|vendor_check`,
      expectedTaskVersion: 0,
      expectedStreamVersion: 0,
      settingsVersion: 7,
    };
    expect(reminderWorkTaskReferenceSchema.parse(reference)).toEqual(reference);
    for (const change of [
      { expectedTaskVersion: -1 },
      { expectedStreamVersion: 1.5 },
      { settingsVersion: undefined },
      { extra: true },
    ]) {
      expect(
        reminderWorkTaskReferenceSchema.safeParse({ ...reference, ...change }).success,
      ).toBe(false);
    }
  });

  it("parses state keys structurally without trusting episode contents", () => {
    expect(
      parseReminderWorkStateKey(`order|${orderId}|episode:with:pipe|vendor_check`),
    ).toEqual({
      entityKind: "order",
      entityId: orderId,
      episodeKey: "episode:with:pipe",
      milestone: "vendor_check",
    });
    expect(parseReminderWorkStateKey(`order|not-a-uuid|episode|vendor_check`)).toBeNull();
    expect(parseReminderWorkStateKey(`order|${orderId}||vendor_check`)).toBeNull();
    expect(parseReminderWorkStateKey(`order|${orderId}|episode|not_a_milestone`)).toBeNull();
  });

  it("requires a direct profile or shared-queue handover target", () => {
    const base = {
      stateKey: `order|${orderId}|episode-1|deposit_po_handover`,
      expectedTaskVersion: 0,
      expectedStreamVersion: 0,
      settingsVersion: 7,
    };
    expect(
      reminderWorkPoHandoverSchema.parse({
        ...base,
        handover: { kind: "profile", profileId },
      }).handover,
    ).toEqual({ kind: "profile", profileId });
    expect(
      reminderWorkPoHandoverSchema.parse({
        ...base,
        handover: { kind: "shared_queue" },
      }).handover,
    ).toEqual({ kind: "shared_queue" });
    expect(
      reminderWorkPoHandoverSchema.safeParse({
        ...base,
        handover: { kind: "profile" },
      }).success,
    ).toBe(false);
  });

  it("validates correction tokens and real Singapore calendar dates", () => {
    const valid = {
      targetKey: `deposit|${orderId}|episode-1`,
      expectedRecordId: null,
      expectedRecordUpdatedAt: null,
      actualDate: "2026-12-16",
      reason: "Bank slip confirms the receipt date.",
    };
    expect(reminderWorkActualDateSchema.parse(valid)).toEqual(valid);
    for (const change of [
      { actualDate: "2026-02-29" },
      { expectedRecordUpdatedAt: "2026-12-16" },
      { reason: " no " },
    ]) {
      expect(
        reminderWorkActualDateSchema.safeParse({ ...valid, ...change }).success,
      ).toBe(false);
    }
  });
});
