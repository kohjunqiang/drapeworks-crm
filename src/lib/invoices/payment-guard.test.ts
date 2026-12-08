import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { depositPaymentInFlight, paymentOperationInFlight } from "./payment-guard";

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
