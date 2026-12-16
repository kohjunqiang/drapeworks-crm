import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  role: vi.fn(),
  lockSchedule: vi.fn(),
  ready: vi.fn(),
  offer: vi.fn(),
  hashPin: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.role }));
vi.mock("@/lib/scheduling/auth", () => ({ hashPin: mocks.hashPin }));
vi.mock("@/lib/scheduling/capacity", () => ({
  DEFAULT_CREW: "00000000-0000-4000-8000-000000000001",
  getOffer: mocks.offer,
  lockSchedule: mocks.lockSchedule,
  ready: mocks.ready,
}));

import { issueLink, saveCrewPins } from "./schedule-admin";

const orderId = "10000000-0000-4000-8000-000000000001";
const existingToken = "20000000-0000-4000-8000-000000000001";
const newToken = "20000000-0000-4000-8000-000000000002";
const input = { kind: "customer", orderId };
const pm = { date: "2026-06-19", session: "pm" };

function setup(existing?: { id: string; token: string; expires_at: Date; crew_id?: string }) {
  const insert = vi.fn();
  const update = vi.fn();
  const trx = {
    selectFrom: (table: string) => {
      const chain = {
        select: () => chain,
        where: () => chain,
        forUpdate: () => chain,
        executeTakeFirst: async () => {
          if (table === "orders") return { id: orderId };
          if (table === "installation_links") return existing;
          throw new Error(`Unexpected read: ${table}`);
        },
      };
      return chain;
    },
    updateTable: (table: string) => {
      const chain = {
        set: (values: Record<string, unknown>) => {
          update(table, values);
          return chain;
        },
        where: () => chain,
        returning: () => chain,
        execute: async () => [],
        executeTakeFirstOrThrow: async () => ({ id: "crew" }),
      };
      return chain;
    },
    insertInto: (table: string) => ({
      values: (values: Record<string, unknown>) => {
        insert(table, values);
        return {
          returning: () => ({ executeTakeFirstOrThrow: async () => ({ token: newToken }) }),
        };
      },
    }),
  };
  mocks.transaction.mockReturnValue({ execute: (fn: (trx: unknown) => unknown) => fn(trx) });
  return { insert, update };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://crm.example.test/");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T01:00:00Z"));
  mocks.ready.mockResolvedValue(true);
  mocks.role.mockResolvedValue({ user: { id: "staff" } });
  mocks.offer.mockResolvedValue({ booking: null, minimumDates: 2, slots: [pm] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("customer booking links", () => {
  it("withholds the existing URL from staff without revoking the customer's link when only one date remains", async () => {
    const { insert, update } = setup({
      id: "old", token: existingToken, expires_at: new Date("2026-06-20T00:00:00Z"),
    });
    await expect(issueLink({ ...input, existingOnly: true })).resolves.toMatchObject({
      ok: false, error: expect.stringContaining("2 distinct installation dates"),
    });
    expect(mocks.offer).toHaveBeenCalledOnce();
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("rechecks the existing link's crew before returning its URL", async () => {
    const { insert, update } = setup({
      id: "old", token: existingToken, crew_id: "linked-crew", expires_at: new Date("2026-06-20T00:00:00Z"),
    });
    mocks.offer.mockResolvedValue({ booking: null, minimumDates: 2, slots: [pm, { ...pm, date: "2026-06-22" }] });
    await expect(issueLink({ ...input, existingOnly: true })).resolves.toEqual({
      ok: true, data: { url: `https://crm.example.test/booking/${existingToken}` },
    });
    expect(mocks.offer).toHaveBeenCalledWith(expect.anything(), orderId, "linked-crew");
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses to copy a link once the order is booked", async () => {
    const { insert, update } = setup({
      id: "old", token: existingToken, expires_at: new Date("2026-06-20T00:00:00Z"),
    });
    mocks.offer.mockResolvedValue({ booking: pm, minimumDates: 2, slots: [pm, { ...pm, date: "2026-06-22" }] });
    await expect(issueLink({ ...input, existingOnly: true })).resolves.toMatchObject({
      ok: false, error: expect.stringContaining("already has an installation booking"),
    });
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("never replaces an expired link as a side effect of copying", async () => {
    const { insert, update } = setup({
      id: "old", token: existingToken, expires_at: new Date("2026-06-01T00:00:00Z"),
    });
    mocks.offer.mockResolvedValue({ booking: null, minimumDates: 2, slots: [pm, { ...pm, date: "2026-06-22" }] });
    await expect(issueLink({ ...input, existingOnly: true })).resolves.toMatchObject({
      ok: false, error: expect.stringContaining("no longer active"),
    });
    expect(mocks.offer).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("counts distinct dates and preserves the existing link when rotation is unavailable", async () => {
    const { insert, update } = setup({
      id: "old", token: existingToken, expires_at: new Date("2026-06-20T00:00:00Z"),
    });
    mocks.offer.mockResolvedValue({ booking: null, minimumDates: 2, slots: [pm, { ...pm, session: "am" }] });
    await expect(issueLink({ ...input, rotate: true })).resolves.toMatchObject({ ok: false });
    expect(update).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("revokes an expired record before replacing it when two dates are available", async () => {
    const { insert, update } = setup({
      id: "old", token: existingToken, expires_at: new Date("2026-06-01T00:00:00Z"),
    });
    mocks.offer.mockResolvedValue({ booking: null, minimumDates: 2, slots: [pm, { ...pm, date: "2026-06-22" }] });
    await expect(issueLink(input)).resolves.toEqual({
      ok: true, data: { url: `https://crm.example.test/booking/${newToken}` },
    });
    expect(update).toHaveBeenCalledBefore(insert);
    expect(insert).toHaveBeenCalledWith(
      "installation_links", expect.objectContaining({ order_id: orderId, created_by: "staff" }),
    );
  });
});

describe("crew PIN configuration", () => {
  it("allows only the admin role and stores only the two generated hashes", async () => {
    const { update } = setup();
    mocks.hashPin.mockResolvedValueOnce("hash-one").mockResolvedValueOnce("hash-two");
    await expect(saveCrewPins({ pins: ["0123", "5678"] })).resolves.toEqual({ ok: true, data: "Crew PINs saved." });
    expect(mocks.role).toHaveBeenCalledWith(["admin"]);
    expect(update).toHaveBeenCalledWith("installation_crews", { pin_hashes: ["hash-one", "hash-two"] });
  });

  it("rejects identical PINs before starting the transaction", async () => {
    await expect(saveCrewPins({ pins: ["0123", "0123"] })).resolves.toMatchObject({ ok: false });
    expect(mocks.hashPin).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
