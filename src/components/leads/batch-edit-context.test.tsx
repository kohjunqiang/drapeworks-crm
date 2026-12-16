import { describe, expect, it, vi } from "vitest";
import { BATCH_DRAFT_MAX_AGE_MS, BATCH_EDITABLE_FIELDS, type BatchDraftValues } from "@/lib/leads/batch-draft";
import { gridSnapshotsMatch, legacyDraftContexts, persistGridDraft, readStoredGrid, runSafeCardModeTransition } from "./batch-edit-context";

const iso = "2026-12-15T02:00:00.123Z";
const exact = "2026-12-15 02:00:00.123456+00";
const baseline = Object.fromEntries(BATCH_EDITABLE_FIELDS.map(field => [field, ""])) as BatchDraftValues;
const values = { ...baseline, action_detail: "Draft remark" };
const now = Date.parse("2026-12-15T03:00:00Z");

describe("lead grid loading", () => {
  const target = { id: "one", expected_updated_at: exact, grid_updated_at: iso };
  const snapshot = { id: "one", updated_at: iso, is_archived: false };

  it("matches snapshots using the existing Grid ISO version independently of precise selection", () => {
    expect(gridSnapshotsMatch([target], [snapshot])).toBe(true);
    expect(gridSnapshotsMatch([target], [{ ...snapshot, updated_at: exact }])).toBe(false);
  });

  it("rejects incomplete, inaccessible and stale snapshots", () => {
    expect(gridSnapshotsMatch([target, { ...target, id: "two" }], [snapshot])).toBe(false);
    expect(gridSnapshotsMatch([target], [{ ...snapshot, id: "two" }])).toBe(false);
    expect(gridSnapshotsMatch([target], [{ ...snapshot, is_archived: true }])).toBe(false);
    expect(gridSnapshotsMatch([target], [{ ...snapshot, updated_at: "2026-12-15T02:00:01.123Z" }])).toBe(false);
  });
});

describe("card selection mode guards", () => {
  it("blocks enter and exit transitions while a write is pending or the Grid is active", () => {
    const transition = vi.fn();
    expect(runSafeCardModeTransition(false, false, transition)).toBe(true);
    expect(transition).toHaveBeenCalledTimes(1);

    transition.mockClear();
    expect(runSafeCardModeTransition(true, false, transition)).toBe(false);
    expect(runSafeCardModeTransition(false, true, transition)).toBe(false);
    expect(runSafeCardModeTransition(true, true, transition)).toBe(false);
    expect(transition).not.toHaveBeenCalled();
  });
});

describe("lead grid draft recovery", () => {
  it("checks the old bare Team queue key after the exact key only on explicit, unfiltered Team pages", () => {
    expect(legacyDraftContexts("view=work")).toEqual(["view=work", ""]);
    expect(legacyDraftContexts("page=2&view=work")).toEqual(["view=work", ""]);
    expect(legacyDraftContexts("")).toEqual([]);
    expect(legacyDraftContexts("view=work&owner=me")).toEqual(["owner=me&view=work"]);
    expect(legacyDraftContexts("view=work&due=Overdue")).toEqual(["due=Overdue&view=work"]);
  });
  it("preserves both versions and only returns actual valid drafts", () => {
    const saved = { baseline, values, updatedAt: iso, exactVersion: exact };
    const raw = JSON.stringify({
      savedAt: now - 100,
      order: ["one", "one", "clean", "invalid", "unversioned"],
      entries: {
        one: saved,
        clean: { ...saved, values: baseline },
        invalid: { ...saved, values: { action_detail: "incomplete" } },
        unversioned: { ...saved, exactVersion: undefined },
      },
    });
    expect(readStoredGrid(raw, now)).toEqual({ entries: { one: saved }, order: ["one"] });
  });

  it("limits legacy recovery to the requested page", () => {
    const legacy = (id: string, page: number) => ({ baseline, values, snapshot: { id, updated_at: iso }, page });
    const raw = JSON.stringify({
      savedAt: now, order: ["one", "two"], entries: { one: legacy("one", 1), two: legacy("two", 2) },
    });
    expect(readStoredGrid(raw, now, 1)?.order).toEqual(["one"]);
    expect(readStoredGrid(raw, now, 2)?.order).toEqual(["two"]);
    expect(readStoredGrid(raw, now)).toBeNull();
    expect(readStoredGrid(raw, now + BATCH_DRAFT_MAX_AGE_MS + 1, 1)).toBeNull();
  });
});

describe("keeping a grid draft", () => {
  const draft = { one: { baseline, values, updatedAt: iso, exactVersion: exact } };
  const legacy = { key: "legacy", ids: ["one"] };
  const legacyRaw = JSON.stringify({ order: ["one", "two"], entries: { one: { draft: 1 }, two: { draft: 2 } }, savedAt: now });

  it("refuses to close with an unpersisted draft and preserves the legacy copy if promotion throws", () => {
    const storage = {
      getItem: vi.fn(() => legacyRaw),
      setItem: vi.fn(() => { throw new DOMException("Storage full", "QuotaExceededError"); }),
      removeItem: vi.fn(),
    };
    expect(persistGridDraft(() => storage, "current-page", draft, now, legacy)).toBe(false);
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith("current-page", expect.stringContaining("Draft remark"));
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(draft.one.values.action_detail).toBe("Draft remark");
  });

  it("stores the replacement before removing only the promoted legacy entries", () => {
    const data = new Map([["legacy", legacyRaw]]);
    const storage = {
      getItem: vi.fn((key: string) => data.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => { data.set(key, value); }),
      removeItem: vi.fn((key: string) => { data.delete(key); }),
    };
    expect(persistGridDraft(() => storage, "current-page", draft, now, legacy)).toBe(true);
    expect(storage.setItem).toHaveBeenNthCalledWith(1, "current-page", expect.stringContaining("Draft remark"));
    expect(JSON.parse(data.get("legacy") ?? "null")).toEqual({ order: ["two"], entries: { two: { draft: 2 } }, savedAt: now });
    expect(readStoredGrid(data.get("current-page") ?? null, now)?.entries).toEqual(draft);
  });

  it("counts a draft as persisted if only cleanup of the legacy copy fails", () => {
    const data = new Map([["legacy", legacyRaw]]);
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === "legacy") throw new DOMException("Unavailable", "SecurityError");
        data.set(key, value);
      },
      removeItem: vi.fn(),
    };
    expect(persistGridDraft(() => storage, "current-page", draft, now, legacy)).toBe(true);
    expect(data.get("legacy")).toBe(legacyRaw);
    expect(readStoredGrid(data.get("current-page") ?? null, now)?.entries).toEqual(draft);
  });
});
