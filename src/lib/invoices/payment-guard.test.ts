import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { depositPaymentInFlight, jobDeclinedUnderLock, paymentOperationInFlight } from "./payment-guard";

describe("paymentOperationInFlight", () => {
  it.each([
    [null, false],
    [undefined, false],
    [{ payment_state: "idle", claim_token: null, claim_kind: null }, false],
    [{ payment_state: "linked", claim_token: null, claim_kind: null }, false],
    [{ payment_state: "pending", claim_token: null, claim_kind: null }, true],
    [{ payment_state: "uncertain", claim_token: null, claim_kind: null }, true],
    [{ payment_state: "idle", claim_token: "claim", claim_kind: "payment" }, true],
    [{ payment_state: "linked", claim_token: "claim", claim_kind: "payment" }, true],
    [{ payment_state: "idle", claim_token: "claim", claim_kind: "create" }, false],
    [{ payment_state: "idle", claim_token: "claim", claim_kind: "update" }, false],
  ])("returns %2 for %1", (ledger, expected) => {
    expect(paymentOperationInFlight(ledger)).toBe(expected);
  });
});

describe("depositPaymentInFlight", () => {
  it("reads the ledger row under FOR UPDATE", async () => {
    let locked = false;
    const chain = {
      select: () => chain,
      where: () => chain,
      forUpdate: () => {
        locked = true;
        return chain;
      },
      executeTakeFirst: async () => ({ payment_state: "uncertain", claim_token: null, claim_kind: null }),
    };
    const trx = { selectFrom: () => chain } as unknown as Parameters<typeof depositPaymentInFlight>[0];

    await expect(depositPaymentInFlight(trx, "order-1")).resolves.toBe(true);
    expect(locked).toBe(true);
  });
});

describe("jobDeclinedUnderLock (E-S4)", () => {
  function fakeTrx(declinedAt: Date | null) {
    const state = { locked: false };
    const chain = {
      select: () => chain,
      where: () => chain,
      forUpdate: () => {
        state.locked = true;
        return chain;
      },
      executeTakeFirstOrThrow: async () => ({ declined_at: declinedAt }),
    };
    return { state, trx: { selectFrom: () => chain } as unknown as Parameters<typeof jobDeclinedUnderLock>[0] };
  }

  it("reports a decline committed after the workspace loaded, read under the order lock", async () => {
    const { state, trx } = fakeTrx(new Date("2026-12-14T02:00:00Z"));
    await expect(jobDeclinedUnderLock(trx, "order-1")).resolves.toBe(true);
    expect(state.locked).toBe(true);
  });

  it("lets a live quote through", async () => {
    await expect(jobDeclinedUnderLock(fakeTrx(null).trx, "order-1")).resolves.toBe(false);
  });
});
