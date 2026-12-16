import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  confirmCustomerInstallationDate,
  filterCustomerInstallationCandidateDates,
  InstallationNoticeInputError,
  InstallationNoticeSettingsError,
  orderInstallationAppointmentSource,
} from "./installation-notice";
import { customerInstallationNoticeDaysSchema } from "./installation-notice-validation";

type Executor = NonNullable<Parameters<typeof confirmCustomerInstallationDate>[1]>;

function executorWithNotice(read: () => { customer_notice_days: unknown } | undefined): Executor {
  return {
    selectFrom: (table: string) => {
      if (table !== "installation_booking_settings") {
        throw new Error(`Unexpected table ${table}`);
      }
      const chain: Record<string, unknown> = {
        select: () => chain,
        where: () => chain,
        executeTakeFirst: async () => read(),
      };
      return chain;
    },
  } as unknown as Executor;
}

function noticeExecutor(days: number): Executor {
  return executorWithNotice(() => ({ customer_notice_days: days }));
}

function appointment(date: string | null) {
  return { loadCurrentDate: vi.fn(async () => date) };
}

beforeEach(() => {
  vi.useFakeTimers();
  // 08:00 in Singapore: unambiguously 2026-06-10.
  vi.setSystemTime(new Date("2026-06-10T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("confirmCustomerInstallationDate notice boundary", () => {
  it.each([
    ["2026-06-10", false],
    ["2026-06-11", false],
    ["2026-06-12", false],
    ["2026-06-13", true],
  ] as const)("with two days notice, %s is allowed=%s", async (date, allowed) => {
    const decision = await confirmCustomerInstallationDate(
      { targetDate: date, appointmentSource: appointment(null) },
      noticeExecutor(2),
    );
    expect(decision.allowed).toBe(allowed);
    expect(decision.noticeEarliestDate).toBe("2026-06-13");
    expect(decision.minimumDate).toBe("2026-06-13");
    if (!decision.allowed) {
      expect(decision.code).toBe("before_minimum");
      expect(decision.message).toContain("2 full calendar days");
      expect(decision.message).toContain("Contact the Drapeworks team");
    }
  });

  it("zero notice means tomorrow is the earliest, never today", async () => {
    const source = appointment(null);
    const todayDecision = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-10", appointmentSource: source },
      noticeExecutor(0),
    );
    const tomorrowDecision = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-11", appointmentSource: source },
      noticeExecutor(0),
    );
    expect(todayDecision.allowed).toBe(false);
    expect(todayDecision.noticeEarliestDate).toBe("2026-06-11");
    expect(tomorrowDecision.allowed).toBe(true);
  });

  it("rolls the Singapore boundary at 16:00 UTC, not UTC midnight", async () => {
    vi.setSystemTime(new Date("2026-06-10T15:59:59.999Z"));
    const before = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-13", appointmentSource: appointment(null) },
      noticeExecutor(2),
    );
    expect(before.today).toBe("2026-06-10");
    expect(before.allowed).toBe(true);

    vi.setSystemTime(new Date("2026-06-10T16:00:00.000Z"));
    const after = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-13", appointmentSource: appointment(null) },
      noticeExecutor(2),
    );
    expect(after.today).toBe("2026-06-11");
    expect(after.noticeEarliestDate).toBe("2026-06-14");
    expect(after.allowed).toBe(false);
  });

  it("handles leap-day and year rollover as whole calendar dates", async () => {
    vi.setSystemTime(new Date("2024-02-28T00:00:00Z"));
    const leapDay = await confirmCustomerInstallationDate(
      { targetDate: "2024-02-29", appointmentSource: appointment(null) },
      noticeExecutor(0),
    );
    expect(leapDay.noticeEarliestDate).toBe("2024-02-29");
    expect(leapDay.allowed).toBe(true);

    const leap = await confirmCustomerInstallationDate(
      { targetDate: "2024-03-02", appointmentSource: appointment(null) },
      noticeExecutor(2),
    );
    expect(leap.noticeEarliestDate).toBe("2024-03-02");
    expect(leap.allowed).toBe(true);

    vi.setSystemTime(new Date("2026-12-31T00:00:00Z"));
    const year = await confirmCustomerInstallationDate(
      { targetDate: "2027-01-03", appointmentSource: appointment(null) },
      noticeExecutor(2),
    );
    expect(year.noticeEarliestDate).toBe("2027-01-03");
    expect(year.allowed).toBe(true);
  });

  it.each(["", "10/06/2026", "2026-02-29", "2026-02-30", "2026-06-10T00:00:00Z"])(
    "rejects malformed target date %j without failing open",
    async (targetDate) => {
      const decision = await confirmCustomerInstallationDate(
        { targetDate, appointmentSource: appointment(null) },
        noticeExecutor(2),
      );
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) expect(decision.code).toBe("invalid_date");
    },
  );
});

