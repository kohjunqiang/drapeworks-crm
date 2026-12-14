import { describe, expect, it } from "vitest";

import { parseRepairArgs, step4Default } from "../../../scripts/phase18-repair-lib";

const LOCAL = "postgresql://127.0.0.1:55439/drapeworks_priority_local";
const REMOTE = "postgresql://repair.example.invalid:5432/postgres";
const CWD = "/work/repo";
const argv = (...args: string[]) => ["node", "phase18-repair.ts", ...args];

describe("parseRepairArgs (E-S6)", () => {
  it("parses a local dry run with an explicit report dir", () => {
    const parsed = parseRepairArgs(argv("--step", "4", "--db-url", LOCAL, "--report-dir", "/private/reports"), {}, CWD);
    expect(parsed).toMatchObject({ step: 4, mode: "dry", yes: false, dbUrl: LOCAL, local: true, reportDir: "/private/reports" });
  });

  it("refuses the --flag=value form instead of silently ignoring it", () => {
    expect(() => parseRepairArgs(argv("--step", "3", `--db-url=${LOCAL}`), { DATABASE_URL: REMOTE }, CWD))
      .toThrow(/separate argument/);
  });

  it("refuses a positional URL and unknown flags", () => {
    expect(() => parseRepairArgs(argv("--step", "3", LOCAL), { DATABASE_URL: REMOTE }, CWD)).toThrow(/Unexpected argument/);
    expect(() => parseRepairArgs(argv("--step", "3", "--dburl", LOCAL), { DATABASE_URL: REMOTE }, CWD)).toThrow(/Unexpected argument/);
    expect(() => parseRepairArgs(argv("--step", "3", "--execut"), { DATABASE_URL: REMOTE }, CWD)).toThrow(/Unexpected argument/);
  });

  it("refuses a value flag with no value or given twice", () => {
    expect(() => parseRepairArgs(argv("--step", "3", "--db-url"), {}, CWD)).toThrow(/needs a value/);
    expect(() => parseRepairArgs(argv("--step", "3", "--db-url", "--execute"), {}, CWD)).toThrow(/needs a value/);
    expect(() => parseRepairArgs(argv("--step", "3", "--step", "4", "--db-url", LOCAL), {}, CWD)).toThrow(/twice/);
  });

  it("requires --production for an unattended run against a non-local database", () => {
    expect(() => parseRepairArgs(argv("--step", "5", "--execute", "--yes"), { DATABASE_URL: REMOTE }, CWD))
      .toThrow(/--production/);
    expect(() => parseRepairArgs(argv("--step", "5", "--execute", "--yes", "--db-url", REMOTE), {}, CWD))
      .toThrow(/--production/);
    const parsed = parseRepairArgs(argv("--step", "5", "--execute", "--yes", "--production"), { DATABASE_URL: REMOTE }, "/elsewhere");
    expect(parsed).toMatchObject({ mode: "execute", yes: true, local: false, dbUrl: REMOTE });
  });

  it("allows --yes against the local cluster without --production", () => {
    const parsed = parseRepairArgs(argv("--step", "5", "--execute", "--yes", "--db-url", LOCAL, "--report-dir", "/private/r"), {}, CWD);
    expect(parsed).toMatchObject({ mode: "execute", yes: true, local: true });
  });

  it("accepts step 6 (18C payments) with the same local-target rules", () => {
    const parsed = parseRepairArgs(argv("--step", "6", "--rehearse", "--db-url", LOCAL, "--report-dir", "/private/r"), {}, CWD);
    expect(parsed).toMatchObject({ step: 6, mode: "rehearse", local: true });
  });

  it("still refuses an unknown step, both modes at once, and a report inside the repository", () => {
    expect(() => parseRepairArgs(argv("--step", "8", "--db-url", LOCAL), {}, CWD)).toThrow("Pass --step 1, 2, 3, 4, 5, 6 or 7");
    expect(() => parseRepairArgs(argv("--step", "0", "--db-url", LOCAL), {}, CWD)).toThrow(/--step/);
    expect(() => parseRepairArgs(argv("--step", "3", "--execute", "--rehearse", "--db-url", LOCAL), {}, CWD)).toThrow(/either/);
    expect(() => parseRepairArgs(argv("--step", "3", "--db-url", LOCAL, "--report-dir", `${CWD}/reports`), {}, CWD)).toThrow(/outside the repository/);
  });
});

describe("step4Default (PM-B3)", () => {
  const now = new Date("2026-12-14T04:00:00Z");
  const days = (n: number) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);

  it("carries a quote created during the open lead's current enquiry", () => {
    expect(step4Default({ leadOpen: true, quoteCreatedAt: days(90), cycleStart: days(120), now }).choice).toBe("carry");
  });

  it("carries a recent quote even when it predates the current enquiry", () => {
    expect(step4Default({ leadOpen: true, quoteCreatedAt: days(59), cycleStart: days(10), now }).choice).toBe("carry");
  });

  it("declines a stale quote that predates the open lead's current enquiry", () => {
    const decided = step4Default({ leadOpen: true, quoteCreatedAt: days(61), cycleStart: days(10), now });
    expect(decided.choice).toBe("decline");
    expect(decided.why).toMatch(/older than 60 days/);
  });

  it("declines when the customer's lead is closed, however recent the quote", () => {
    const decided = step4Default({ leadOpen: false, quoteCreatedAt: days(1), cycleStart: days(30), now });
    expect(decided).toEqual({ choice: "decline", why: "the lead is closed" });
  });
});
