import { describe, expect, it } from "vitest";

import { amendOrderPaymentRefusal, stripSqlPrefix } from "./amend-error";

describe("stripSqlPrefix", () => {
  it("removes SQL error prefixes and trailing detail lines", () => {
    expect(stripSqlPrefix("error: order not found\nDetail: none")).toBe("order not found");
    expect(stripSqlPrefix("ERROR: invalid payment amounts")).toBe("invalid payment amounts");
  });
});

describe("amendOrderPaymentRefusal", () => {
  it.each([
    "admin access required",
    "invalid payment amounts",
    "order not found",
    "A payment is being recorded for this order. Finish it before changing the price.",
    "A deposit payment is still being confirmed in Zoho Books. Open the invoice workspace and reconcile it before changing the price or deposit.",
    "A payment is still being recorded for this order. Refresh and reconcile it before changing the price or deposit.",
    "Void the deposit instead of setting it to S$0.",
  ])("passes the deliberate refusal %s through verbatim", (message) => {
    expect(amendOrderPaymentRefusal(new Error(`error: ${message}`))).toBe(message);
  });

  it("passes the paid-price floor refusal through with its amount", () => {
    const message = "The price can't go below what has been paid (S$2,365.00).";
    expect(amendOrderPaymentRefusal(new Error(message))).toBe(message);
  });

  it("passes the projected-overpayment refusal through with both amounts", () => {
    const message = "This change would leave S$1100.00 recorded in payments against a S$1000.00 order. Lower the deposit or void a payment first.";
    expect(amendOrderPaymentRefusal(new Error(message))).toBe(message);
  });

  it("passes the Zoho deposit refusal through with its payment number", () => {
    const message = "This deposit is Zoho payment P-000123. Correct it in Zoho Books.";
    expect(amendOrderPaymentRefusal(new Error(message))).toBe(message);
  });

  it("maps the one-in-flight unique violation to the refresh wording", () => {
    expect(amendOrderPaymentRefusal({
      code: "23505",
      constraint: "order_payments_one_in_flight",
      message: "duplicate key value violates unique constraint \"order_payments_one_in_flight\"",
    })).toBe("Another payment is being recorded for this order. Refresh.");
  });

  it("does not expose unrelated database errors", () => {
    expect(amendOrderPaymentRefusal(new Error("duplicate key value violates unique constraint \"other_key\""))).toBeNull();
    expect(amendOrderPaymentRefusal({ code: "23505", constraint: "other_key", message: "duplicate key" })).toBeNull();
    expect(amendOrderPaymentRefusal(new Error("connection terminated"))).toBeNull();
  });
});
