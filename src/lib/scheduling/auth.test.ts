import { createHash } from "node:crypto";

import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DB } from "@/lib/db/schema";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  cookieGet: vi.fn(),
  cookieSet: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: mocks.cookieGet, set: mocks.cookieSet }),
}));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));

import { hashPin, requirePortal, verifyPortal } from "./auth";

const TOKEN = "3c2f1afc-c415-4aa7-8b23-d90c067f48a2";
const OTHER_TOKEN = "19ed7af8-7b37-4c86-9655-abb76a556902";
const ORDER = "00000000-0000-4000-8000-000000000101";
const CREW = "00000000-0000-4000-8000-000000000201";
const ACTOR = "00000000-0000-4000-8000-000000000301";
const LINK = "00000000-0000-4000-8000-000000000401";
const COOKIE = `drapeworks-installation-${TOKEN}`;
const NOW = new Date("2026-12-16T10:00:00Z");
const MINUTE = 60_000;

type SessionRow = {
  link_id: string;
  secret_hash: string;
  identity_hash: string;
  expires_at: Date;
};

function fakePortal(kind: "crew" | "customer" = "customer") {
  const link = {
    token: TOKEN,
    id: LINK,
    kind,
    crew_id: CREW,
    order_id: kind === "customer" ? ORDER : null,
    created_by: ACTOR,
    expires_at: new Date(NOW.getTime() + 10 * 60 * MINUTE),
    revoked_at: null as Date | null,
    failed_attempts: 0,
    locked_until: null as Date | null,
  };
  const crew = { id: CREW, active: true, pin_hashes: [] as string[] };
  const customer = { mobile: "+65 9000 2101", orderStage: "order" };
  const sessions: SessionRow[] = [];
  const readMobile = vi.fn(() => customer.orderStage === "order" ? customer : undefined);
  const forUpdate = vi.fn();
  const where = vi.fn();

  const trx = {
    selectFrom: (table: string) => {
      const chain = {
        innerJoin: () => chain,
        select: () => chain,
        where: (...args: unknown[]) => {
          where(...args);
          return chain;
        },
        forUpdate: () => {
          forUpdate();
          return chain;
        },
        executeTakeFirst: async () => {
          if (table === "installation_links") return link;
          if (table === "installation_crews") return crew;
          if (table === "orders") return readMobile();
          if (table === "installation_sessions") {
            const last = sessions.at(-1);
            if (last) return { ...link, identity_hash: last.identity_hash, session_expires_at: last.expires_at };
            return undefined;
          }
          throw new Error(`Unexpected table ${table}`);
        },
      };
      return chain;
    },
    insertInto: () => ({
      values: (row: SessionRow) => ({
        execute: async () => sessions.push(row),
      }),
    }),
    updateTable: () => ({
      set: (data: Partial<typeof link>) => ({
        where: () => ({ execute: async () => Object.assign(link, data) }),
      }),
    }),
  } as unknown as Kysely<DB>;

  mocks.transaction.mockReturnValue({ execute: (work: (tx: Kysely<DB>) => unknown) => work(trx) });
  mocks.cookieGet.mockImplementation((name: string) => {
    const last = mocks.cookieSet.mock.calls.find(([key]) => key === name);
    return last ? { value: last[1] } : undefined;
  });

  return { trx, link, crew, customer, sessions, forUpdate, where, readMobile };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "local-test-hmac-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("portal unlock", () => {
  it("rejects malformed tokens and PINs before querying the database", async () => {
    await expect(verifyPortal(TOKEN + "\n", "customer", "2101")).resolves.toBe(false);
    await expect(verifyPortal(TOKEN, "customer", "2101\n")).resolves.toBe(false);
    await expect(hashPin("2101\n")).rejects.toThrow("exactly four digits");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });

  it("hashes crew PINs with a different salt and verifies only the matching crew link", async () => {
    const portal = fakePortal("crew");
    const hash = await hashPin("2810");
    expect(hash).toMatch(/^scrypt\$/);
    expect(await hashPin("2810")).not.toBe(hash);
    portal.crew.pin_hashes = [hash];

    await expect(verifyPortal(TOKEN, "customer", "2810")).resolves.toBe(false);
    await expect(verifyPortal(TOKEN, "crew", "2811")).resolves.toBe(false);
    await expect(verifyPortal(TOKEN, "crew", "2810")).resolves.toBe(true);
    expect(portal.link.failed_attempts).toBe(0);
    await expect(requirePortal(portal.trx, TOKEN, "crew")).resolves.toMatchObject({ crewId: CREW, orderId: null });
    portal.crew.pin_hashes = [await hashPin("2811")];
    await expect(requirePortal(portal.trx, TOKEN, "crew")).rejects.toThrow("Invalid installation portal session");
  });

  it("sets a token-scoped cookie after checking the current order mobile and stores digests", async () => {
    const portal = fakePortal();
    portal.link.expires_at = new Date(NOW.getTime() + 30 * MINUTE);

    await expect(verifyPortal(TOKEN.toUpperCase(), "customer", "2101")).resolves.toBe(true);
    expect(portal.readMobile).toHaveBeenCalledTimes(1);
    expect(portal.where).toHaveBeenCalledWith("orders.stage", "=", "order");
    expect(portal.forUpdate).toHaveBeenCalledOnce();
    expect(mocks.cookieSet).toHaveBeenCalledWith(COOKIE, expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), {
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/",
      expires: portal.link.expires_at,
    });

    const key = mocks.cookieSet.mock.calls[0][1];
    expect(portal.sessions).toEqual([{
      link_id: LINK,
      secret_hash: createHash("sha256").update(key).digest("hex"),
      identity_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      expires_at: portal.link.expires_at,
    }]);
    await expect(requirePortal(portal.trx, TOKEN.toUpperCase(), "customer")).resolves.toEqual({
      id: LINK,
      crewId: CREW,
      orderId: ORDER,
      createdBy: ACTOR,
    });
  });

  it("uses the subscriber number for the PIN and keeps the session when only its extension changes", async () => {
    const portal = fakePortal();
    portal.customer.mobile = "+65 9000 2101 ext. 5912";

    await expect(verifyPortal(TOKEN, "customer", "5912")).resolves.toBe(false);
    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(true);

    portal.customer.mobile = "90002101 x2381";
    await expect(requirePortal(portal.trx, TOKEN, "customer")).resolves.toMatchObject({ orderId: ORDER });
  });

  it("rejects digits in an unreadable phone value", async () => {
    const portal = fakePortal();
    portal.customer.mobile = "whatsapp 9000 2101";

    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(false);
    expect(portal.sessions).toEqual([]);
  });

  it("persists failures, blocks the correct PIN during the lock, and starts a fresh set of attempts afterward", async () => {
    const portal = fakePortal();

    for (let attempt = 1; attempt <= 5; attempt++) {
      await expect(verifyPortal(TOKEN, "customer", "2102")).resolves.toBe(false);
      expect(portal.link.failed_attempts).toBe(attempt);
    }
    expect(portal.link.locked_until).toEqual(new Date(NOW.getTime() + 15 * MINUTE));

    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(false);
    expect(portal.readMobile).toHaveBeenCalledTimes(5);
    expect(mocks.cookieSet).not.toHaveBeenCalled();

    vi.setSystemTime(NOW.getTime() + 15 * MINUTE);
    await expect(verifyPortal(TOKEN, "customer", "2102")).resolves.toBe(false);
    expect(portal.link.failed_attempts).toBe(1);
    expect(portal.link.locked_until).toBeNull();
    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(true);
    expect(portal.link.failed_attempts).toBe(0);
  });

  it("denies unlock with a missing HMAC key, inactive crew, expired link or changed order stage", async () => {
    const portal = fakePortal();
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(false);

    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "local-test-hmac-key");
    portal.crew.active = false;
    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(false);
    portal.crew.active = true;

    portal.customer.orderStage = "declined";
    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(false);
    portal.customer.orderStage = "order";

    portal.link.expires_at = NOW;
    await expect(verifyPortal(TOKEN, "customer", "2101")).resolves.toBe(false);
    expect(portal.sessions).toEqual([]);
    expect(mocks.cookieSet).not.toHaveBeenCalled();
  });
});

