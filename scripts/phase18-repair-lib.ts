// Pure helpers for scripts/phase18-repair.ts: strict argument parsing (E-S6)
// and the step-4 default decision rule (PM-B3). Kept in their own module, free
// of dotenv and database imports, so they can be unit-tested.

import os from "node:os";
import path from "node:path";

export type RepairStep = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type RepairMode = "dry" | "rehearse" | "execute";

const VALUE_FLAGS = ["--step", "--db-url", "--report-dir"] as const;
const SWITCH_FLAGS = ["--execute", "--rehearse", "--yes", "--production"] as const;

/**
 * Strict argument parsing (E-S6). Every argument must be a known flag; value
 * flags take the NEXT argument (the `--flag=value` form, a positional URL or a
 * typo is refused), so a run can never silently fall back to .env
 * (production) because an argument was ignored. A non-local target with
 * --yes also needs an explicit --production.
 */
export function parseRepairArgs(argv: readonly string[], env: { DATABASE_URL?: string }, cwd: string) {
  const args = argv.slice(2);
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      if (values.has(arg)) throw new Error(`${arg} was given twice`);
      values.set(arg, value);
      index += 1;
    } else if ((SWITCH_FLAGS as readonly string[]).includes(arg)) {
      switches.add(arg);
    } else if (arg.startsWith("--") && arg.includes("=")) {
      throw new Error(`Unexpected argument ${JSON.stringify(arg)}: pass the value as a separate argument (${arg.split("=")[0]} <value>)`);
    } else {
      throw new Error(`Unexpected argument ${JSON.stringify(arg)}. Known flags: ${[...VALUE_FLAGS, ...SWITCH_FLAGS].join(", ")}`);
    }
  }
  const stepRaw = values.get("--step");
  if (!["1", "2", "3", "4", "5", "6", "7"].includes(stepRaw ?? "")) throw new Error("Pass --step 1, 2, 3, 4, 5, 6 or 7");
  const execute = switches.has("--execute");
  const rehearse = switches.has("--rehearse");
  if (execute && rehearse) throw new Error("Choose either --execute or --rehearse, not both");
  const dbUrl = values.get("--db-url") ?? env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is not set; pass --db-url");
  const local = isLocalUrl(dbUrl);
  const yes = switches.has("--yes");
  if (!local && yes && !switches.has("--production")) {
    throw new Error("Refusing an unattended run (--yes) against a non-local database without --production.");
  }
  const reportDir = values.get("--report-dir")
    ?? path.join(os.homedir(), "drapeworks-private", "phase18", ...(local ? ["local"] : []));
  if (path.resolve(reportDir).startsWith(path.resolve(cwd))) {
    throw new Error("The report contains names and must live outside the repository");
  }
  return {
    step: Number(stepRaw) as RepairStep,
    mode: (execute ? "execute" : rehearse ? "rehearse" : "dry") as RepairMode,
    yes,
    dbUrl,
    local,
    reportDir,
  };
}

export function isLocalUrl(connectionString: string): boolean {
  try {
    const host = new URL(connectionString).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export type Step4Choice = "decline" | "carry";

const DAY_MS = 24 * 60 * 60 * 1000;
// PM-B3: a live quote this recent is still being worked; carry it into the
// customer's open lead instead of declining it.
const RECENT_QUOTE_MS = 60 * DAY_MS;

/**
 * PM-B3 default for a live quote that would be filed into an earlier
 * enquiry: carry it into the current enquiry when the customer's lead is
 * open AND the quote belongs to that enquiry (created on/after its start) or
 * is recent (last 60 days); otherwise decline it. Always overridable per row.
 */
export function step4Default(input: { leadOpen: boolean; quoteCreatedAt: Date; cycleStart: Date; now: Date }): { choice: Step4Choice; why: string } {
  if (!input.leadOpen) return { choice: "decline", why: "the lead is closed" };
  if (input.quoteCreatedAt.getTime() >= input.cycleStart.getTime()) {
    return { choice: "carry", why: "the lead is open and the quote was created during its current enquiry" };
  }
  if (input.now.getTime() - input.quoteCreatedAt.getTime() <= RECENT_QUOTE_MS) {
    return { choice: "carry", why: "the lead is open and the quote is less than 60 days old" };
  }
  return { choice: "decline", why: "the quote is older than 60 days and predates the lead's current enquiry" };
}

