"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { saveLeadRemark } from "@/lib/actions/leads-remark";
import { useLeadBulkSelection } from "@/components/leads/bulk-selection";

type RemarkSurface = "table" | "card";

type RemarkCellSnapshot = {
  leadId: string;
  leadName: string;
  text: string | null;
  version: string;
  surface: RemarkSurface;
};

type RemarkDraft = RemarkCellSnapshot & {
  draft: string;
  originalText: string | null;
  expectedUpdatedAt: string;
  saving: boolean;
  error: string | null;
};

type SavedRemark = { text: string | null; version: string; baseVersion: string };

type RemarkEditingContextValue = {
  drafts: Record<string, RemarkDraft>;
  savedCells: Record<string, SavedRemark>;
  registerCell: (cell: RemarkCellSnapshot) => () => void;
  clearSavedCell: (key: string) => void;
  startRemark: (cell: RemarkCellSnapshot) => void;
  updateRemarkDraft: (key: string, draft: string) => void;
  cancelRemark: (key: string) => void;
  saveRemark: (key: string, moveNext?: boolean) => Promise<void>;
};

const RemarkEditingContext = createContext<RemarkEditingContextValue | null>(null);
const REMARK_TOAST_POSITION = { position: "top-center" } as const;

const remarkKey = (surface: RemarkSurface, leadId: string) => `${surface}:${leadId}`;
const trimmedOrNull = (value: string | null) => {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
};
const withoutKey = (drafts: Record<string, RemarkDraft>, key: string) => {
  if (!drafts[key]) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
};
const elementVisible = (element: HTMLElement) => element.getClientRects().length > 0;

const postgresVersionMicros = (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-])(\d{2})(?::?(\d{2}))?$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction = "", sign, offsetHour, offsetMinute = "0"] = match;
  const offsetMs = (sign === "+" ? 1 : -1) * (Number(offsetHour) * 60 + Number(offsetMinute)) * 60_000;
  return (Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) - offsetMs) * 1000 + Number(fraction.padEnd(6, "0"));
};
const comparePostgresVersions = (left: string, right: string) => {
  const a = postgresVersionMicros(left);
  const b = postgresVersionMicros(right);
  if (a === null || b === null) return null;
  return a < b ? -1 : a > b ? 1 : 0;
};