describe("portal session guard", () => {
  it("enforces the shorter of eight hours and the link lifetime", async () => {
    const portal = fakePortal();
    await verifyPortal(TOKEN, "customer", "2101");
    expect(portal.sessions[0].expires_at).toEqual(new Date(NOW.getTime() + 8 * 60 * MINUTE));

    vi.setSystemTime(NOW.getTime() + 8 * 60 * MINUTE);
    await expect(requirePortal(portal.trx, TOKEN, "customer")).rejects.toThrow("Invalid installation portal session");
  });

  it("rejects a wrong token, wrong kind, revoked link and current identity changes", async () => {
    const portal = fakePortal();
    await verifyPortal(TOKEN, "customer", "2101");
    await expect(requirePortal(portal.trx, OTHER_TOKEN, "customer")).rejects.toThrow("Invalid installation portal session");
    await expect(requirePortal(portal.trx, TOKEN, "crew")).rejects.toThrow("Invalid installation portal session");

    portal.link.revoked_at = NOW;
    await expect(requirePortal(portal.trx, TOKEN, "customer")).rejects.toThrow("Invalid installation portal session");
    portal.link.revoked_at = null;

    portal.customer.mobile = "+65 8111 2101";
    await expect(requirePortal(portal.trx, TOKEN, "customer")).rejects.toThrow("Invalid installation portal session");
  });

  it("rejects a session cookie copied to a different token, even if its digest resolves", async () => {
    const portal = fakePortal();
    await verifyPortal(TOKEN, "customer", "2101");
    const value = mocks.cookieSet.mock.calls[0][1];
    mocks.cookieGet.mockReturnValueOnce({ value });
    await expect(requirePortal(portal.trx, OTHER_TOKEN, "customer")).rejects.toThrow("Invalid installation portal session");
    expect(portal.where).toHaveBeenCalledWith("installation_links.token", "=", OTHER_TOKEN);
  });
});