describe("reschedule lock", () => {
  it("locks an existing appointment inside the cutoff even when the target is far away", async () => {
    const decision = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-25", appointmentSource: appointment("2026-06-12") },
      noticeExecutor(2),
    );
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe("reschedule_locked");
      expect(decision.message).toContain("too close to change online");
      expect(decision.contactTeam).toBe(true);
    }
  });

  it("allows an outside-cutoff appointment to move far, but not inside the minimum", async () => {
    const source = appointment("2026-06-13");
    const tooNear = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-12", appointmentSource: source },
      noticeExecutor(2),
    );
    const far = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-20", appointmentSource: source },
      noticeExecutor(2),
    );
    expect(tooNear.allowed).toBe(false);
    if (!tooNear.allowed) expect(tooNear.code).toBe("before_minimum");
    expect(far.allowed).toBe(true);
    expect(source.loadCurrentDate).toHaveBeenCalledTimes(2);
  });

  it("locks a past appointment even when the target is far away", async () => {
    const decision = await confirmCustomerInstallationDate(
      { targetDate: "2026-06-25", appointmentSource: appointment("2026-06-09") },
      noticeExecutor(2),
    );
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe("reschedule_locked");
  });
});

describe("fresh settings and independent minimums", () => {
  it("re-reads the setting at confirmation and locks a previously changeable appointment", async () => {
    let noticeDays = 0;
    const executor = executorWithNotice(() => ({ customer_notice_days: noticeDays }));
    const targetDate = "2026-06-20";
    const appointmentSource = appointment("2026-06-12");

    const beforeChange = await filterCustomerInstallationCandidateDates(
      { candidateDates: [targetDate], appointmentSource },
      executor,
    );
    noticeDays = 2;
    const afterChange = await confirmCustomerInstallationDate(
      { targetDate, appointmentSource },
      executor,
    );

    expect(beforeChange.availableDates).toEqual([targetDate]);
    expect(afterChange).toMatchObject({ allowed: false, noticeDays: 2, code: "reschedule_locked" });
  });

  it("preserves a later independent shipping minimum without expanding candidates", async () => {
    const result = await filterCustomerInstallationCandidateDates(
      {
        candidateDates: ["2026-06-13", "2026-06-16", "2026-06-17", "2026-06-18"],
        appointmentSource: appointment(null),
        independentMinimumDate: "2026-06-17",
      },
      noticeExecutor(2),
    );
    expect(result.minimumSource).toBe("independent");
    expect(result.minimumDate).toBe("2026-06-17");
    expect(result.candidates.map((candidate) => candidate.date)).toEqual([
      "2026-06-13",
      "2026-06-16",
      "2026-06-17",
      "2026-06-18",
    ]);
    expect(result.availableDates).toEqual(["2026-06-17", "2026-06-18"]);
  });

  it("keeps the customer notice minimum when an independent minimum is earlier", async () => {
    const decision = await confirmCustomerInstallationDate(
      {
        targetDate: "2026-06-12",
        appointmentSource: appointment(null),
        independentMinimumDate: "2026-06-11",
      },
      noticeExecutor(2),
    );
    expect(decision.minimumSource).toBe("customer_notice");
    expect(decision.minimumDate).toBe("2026-06-13");
    expect(decision.allowed).toBe(false);
  });

  it("filters candidates only by removal and preserves input order", async () => {
    const result = await filterCustomerInstallationCandidateDates(
      {
        candidateDates: ["2026-06-11", "2026-06-13", "2026-06-12"],
        appointmentSource: appointment(null),
      },
      noticeExecutor(2),
    );
    expect(result.candidates.map((candidate) => candidate.date)).toEqual([
      "2026-06-11",
      "2026-06-13",
      "2026-06-12",
    ]);
    expect(result.availableDates).toEqual(["2026-06-13"]);
  });
});

