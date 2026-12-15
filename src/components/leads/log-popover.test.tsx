import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchLeadLog, LogPopover } from "./log-popover";
import type { LeadCellRecord } from "./lead-cell";
import type { LeadLogSaveInput, LeadLogSaveResult } from "@/lib/validation/lead-log";

const mocks = vi.hoisted(() => ({ saveLeadLog: vi.fn() }));
vi.mock("@/lib/actions/lead-log", () => ({ saveLeadLog: mocks.saveLeadLog }));
vi.mock("@/components/leads/batch-edit-context", () => ({ useBatchEdit: () => null }));

const version = "2026-12-15 10:00:00.123456+08";
const lead: LeadCellRecord = {
  id: "00000000-0000-4000-8000-000000000042", name: "Test lead",
  version, funnel_stage: "Book Appointment", last_outcome: null,
  next_action_date: null, owner_id: null, remark: null,
};
const input: LeadLogSaveInput = {
  lead_id: lead.id, expected_updated_at: version, last_outcome: "No Response",
  date: { kind: "set", next_action_date: "2026-12-17" }, note: "Call on Thursday",
};

beforeEach(() => vi.resetAllMocks());

describe("quick Log", () => {
  it("renders a direct Log trigger for open leads without dispatching on render", () => {
    const open = renderToStaticMarkup(<LogPopover lead={lead} today="2026-12-15"/>);
    expect(open).toContain('aria-label="Log interaction for Test lead"');
    expect(open).toContain('aria-haspopup="dialog"');
    expect(mocks.saveLeadLog).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(<LogPopover lead={{ ...lead, funnel_stage: "Won" }} today="2026-12-15"/>)).toBe("");
  });

  it("dispatches one chosen date with the selected outcome and note, even on a double tap", async () => {
    let settle: (value: LeadLogSaveResult) => void = () => undefined;
    mocks.saveLeadLog.mockReturnValue(new Promise<LeadLogSaveResult>(resolve => { settle = resolve; }));
    let busy = false;
    const gate = {
      beginWrite: () => {
        if (busy) return false;
        busy = true;
        return true;
      },
      finishWrite: vi.fn(() => { busy = false; }),
    };
    const onResult = vi.fn();
    const first = dispatchLeadLog(input, gate, onResult);
    await dispatchLeadLog(input, gate, onResult);
    await vi.waitFor(() => expect(mocks.saveLeadLog).toHaveBeenCalledExactlyOnceWith(input));
    expect(gate.finishWrite).not.toHaveBeenCalled();
    settle({ ok: true, lead_id: lead.id, interaction_id: "contact", updated_at: version });
    await first;
    expect(onResult).toHaveBeenCalledOnce();
    expect(gate.finishWrite).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("reports uncertain results for timeline review without retrying or refreshing implicitly", async () => {
    mocks.saveLeadLog.mockRejectedValueOnce(new Error("transport failure"));
    const gate = { beginWrite: vi.fn(() => true), finishWrite: vi.fn() };
    const onResult = vi.fn();
    await dispatchLeadLog({ ...input, date: { kind: "keep" } }, gate, onResult);
    expect(mocks.saveLeadLog).toHaveBeenCalledExactlyOnceWith({ ...input, date: { kind: "keep" } });
    expect(onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, code: "save", error: expect.stringContaining("Check the lead timeline"),
    }));
    expect(gate.finishWrite).toHaveBeenCalledExactlyOnceWith(false);
  });
});
