import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  loadQuoteValidDaysDefault: vi.fn(),
  loadCurrentQuotesByLead: vi.fn(),
}));

vi.mock("./current-quotes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./current-quotes")>();
  return {
    ...actual,
    loadQuoteValidDaysDefault: mocks.loadQuoteValidDaysDefault,
    loadCurrentQuotesByLead: mocks.loadCurrentQuotesByLead,
  };
});

import type { CurrentQuote } from "./current-quotes";
import { loadTeamPipeline } from "./team-pipeline";

const quote = (overrides: Partial<CurrentQuote>): CurrentQuote => ({
  id: "order-1",
  displayId: "DW-2026-0001",
  productLine: "curtain",
  consultantId: null,
  status: "sent",
  sentAt: "2026-12-01",
  validUntil: "2026-12-08",
  totalCents: 180_000,
  ...overrides,
});

function executorReturning(rows: Array<{ id: string; funnel_stage: string; lead_status: string; estimated_value_cents: number | null }>) {
  const chain = {
    select: vi.fn(() => chain),
    where: vi.fn(() => chain),
    execute: vi.fn(async () => rows),
  };
  return {
    executor: { selectFrom: vi.fn(() => chain) } as unknown as NonNullable<Parameters<typeof loadTeamPipeline>[0]>,
    chain,
  };
}

describe("loadTeamPipeline", () => {
  it("uses live sent quotes before estimates and keeps pre plus post equal to total", async () => {
    const rows = [
      { id: "pre", funnel_stage: "Qualify Lead", lead_status: "Active", estimated_value_cents: 100_000 },
      { id: "post", funnel_stage: "Send Quotation", lead_status: "Active", estimated_value_cents: 70_000 },
    ];
    const { executor, chain } = executorReturning(rows);
    const quotes = [
      quote({ totalCents: 180_000 }),
      quote({ id: "draft", status: "draft", sentAt: null, validUntil: null, totalCents: 999_999 }),
    ];
    mocks.loadQuoteValidDaysDefault.mockResolvedValue(7);
    mocks.loadCurrentQuotesByLead.mockResolvedValue(new Map([["pre", quotes]]));

    const result = await loadTeamPipeline(executor);

    expect(chain.select).toHaveBeenCalledWith(["id", "funnel_stage", "lead_status", "estimated_value_cents"]);
    expect(mocks.loadQuoteValidDaysDefault).toHaveBeenCalledWith(executor);
    expect(mocks.loadCurrentQuotesByLead).toHaveBeenCalledWith(executor, ["pre", "post"], 7);
    expect(result).toEqual({ preAppointmentCents: 180_000, postAppointmentCents: 70_000, totalCents: 250_000 });
    expect(result.preAppointmentCents + result.postAppointmentCents).toBe(result.totalCents);
  });
});
