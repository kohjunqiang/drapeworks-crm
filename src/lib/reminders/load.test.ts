import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadReminderWorkReadModel: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: {} }));
vi.mock("./work-load", () => ({
  loadReminderWorkReadModel: mocks.loadReminderWorkReadModel,
}));

import { loadReminders, loadRemindersForSession } from "./load";
import type { ReminderWorkReadModel } from "./work-types";

const TODAY = "2026-12-16";
const GENERATED_AT = "2026-12-16T02:00:00.000Z";
const executor = {} as Parameters<typeof loadRemindersForSession>[0];

function session(role: "admin" | "consultant" | "ops") {
  return {
    user: { id: `${role}-user` },
    profile: { id: `${role}-user`, role },
  };
}

function workModel(
  overrides: Partial<ReminderWorkReadModel> = {},
): ReminderWorkReadModel {
  return {
    today: TODAY,
    generatedAt: GENERATED_AT,
    pilotEnabled: true,
    previewing: false,
    settings: {
      pilotEnabled: true,
      escalationRecipientProfileId: null,
      version: 1,
    },
    milestones: [],
    directory: [],
    tasks: [],
    unreadDueCount: 4,
    dataQuality: [],
    dateTargets: [],
    ...overrides,
  };
}

function loaded(work: ReminderWorkReadModel) {
  return { work, legacyReplacements: [] };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("loadRemindersForSession", () => {
  it("returns active work with only the active-work notification count", async () => {
    const viewer = session("consultant");
    const work = workModel({ unreadDueCount: 4 });
    mocks.loadReminderWorkReadModel.mockResolvedValue(loaded(work));

    const payload = await loadRemindersForSession(executor, {
      session: viewer,
      today: TODAY,
      includeCompletedWork: true,
    });

    expect(mocks.loadReminderWorkReadModel).toHaveBeenCalledWith(executor, {
      session: viewer,
      today: TODAY,
      preview: undefined,
      includeCompleted: true,
    });
    expect(payload).toMatchObject({
      today: TODAY,
      generatedAt: GENERATED_AT,
      rules: [],
      occurrences: [],
      unreadDueCount: 4,
      canSeePreSales: true,
    });
    expect(payload.work).toBe(work);
  });

  it("returns an empty zero-count payload when the work queue is off", async () => {
    mocks.loadReminderWorkReadModel.mockResolvedValue(null);

    const payload = await loadRemindersForSession(executor, {
      session: session("consultant"),
      today: TODAY,
    });

    expect(payload).toMatchObject({
      today: TODAY,
      rules: [],
      occurrences: [],
      unreadDueCount: 0,
      canSeePreSales: true,
    });
    expect(payload.work).toBeUndefined();
  });

  it("returns the same empty zero-count payload when work schema is missing", async () => {
    mocks.loadReminderWorkReadModel.mockResolvedValue(null);

    const payload = await loadRemindersForSession(executor, {
      session: session("ops"),
      today: TODAY,
    });

    expect(payload).toMatchObject({
      rules: [],
      occurrences: [],
      unreadDueCount: 0,
      canSeePreSales: false,
    });
    expect(payload.work).toBeUndefined();
  });

  it("passes through admin previews without counting inactive preview work", async () => {
    const viewer = session("admin");
    const preview = workModel({
      pilotEnabled: false,
      previewing: true,
      unreadDueCount: 9,
      settings: {
        pilotEnabled: false,
        escalationRecipientProfileId: null,
        version: 2,
      },
    });
    mocks.loadReminderWorkReadModel.mockResolvedValue(loaded(preview));

    const payload = await loadRemindersForSession(executor, {
      session: viewer,
      today: TODAY,
      previewWork: true,
    });

    expect(mocks.loadReminderWorkReadModel).toHaveBeenCalledWith(executor, {
      session: viewer,
      today: TODAY,
      preview: true,
      includeCompleted: undefined,
    });
    expect(payload.work).toBe(preview);
    expect(payload.unreadDueCount).toBe(0);
  });

  it("preserves source load errors for callers to surface", async () => {
    mocks.loadReminderWorkReadModel.mockRejectedValue(new Error("database unavailable"));

    await expect(
      loadRemindersForSession(executor, {
        session: session("consultant"),
        today: TODAY,
      }),
    ).rejects.toThrow("database unavailable");
  });
});

describe("loadReminders", () => {
  it("keeps the wrapper's user, role, date, preview and completion flags", async () => {
    mocks.loadReminderWorkReadModel.mockResolvedValue(null);

    await loadReminders({
      userId: "user-1",
      role: "ops",
      today: TODAY,
      previewWork: true,
      includeCompletedWork: true,
    });

    expect(mocks.loadReminderWorkReadModel).toHaveBeenCalledWith(
      expect.anything(),
      {
        session: {
          user: { id: "user-1" },
          profile: { id: "user-1", role: "ops" },
        },
        today: TODAY,
        preview: true,
        includeCompleted: true,
      },
    );
  });
});
