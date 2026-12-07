import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

// Concurrency contract for the catalogue-selection guard. The READ COMMITTED
// race the reviewer caught — validate Active outside the transaction, write
// after an archive lands — is closed structurally: the guard only accepts a
// Transaction, takes the catalogue SHARE lock itself, and reads the persisted
// window snapshot on the same trx. These assertions pin that wiring so an
// unrelated caller can't quietly bypass it later.

const actionsSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../actions/orders.ts"),
  "utf8",
);

describe("assertCurtainSelectionsAllowed — transaction wiring", () => {
  it("is only ever called on a transaction handle, never the global db", () => {
    const calls = actionsSource.match(/assertCurtainSelectionsAllowed\(/g) ?? [];
    // One definition + three call sites (create, update, draft).
    expect(calls.length).toBe(4);
    expect(actionsSource).not.toMatch(/assertCurtainSelectionsAllowed\(db/);
    expect(
      actionsSource.match(/assertCurtainSelectionsAllowed\(trx/g)?.length,
    ).toBe(3);
  });

  it("every call site sits inside a transaction.execute callback", () => {
    const trxBlocks = actionsSource.split(/\.transaction\(\)\.execute/);
    const callsInside = trxBlocks
      .slice(1)
      .filter((block) => block.includes("assertCurtainSelectionsAllowed(trx"));
    // All three call sites live after a .transaction().execute split point.
    expect(callsInside.length).toBe(3);
    // No call appears before the first transaction block either.
    expect(trxBlocks[0]).not.toContain("assertCurtainSelectionsAllowed(trx");
  });

  it("takes the catalogue SHARE lock on the trx — the race cannot reopen", () => {
    expect(actionsSource).toContain(
      "lock table public.curtain_types, public.curtain_series in share mode",
    );
    // The lock statement executes on trx (inside the transaction), not db.
    const lockLine = actionsSource
      .split("\n")
      .find((l) => l.includes("in share mode"));
    expect(lockLine).toContain(".execute(");
    const lockBlock = actionsSource.slice(
      actionsSource.indexOf("lock table public.curtain_types"),
      actionsSource.indexOf("lock table public.curtain_types") + 120,
    );
    expect(lockBlock).toContain("trx");
  });

  it("reconcile holds the stricter lock — the pair serialise", () => {
    const scriptSource = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../scripts/refresh-curtain-catalogue.ts",
      ),
      "utf8",
    );
    expect(scriptSource.toLowerCase()).toContain("share row exclusive");
    expect(scriptSource).toContain("pg_advisory_xact_lock");

    const blindScriptSource = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../scripts/refresh-blind-catalogue.ts",
      ),
      "utf8",
    );
    expect(blindScriptSource.toLowerCase()).toContain("share row exclusive");
    expect(blindScriptSource).toContain("pg_advisory_xact_lock");
  });
});
