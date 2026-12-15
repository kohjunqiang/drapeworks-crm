import { describe, expect, it } from "vitest";
import { deriveActionRequired, deriveDueStatus } from "./funnel-engine";
import { toSgDate } from "./sg-date";
import { ACTIVE_QUEUE_EXCLUDED_STAGES, LEAD_WORKSPACE_PRESETS, currentLeadWorkspacePreset, leadWorkspaceHref, resolveLeadWorkspaceParams, resolveWorkspaceOwner, selectedFilterValues, validFilterDate, workspaceFilterChips, workspaceFilterParams } from "./workspace-filters";

const paramsForHref = (href: string) => resolveLeadWorkspaceParams(Object.fromEntries(new URL(href, "https://crm.test").searchParams));

describe("Workspace URLs", () => {
  it.each(Object.entries(LEAD_WORKSPACE_PRESETS))("round-trips the %s preset", (key, preset) => {
    const params = paramsForHref(preset.href);
    expect(currentLeadWorkspacePreset(params)).toBe(key);
    expect(paramsForHref(leadWorkspaceHref(params))).toEqual(params);
  });

  it("keeps the default My queue on page, page size and sort links", () => {
    const bare = resolveLeadWorkspaceParams({});
    expect(currentLeadWorkspacePreset(bare)).toBe("my");
    const paged = paramsForHref(leadWorkspaceHref(bare, { page: "2" }));
    expect(paged).toEqual({ view: "work", owner: "me", page: "2" });
    const resized = paramsForHref(leadWorkspaceHref(paged, { page: undefined, pageSize: "50" }));
    const sorted = paramsForHref(leadWorkspaceHref(resized, { sort: "initiated", order: "asc" }));
    expect(sorted).toEqual({ view: "work", owner: "me", pageSize: "50", sort: "initiated", order: "asc" });
    expect(currentLeadWorkspacePreset(sorted)).toBe("my");
  });

  it("does not add viewer assignment to an explicit team queue or an existing filter-only link", () => {
    expect(resolveLeadWorkspaceParams({ view: "work" })).toEqual({ view: "work" });
    expect(resolveLeadWorkspaceParams({ q: " Jane ", pageSize: "10" })).toEqual({ view: "work", q: " Jane ", pageSize: "10" });
    expect(resolveLeadWorkspaceParams({ stage: "Book Appointment" })).toEqual({ view: "work", stage: "Book Appointment" });
  });

  it("preserves All just-created and Analytics period deep links", () => {
    const created = paramsForHref("/leads?view=all&created=new-id");
    expect(created).toEqual({ view: "all", created: "new-id" });
    expect(currentLeadWorkspacePreset(created)).toBe("all");
    expect(leadWorkspaceHref(created, { page: "2" })).toBe("/leads?view=all&created=new-id&page=2");
    const period = paramsForHref("/leads?view=analytics&month=all");
    expect(period).toEqual({ view: "analytics", month: "all" });
    expect(currentLeadWorkspacePreset(period)).toBe("analytics");
  });

  it("does not mark a preset current when its scope has additional filters", () => {
    const params = paramsForHref("/leads?view=work&owner=me&due=Overdue&q=Alice");
    expect(currentLeadWorkspacePreset(params)).toBeUndefined();
    expect(paramsForHref(LEAD_WORKSPACE_PRESETS.overdue.href)).toEqual({ view: "work", due: "Overdue" });
    expect(paramsForHref(LEAD_WORKSPACE_PRESETS.today.href).due).toBe("Due Today");
  });

  it("canonicalizes the old needs-owner alias and gives an explicit owner precedence", () => {
    const unassigned = resolveLeadWorkspaceParams({ needs_owner: "1" });
    expect(unassigned).toEqual({ view: "work", owner: "unassigned" });
    expect(currentLeadWorkspacePreset(unassigned)).toBe("unassigned");
    expect(resolveLeadWorkspaceParams({ needs_owner: "1", owner: "me" })).toEqual({ view: "work", owner: "me" });
  });

  it("resolves shared My queue URLs against the viewer and accepts historical owners", () => {
    const { owner } = paramsForHref(LEAD_WORKSPACE_PRESETS.my.href);
    const profiles = [{ id: "retired", is_active: false }];
    expect(resolveWorkspaceOwner(owner, "first-viewer", profiles)).toBe("first-viewer");
    expect(resolveWorkspaceOwner(owner, "second-viewer", profiles)).toBe("second-viewer");
    expect(resolveWorkspaceOwner("retired", "first-viewer", profiles)).toBe("retired");
    expect(resolveWorkspaceOwner("unassigned", "first-viewer", profiles)).toBe("unassigned");
    expect(resolveWorkspaceOwner("unknown", "first-viewer", profiles)).toBeUndefined();
  });

  it("uses active stages and Singapore due categories for queue presets", () => {
    const beforeMidnight = toSgDate(new Date("2026-12-14T15:59:59Z"));
    const today = toSgDate(new Date("2026-12-14T16:00:00Z"));
    const dueFor = (stage: Parameters<typeof deriveActionRequired>[0]["funnel_stage"], outcome: Parameters<typeof deriveActionRequired>[0]["last_outcome"], date: string | null, currentDate = today) => deriveDueStatus(
      deriveActionRequired({ funnel_stage: stage, last_outcome: outcome, next_action_date: date }, currentDate), date, currentDate,
    );
    expect(ACTIVE_QUEUE_EXCLUDED_STAGES).toEqual(["Won", "Lost", "Not Qualified"]);
    expect(dueFor("Book Appointment", "No Response", "2026-12-14", beforeMidnight)).toBe("Due Today");
    expect(dueFor("Book Appointment", "No Response", "2026-12-14")).toBe("Overdue");
    expect(dueFor("Qualify Lead", "Customer Declined", null)).toBe("Closed");
    expect(dueFor("Collect Deposit", "Customer Confirmed", null)).toBe("No Date");
    expect(dueFor("Book Appointment", "Customer Replied", null)).toBe("Due Today");
    expect(dueFor("Send Quotation", null, null)).toBe("Due Today");
  });
});

