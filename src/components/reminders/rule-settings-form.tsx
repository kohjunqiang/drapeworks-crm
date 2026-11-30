"use client";

import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";

import { saveReminderRuleConfigs } from "@/lib/actions/reminders";
import type { ReminderRuleView } from "@/lib/reminders/engine";
import {
  REMINDERS_CHANGED_EVENT,
  type ReminderRuleKey,
} from "@/lib/reminders/rules";

type DraftRule = {
  enabled: boolean;
  delayDays: string;
  repeat: boolean;
  repeatDays: string;
};

type Drafts = Record<ReminderRuleKey, DraftRule>;

function toDrafts(rules: ReminderRuleView[]): Drafts {
  const drafts = {} as Drafts;
  for (const rule of rules) {
    drafts[rule.key] = {
      enabled: rule.enabled,
      delayDays: String(rule.delayDays),
      repeat: rule.repeatDays !== null,
      repeatDays: String(rule.repeatDays ?? 7),
    };
  }
  return drafts;
}

const inputClass =
  "h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:bg-slate-50 disabled:text-slate-400";

/**
 * Admin timing config: enable, delay days, repeat days. Entries are kept on
 * validation or save failure — nothing the admin typed is thrown away.
 */
export function ReminderRuleSettingsForm({
  rules,
}: {
  rules: ReminderRuleView[];
}) {
  const [drafts, setDrafts] = useState<Drafts>(() => toDrafts(rules));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  const functionGroups = useMemo(() => {
    const groups: { label: string; rules: ReminderRuleView[] }[] = [
      { label: "Pre-sales", rules: [] },
      { label: "Post-sales", rules: [] },
    ];
    for (const rule of rules) {
      groups[rule.fn === "presales" ? 0 : 1].rules.push(rule);
    }
    return groups;
  }, [rules]);

  function update(key: ReminderRuleKey, patch: Partial<DraftRule>) {
    setSaved(false);
    setDrafts((d) => ({ ...d, [key]: { ...d[key], ...patch } }));
    setErrors((e) => {
      const next = { ...e };
      delete next[key];
      return next;
    });
  }

  function validate(): { key: ReminderRuleKey; message: string }[] {
    const problems: { key: ReminderRuleKey; message: string }[] = [];
    for (const rule of rules) {
      const d = drafts[rule.key];
      // Turning a rule off is always allowed: a disabled rule saves its last
      // persisted timing values, so an unfinished or invalid timing draft
      // can never block disabling.
      if (!d.enabled) continue;
      if (!/^\d+$/.test(d.delayDays.trim())) {
        problems.push({
          key: rule.key,
          message: "Delay must be a whole number of days (0 or more)",
        });
        continue;
      }
      if (d.repeat && !/^[1-9]\d*$/.test(d.repeatDays.trim())) {
        problems.push({
          key: rule.key,
          message: "Repeat must be a whole number of days (1 or more)",
        });
      }
    }
    return problems;
  }

  function handleSave() {
    const problems = validate();
    if (problems.length > 0) {
      const next: Record<string, string> = {};
      for (const p of problems) next[p.key] = p.message;
      setErrors(next);
      setSaved(false);
      return;
    }
    startTransition(async () => {
      try {
        await saveReminderRuleConfigs({
          rules: rules.map((rule) => {
            const d = drafts[rule.key];
            if (!d.enabled) {
              return {
                key: rule.key,
                enabled: false,
                delayDays: rule.delayDays,
                repeatDays: rule.repeatDays,
              };
            }
            return {
              key: rule.key,
              enabled: true,
              delayDays: Number(d.delayDays),
              repeatDays: d.repeat ? Number(d.repeatDays) : null,
            };
          }),
        });
        setSaved(true);
        window.dispatchEvent(new CustomEvent(REMINDERS_CHANGED_EVENT));
      } catch (e) {
        setSaved(false);
        toast.error(
          e instanceof Error ? e.message : "Could not save reminder settings",
        );
      }
    });
  }

  return (
    <div>
      {functionGroups.map((group) =>
        group.rules.length === 0 ? null : (
          <section key={group.label} className="mb-8">
            <h2 className="mb-3 text-sm font-semibold text-slate-600">
              {group.label}
            </h2>
            <div className="grid gap-4 lg:grid-cols-2">
              {group.rules.map((rule) => {
                const d = drafts[rule.key];
                return (
                  <div
                    key={rule.key}
                    className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="text-sm font-semibold text-slate-900">
                          {rule.label}
                        </h3>
                        <p className="mt-1 text-xs leading-5 text-slate-500">
                          {rule.description}
                        </p>
                      </div>
                      <label className="flex shrink-0 items-center gap-2 text-xs font-medium text-slate-700">
                        <input
                          type="checkbox"
                          checked={d.enabled}
                          onChange={(e) =>
                            update(rule.key, { enabled: e.target.checked })
                          }
                          disabled={pending}
                          className="h-4 w-4 rounded border-slate-300 accent-teal-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                        />
                        Enabled
                      </label>
                    </div>
                    <div className="mt-4 grid grid-cols-2 gap-3">
                      <label className="block">
                        <span className="mb-1 block text-xs font-medium text-slate-600">
                          Delay (days)
                        </span>
                        <input
                          type="number"
                          min={0}
                          step={1}
                          inputMode="numeric"
                          value={d.delayDays}
                          onChange={(e) =>
                            update(rule.key, { delayDays: e.target.value })
                          }
                          disabled={pending || !d.enabled}
                          className={inputClass}
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-xs font-medium text-slate-600">
                          Repeat every (days)
                        </span>
                        <input
                          type="number"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          value={d.repeatDays}
                          onChange={(e) =>
                            update(rule.key, { repeatDays: e.target.value })
                          }
                          disabled={pending || !d.enabled || !d.repeat}
                          className={inputClass}
                        />
                      </label>
                    </div>
                    <label className="mt-3 flex items-center gap-2 text-xs font-medium text-slate-700">
                      <input
                        type="checkbox"
                        checked={d.repeat}
                        onChange={(e) =>
                          update(rule.key, { repeat: e.target.checked })
                        }
                        disabled={pending || !d.enabled}
                        className="h-4 w-4 rounded border-slate-300 accent-teal-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                      />
                      Repeat until the work advances
                    </label>
                    {errors[rule.key] && (
                      <p role="alert" className="mt-3 text-xs text-red-600">
                        {errors[rule.key]}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ),
      )}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={handleSave}
          disabled={pending}
          className="inline-flex h-10 items-center justify-center rounded-lg bg-teal-600 px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 disabled:opacity-50"
        >
          {pending ? "Saving…" : "Save settings"}
        </button>
        <span aria-live="polite" className="text-sm">
          {saved && <span className="text-teal-700">Saved</span>}
        </span>
      </div>
    </div>
  );
}