export function RemarkEditingProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const selection = useLeadBulkSelection();
  const beginWrite = selection?.beginWrite;
  const finishWrite = selection?.finishWrite;
  const busy = selection?.busy ?? false;
  const [drafts, setDrafts] = useState<Record<string, RemarkDraft>>({});
  const [savedCells, setSavedCells] = useState<Record<string, SavedRemark>>({});
  const draftsRef = useRef(drafts);
  const cellsRef = useRef(new Map<string, RemarkCellSnapshot>());
  const savingRef = useRef(new Set<string>());
  const pendingFocus = useRef<{ key: string; edit: boolean } | null>(null);

  useEffect(() => { draftsRef.current = drafts; }, [drafts]);

  const registerCell = useCallback((cell: RemarkCellSnapshot) => {
    const key = remarkKey(cell.surface, cell.leadId);
    const current = cellsRef.current.get(key);
    if (!current) cellsRef.current.set(key, cell);
    else {
      const comparison = comparePostgresVersions(current.version, cell.version);
      if (comparison === null) {
        if (current.version === cell.version) cellsRef.current.set(key, cell);
      } else if (comparison > 0) cellsRef.current.set(key, { ...cell, text: current.text, version: current.version });
      else cellsRef.current.set(key, cell);
    }
    return () => { cellsRef.current.delete(key); };
  }, []);

  const updateRegisteredCells = useCallback((leadId: string, text: string | null, version: string, baseVersion: string) => {
    const keys = (["table", "card"] as const).map(itemSurface => remarkKey(itemSurface, leadId)).filter(key => cellsRef.current.has(key));
    for (const key of keys) {
      const cell = cellsRef.current.get(key);
      if (cell) cellsRef.current.set(key, { ...cell, text, version });
    }
    setSavedCells(current => {
      const next = { ...current };
      for (const key of keys) next[key] = { text, version, baseVersion };
      return next;
    });
  }, []);

  const clearSavedCell = useCallback((key: string) => {
    setSavedCells(current => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const focusInput = useCallback((key: string) => {
    let attempts = 0;
    const attempt = () => {
      const input = document.querySelector<HTMLTextAreaElement>(`[data-remark-input-key="${CSS.escape(key)}"]`);
      if (input) { input.focus(); return; }
      attempts += 1;
      if (attempts < 4) window.requestAnimationFrame(attempt);
    };
    window.requestAnimationFrame(attempt);
  }, []);

  const startRemark = useCallback((snapshot: RemarkCellSnapshot) => {
    const key = remarkKey(snapshot.surface, snapshot.leadId);
    const cell = cellsRef.current.get(key) ?? snapshot;
    setDrafts(current => current[key] ? current : {
      ...current,
      [key]: {
        ...cell,
        draft: cell.text ?? "",
        originalText: cell.text,
        expectedUpdatedAt: cell.version,
        saving: false,
        error: null,
      },
    });
    focusInput(key);
  }, [focusInput]);

  const updateRemarkDraft = useCallback((key: string, draft: string) => {
    setDrafts(current => current[key] ? { ...current, [key]: { ...current[key], draft, error: null } } : current);
  }, []);

  const cancelRemark = useCallback((key: string) => {
    setDrafts(current => withoutKey(current, key));
  }, []);

  const findNextVisibleCell = useCallback((draft: RemarkDraft) => {
    const cells = Array.from(document.querySelectorAll<HTMLElement>("[data-remark-cell]"))
      .filter(element => element.dataset.remarkSurface === draft.surface && elementVisible(element));
    const index = cells.findIndex(element => element.dataset.remarkLeadId === draft.leadId);
    const next = index >= 0 ? cells[index + 1] : undefined;
    return next?.dataset.remarkLeadId ? remarkKey(draft.surface, next.dataset.remarkLeadId) : null;
  }, []);

  const openCell = useCallback((key: string) => {
    const cell = cellsRef.current.get(key);
    const elements = document.querySelectorAll<HTMLElement>(`[data-remark-key="${CSS.escape(key)}"]`);
    if (cell && [...elements].some(elementVisible)) startRemark(cell);
    else document.getElementById("lead-results-heading")?.focus({ preventScroll: true });
  }, [startRemark]);

  useEffect(() => {
    if (busy || !pendingFocus.current) return;
    const frame = window.requestAnimationFrame(() => {
      const target = pendingFocus.current;
      pendingFocus.current = null;
      if (target?.edit) openCell(target.key);
      else if (target) {
        const visible = [...document.querySelectorAll<HTMLElement>(`[data-remark-key="${CSS.escape(target.key)}"] button`)].find(elementVisible);
        (visible ?? document.getElementById("lead-results-heading"))?.focus({ preventScroll: true });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [busy, openCell]);

  const undoRemark = useCallback(async (args: {
    leadId: string; leadName: string; text: string | null; expectedUpdatedAt: string;
  }) => {
    if (beginWrite && !beginWrite()) {
      toast.error("Finish the current lead update before using Undo.", REMARK_TOAST_POSITION);
      return;
    }
    let refresh = false;
    try {
      const result = await saveLeadRemark({
        lead_id: args.leadId,
        expected_updated_at: args.expectedUpdatedAt,
        action_detail: args.text,
      });
      if (result.ok) {
        refresh = true;
        updateRegisteredCells(args.leadId, result.action_detail, result.updated_at, args.expectedUpdatedAt);
        toast.success(`Remark restored · ${args.leadName}`, { ...REMARK_TOAST_POSITION, duration: 4000 });
        return;
      }
      toast.error(`Could not undo the remark for ${args.leadName}. ${result.error}`, REMARK_TOAST_POSITION);
    } catch {
      refresh = true;
      toast.error(`Could not undo the remark for ${args.leadName}. Try again.`, REMARK_TOAST_POSITION);
    } finally {
      if (finishWrite) finishWrite(refresh);
      else if (refresh) router.refresh();
    }
  }, [beginWrite, finishWrite, router, updateRegisteredCells]);

  const saveRemark = useCallback(async (key: string, moveNext = false) => {
    const draft = draftsRef.current[key];
    if (!draft || savingRef.current.has(key)) return;
    const nextText = trimmedOrNull(draft.draft);
    const nextCellKey = moveNext ? findNextVisibleCell(draft) : null;
    if (nextText === trimmedOrNull(draft.originalText)) {
      cancelRemark(key);
      if (nextCellKey) openCell(nextCellKey);
      return;
    }
    if (beginWrite && !beginWrite()) return;

    savingRef.current.add(key);
    setDrafts(current => current[key] ? { ...current, [key]: { ...current[key], saving: true, error: null } } : current);
    let result: Awaited<ReturnType<typeof saveLeadRemark>>;
    try {
      result = await saveLeadRemark({
        lead_id: draft.leadId,
        expected_updated_at: draft.expectedUpdatedAt,
        action_detail: nextText,
      });
    } catch {
      result = { ok: false, code: "save", error: "Could not save the remark. Try again." };
    }
    savingRef.current.delete(key);

    if (result.ok) {
      updateRegisteredCells(draft.leadId, result.action_detail, result.updated_at, draft.expectedUpdatedAt);
      setDrafts(current => withoutKey(current, key));
      toast.success(`Remark saved · ${draft.leadName}`, {
        ...REMARK_TOAST_POSITION,
        duration: 8000,
        actionButtonStyle: { minHeight: 44, minWidth: 44 },
        action: {
          label: "Undo",
          onClick: () => void undoRemark({
            leadId: draft.leadId,
            leadName: draft.leadName,
            text: draft.originalText,
            expectedUpdatedAt: result.updated_at,
          }),
        },
      });
      if (finishWrite) {
        pendingFocus.current = nextCellKey ? { key: nextCellKey, edit: true } : { key, edit: false };
        finishWrite();
      } else {
        if (nextCellKey) openCell(nextCellKey);
        router.refresh();
      }
      return;
    }

    setDrafts(current => current[key] ? { ...current, [key]: { ...current[key], saving: false, error: result.error } } : current);
    finishWrite?.(false);
    focusInput(key);
    toast.error(result.error, REMARK_TOAST_POSITION);
  }, [beginWrite, cancelRemark, findNextVisibleCell, finishWrite, focusInput, openCell, router, undoRemark, updateRegisteredCells]);

  const value = useMemo<RemarkEditingContextValue>(() => ({
    drafts, savedCells, registerCell, clearSavedCell, startRemark, updateRemarkDraft, cancelRemark, saveRemark,
  }), [drafts, savedCells, registerCell, clearSavedCell, startRemark, updateRemarkDraft, cancelRemark, saveRemark]);

  return <RemarkEditingContext.Provider value={value}>{children}</RemarkEditingContext.Provider>;
}

function useRemarkEditing() {
  const context = useContext(RemarkEditingContext);
  if (!context) throw new Error("RemarkCell must be used inside RemarkEditingProvider");
  return context;
}

export function RemarkCell({ leadId, leadName, text, version, surface }: {
  leadId: string;
  leadName: string;
  text: string | null;
  version: string;
  surface: RemarkSurface;
}) {
  const remarkEditing = useRemarkEditing();
  const selection = useLeadBulkSelection();
  const locked = Boolean(selection?.busy || selection?.gridActive);
  const key = remarkKey(surface, leadId);
  const edit = remarkEditing.drafts[key];
  const saved = remarkEditing.savedCells[key];
  const versionComparison = saved ? comparePostgresVersions(version, saved.version) : null;
  const useSavedValue = !!saved && (versionComparison === null ? saved.baseVersion === version : versionComparison < 0);
  const savedCaughtUp = !!saved && (versionComparison === null ? saved.version === version : versionComparison >= 0);
  const displayText = useSavedValue && saved ? saved.text : text;
  const displayVersion = useSavedValue && saved ? saved.version : version;
  const inputId = `remark-${surface}-${leadId}`;
  const errorId = `${inputId}-error`;

  const registerCell = remarkEditing.registerCell;
  const clearSavedCell = remarkEditing.clearSavedCell;
  useEffect(() => registerCell({ leadId, leadName, text, version, surface }), [registerCell, leadId, leadName, text, version, surface]);
  useEffect(() => {
    if (savedCaughtUp) clearSavedCell(key);
  }, [savedCaughtUp, clearSavedCell, key]);

  return <div className="min-w-0" data-remark-cell="true" data-remark-lead-id={leadId} data-remark-surface={surface} data-remark-key={key}>
    {edit ? <>
      <div className="flex min-w-0 items-start gap-1">
        <label htmlFor={inputId} className="sr-only">Remark for {leadName}</label>
        <textarea
          id={inputId}
          data-remark-input-key={key}
          rows={1}
          value={edit.draft}
          disabled={edit.saving || locked}
          onChange={event => remarkEditing.updateRemarkDraft(key, event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void remarkEditing.saveRemark(key); }
            else if (event.key === "Escape") { event.preventDefault(); remarkEditing.cancelRemark(key); }
            else if (event.key === "Tab") { event.preventDefault(); void remarkEditing.saveRemark(key, true); }
          }}
          placeholder="Type a remark…"
          aria-invalid={edit.error ? true : undefined}
          aria-describedby={edit.error ? errorId : undefined}
          className="field-sizing-content min-h-11 max-h-48 min-w-0 flex-1 resize-none rounded-md border border-teal-400 px-2 py-3 text-xs leading-5 ring-2 ring-teal-100 focus:border-teal-600 focus:outline-none focus:ring-teal-200 disabled:opacity-60"
        />
        <button
          type="button"
          disabled={edit.saving || locked}
          onClick={() => void remarkEditing.saveRemark(key)}
          aria-label={`Save remark for ${leadName}`}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-teal-600 text-white hover:bg-teal-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:opacity-50"
        >✓</button>
        <button
          type="button"
          disabled={edit.saving || locked}
          onClick={() => remarkEditing.cancelRemark(key)}
          aria-label={`Cancel remark edit for ${leadName}`}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:opacity-50"
        >✕</button>
      </div>
      {edit.error ? <p id={errorId} className="mt-1 text-[11px] text-red-600">{edit.error}</p> : null}
    </> : <button
      type="button"
      disabled={locked}
      onClick={() => remarkEditing.startRemark({ leadId, leadName, text: displayText, version: displayVersion, surface })}
      aria-label={`${displayText ? "Edit" : "Add"} remark for ${leadName}`}
      title={displayText ?? undefined}
      className="group flex min-h-11 w-full items-center justify-between gap-1 rounded-md px-1.5 py-1.5 text-left hover:bg-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:opacity-50 min-[1100px]:min-h-8"
    >
      <span className={`min-w-0 flex-1 ${surface === "table" ? "truncate" : "break-words whitespace-pre-wrap"} ${displayText ? "text-slate-700" : "text-slate-400"}`}>{displayText || "+ Add remark"}</span>
      <span aria-hidden="true" className="shrink-0 text-slate-300 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">✎</span>
    </button>}
  </div>;
}