describe("trusted order appointment source", () => {
  it("reads the order's active appointment fresh and converts its time to a Singapore date", async () => {
    const orderId = "12345678-1234-1234-1234-123456789012";
    const chain = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn()
        .mockResolvedValueOnce({ scheduled_at: new Date("2026-06-12T16:00:00Z") })
        .mockResolvedValueOnce(undefined),
    };
    const selectFrom = vi.fn(() => chain);
    const source = orderInstallationAppointmentSource(orderId, { selectFrom } as unknown as Executor);

    await expect(source.loadCurrentDate()).resolves.toBe("2026-06-13");
    await expect(source.loadCurrentDate()).resolves.toBeNull();
    expect(selectFrom).toHaveBeenCalledTimes(2);
    expect(selectFrom).toHaveBeenCalledWith("fulfilment_arrangements");
    expect(chain.where.mock.calls).toEqual([
      ["order_id", "=", orderId],
      ["cancelled_at", "is", null],
      ["order_id", "=", orderId],
      ["cancelled_at", "is", null],
    ]);
  });
});

describe("strict server inputs and no override", () => {
  it("ignores client-supplied notice and current-appointment override fields", async () => {
    const source = appointment(null);
    const inputWithOverrides = {
      targetDate: "2026-06-12",
      appointmentSource: source,
      noticeDays: 0,
      currentAppointmentDate: "2026-06-12",
    } as unknown as Parameters<typeof confirmCustomerInstallationDate>[0];
    const decision = await confirmCustomerInstallationDate(inputWithOverrides, noticeExecutor(2));
    expect(source.loadCurrentDate).toHaveBeenCalledTimes(1);
    expect(decision.noticeDays).toBe(2);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe("before_minimum");
  });

  it("rejects malformed candidate and independent-minimum dates as server input errors", async () => {
    await expect(
      filterCustomerInstallationCandidateDates(
        { candidateDates: ["2026-02-30"], appointmentSource: appointment(null) },
        noticeExecutor(2),
      ),
    ).rejects.toBeInstanceOf(InstallationNoticeInputError);
    await expect(
      confirmCustomerInstallationDate(
        {
          targetDate: "2026-06-13",
          appointmentSource: appointment(null),
          independentMinimumDate: "tomorrow",
        },
        noticeExecutor(2),
      ),
    ).rejects.toBeInstanceOf(InstallationNoticeInputError);
  });

  it("rejects a malformed server-trusted current appointment instead of failing open", async () => {
    await expect(
      confirmCustomerInstallationDate(
        { targetDate: "2026-06-13", appointmentSource: appointment("not-a-date") },
        noticeExecutor(2),
      ),
    ).rejects.toBeInstanceOf(InstallationNoticeInputError);
  });

  it("fails closed when the singleton is missing or malformed", async () => {
    await expect(
      confirmCustomerInstallationDate(
        { targetDate: "2026-06-13", appointmentSource: appointment(null) },
        executorWithNotice(() => undefined),
      ),
    ).rejects.toBeInstanceOf(InstallationNoticeSettingsError);
    await expect(
      confirmCustomerInstallationDate(
        { targetDate: "2026-06-13", appointmentSource: appointment(null) },
        executorWithNotice(() => ({ customer_notice_days: 2.5 })),
      ),
    ).rejects.toBeInstanceOf(InstallationNoticeSettingsError);
  });

  it("strictly rejects blank, fractional and out-of-range notice values in the shared schema", () => {
    for (const value of ["", " ", "2.5", 2.5, -1, 366, "1e2"]) {
      expect(customerInstallationNoticeDaysSchema.safeParse(value).success).toBe(false);
    }
    expect(customerInstallationNoticeDaysSchema.parse("2")).toBe(2);
    expect(customerInstallationNoticeDaysSchema.parse(0)).toBe(0);
    expect(customerInstallationNoticeDaysSchema.parse(365)).toBe(365);
  });
});