describe("Workspace applied filters", () => {
  it("does not claim invalid filters are applied", () => {
    expect(workspaceFilterChips({ view: "work", stage: "invalid", owner: "missing", due: "nope", created_from: "2026-02-30" }, [])).toEqual([]);
  });
  it("shows direction, stage, outcome, action and due selections", () => {
    expect(workspaceFilterChips({ view: "work", direction: "Inbound", stage: "Qualify Lead", outcome: "Customer Replied", action: "Reply Required", due: "Overdue" }, []).map(filter => filter.key)).toEqual(["direction", "stage", "outcome", "action", "due"]);
  });
  it("shows each valid stage as a removable choice without duplicates", () => {
    expect(selectedFilterValues("Qualify Lead,Book Appointment,invalid,Qualify Lead", ["Qualify Lead", "Book Appointment"])).toEqual(["Qualify Lead", "Book Appointment"]);
    expect(workspaceFilterChips({ view: "work", stage: "Qualify Lead,Book Appointment,invalid,Qualify Lead" }, [])).toEqual([
      { key: "stage", label: "Stage", value: "Qualify Lead", choice: "Qualify Lead" },
      { key: "stage", label: "Stage", value: "Book Appointment", choice: "Book Appointment" },
    ]);
  });
  it("hides implicit Owner Me until My queue has additional filters", () => {
    const mine = paramsForHref(LEAD_WORKSPACE_PRESETS.my.href);
    expect(workspaceFilterChips(mine, [])).toEqual([]);
    expect(workspaceFilterChips({ ...mine, due: "Overdue" }, [])).toContainEqual({ key: "owner", label: "Owner", value: "Me" });
  });
  it("shows every date range boundary independently", () => {
    const params = Object.fromEntries(["created", "initiated", "contact", "next"].flatMap(key => [[`${key}_from`, "2026-08-01"], [`${key}_to`, "2026-08-31"]]));
    expect(workspaceFilterChips({ ...params, view: "all" }, [])).toHaveLength(8);
  });
  it("labels ownership and text filters", () => {
    expect(workspaceFilterChips({ view: "work", owner: "one", detail: " Call back ", q: " Jane " }, [{ id: "one", full_name: "Owner One" }])).toEqual([
      { key: "q", label: "Search", value: "Jane" },
      { key: "owner", label: "Owner", value: "Owner One" },
      { key: "detail", label: "Remark", value: "Call back" },
    ]);
  });
  it("merges pending search with a quick filter and preserves independent filters", () => {
    const start = paramsForHref("/leads?view=work&owner=me&priority=A&next_to=2026-12-15&page=3&sort=next&pageSize=10");
    const next = workspaceFilterParams(start, " Jane Ong ", { stage: "Book Appointment,Qualify Lead" });
    expect(next).toEqual({ view: "work", owner: "me", priority: "A", next_to: "2026-12-15", sort: "next", pageSize: "10", q: "Jane Ong", stage: "Book Appointment,Qualify Lead" });
    expect(workspaceFilterParams(next, " Jane Ong ", { q: undefined, owner: undefined })).toEqual({ view: "work", priority: "A", next_to: "2026-12-15", sort: "next", pageSize: "10", stage: "Book Appointment,Qualify Lead" });
  });
  it.each(["2026-02-30", "2026-13-01", "today", "2026-1-1"])("rejects invalid date %s", value => expect(validFilterDate(value)).toBe(false));
  it("accepts a valid leap date", () => expect(validFilterDate("2028-02-29")).toBe(true));
});
