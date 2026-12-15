import { describe, expect, it } from "vitest";

import {
  COMPLETION_IN_FLIGHT_MESSAGE,
  completionGuardErrorMessage,
  completionOutstandingMessage,
} from "./completion-guard";

function pgGuardError(message: string) {
  return Object.assign(new Error(message), { code: "P18CP" });
}

describe("completionGuardErrorMessage", () => {
  it("maps an outstanding refusal to the ops wording", () => {
    const error = pgGuardError("payment_outstanding: outstanding_cents=123400, payment_in_flight=false");
    expect(completionGuardErrorMessage(error, "ops")).toBe(
      "S$1,234 outstanding — an admin must record the balance before completion.",
    );
  });

  it("maps an outstanding refusal to the admin wording", () => {
    const error = pgGuardError("payment_outstanding: outstanding_cents=123400, payment_in_flight=false");
    expect(completionGuardErrorMessage(error, "admin")).toBe(
      "S$1,234 outstanding. Record the balance or a settlement first.",
    );
  });

  it("prefers the in-flight wording when the trigger reports both conditions", () => {
    const error = pgGuardError("payment_outstanding: outstanding_cents=123400, payment_in_flight=true");
    expect(completionGuardErrorMessage(error, "admin")).toBe(COMPLETION_IN_FLIGHT_MESSAGE);
  });

  it("does not expose unrelated or malformed database errors", () => {
    expect(completionGuardErrorMessage(
      new Error("payment_outstanding: outstanding_cents=100, payment_in_flight=false"),
      "ops",
    )).toBeNull();
    expect(completionGuardErrorMessage(pgGuardError("payment_outstanding: unexpected shape"), "ops")).toBeNull();
    expect(completionGuardErrorMessage(Object.assign(new Error("other"), { code: "23505" }), "ops")).toBeNull();
  });
});

describe("completionOutstandingMessage", () => {
  it("formats cents in the same wording as the application gate", () => {
    expect(completionOutstandingMessage(99, "ops")).toBe(
      "S$0.99 outstanding — an admin must record the balance before completion.",
    );
  });
});
