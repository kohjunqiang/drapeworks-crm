import { PRIORITY_CLASSES } from "./priority";
import { CONTACT_CHANNELS, FUNNEL_STAGES, LEAD_DIRECTIONS, LEAD_OUTCOMES, LEAD_SOURCES, LEAD_STATUSES, PRIMARY_PRODUCTS } from "./funnel-types";

export const ACTIVE_QUEUE_EXCLUDED_STAGES = ["Won", "Lost", "Not Qualified"] as const;

export const LEAD_WORKSPACE_PRESETS = {
  my: { label: "My queue", href: "/leads?view=work&owner=me", description: "Open leads assigned to you." },
  overdue: { label: "Overdue", href: "/leads?view=work&due=Overdue", description: "Team leads past their next action date." },
  today: { label: "Due today", href: "/leads?view=work&due=Due+Today", description: "Team leads with a follow-up due today." },
  unassigned: { label: "Unassigned", href: "/leads?view=work&owner=unassigned", description: "Team leads waiting for an owner." },
  closing: { label: "Needs closing", href: "/leads?view=work&due=Closed", description: "Team leads awaiting formal closure." },
  all: { label: "All", href: "/leads?view=all", description: "Open and closed leads across the team." },
  team: { label: "Team queue", href: "/leads?view=work", description: "Open leads across the team." },
  analytics: { label: "Analytics", href: "/leads?view=analytics", description: "Monthly lead conversion and sales performance." },
} as const;
export type LeadWorkspacePreset = keyof typeof LEAD_WORKSPACE_PRESETS;
export type LeadWorkspaceView = "work" | "all" | "analytics";
export type LeadWorkspaceParams = Record<string, string | undefined> & { view: LeadWorkspaceView };

export function resolveLeadWorkspaceParams(raw: Record<string, string | string[] | undefined>): LeadWorkspaceParams {
  const query: Record<string, string> = Object.fromEntries(Object.entries(raw).flatMap(([key, input]) => {
    const value = Array.isArray(input) ? input[0] : input;
    return value ? [[key, value]] : [];
  }));
  const view = query.view === "analytics" || query.view === "all" ? query.view : "work";
  if (Object.keys(query).length === 0) query.owner = "me";
  if (query.needs_owner === "1" && !query.owner) query.owner = "unassigned";
  delete query.needs_owner;
  return { ...query, view };
}

function leadWorkspaceQuery(params: LeadWorkspaceParams, updates: Record<string, string | undefined> = {}): URLSearchParams {
  const query = new URLSearchParams({ view: params.view });
  for (const [key, value] of Object.entries({ ...params, ...updates })) {
    if (value) query.set(key, value);
    else query.delete(key);
  }
  return query;
}

export function leadWorkspaceHref(params: LeadWorkspaceParams, updates?: Record<string, string | undefined>): string {
  return `/leads?${leadWorkspaceQuery(params, updates).toString()}`;
}

export function workspaceFilterParams(params: LeadWorkspaceParams, search: string, updates: Record<string, string | undefined> = {}): LeadWorkspaceParams {
  return resolveLeadWorkspaceParams({ ...params, q: search.trim(), ...updates, page: undefined });
}

export function workspaceQueryKey(params: LeadWorkspaceParams): string {
  const query = leadWorkspaceQuery(params);
  query.sort();
  return query.toString();
}

export function currentLeadWorkspacePreset(params: LeadWorkspaceParams): LeadWorkspacePreset | undefined {
  if (params.view === "analytics") return "analytics";
  const query = leadWorkspaceQuery(params);
  for (const key of ["page", "pageSize", "sort", "order"]) query.delete(key);
  if (params.view === "all") query.delete("created");
  query.sort();
  return (Object.keys(LEAD_WORKSPACE_PRESETS) as LeadWorkspacePreset[]).find(key => {
    const preset = new URLSearchParams(LEAD_WORKSPACE_PRESETS[key].href.split("?")[1]);
    preset.sort();
    return preset.toString() === query.toString();
  });
}

export function resolveWorkspaceOwner(owner: string | undefined, viewerId: string, owners: readonly { id: string }[]): string | undefined {
  if (owner === "me") return viewerId;
  if (owner === "unassigned" || owners.some(person => person.id === owner)) return owner;
  return undefined;
}

export const ACTION_FILTERS = ["Reply Required", "Follow-Up", "Awaiting Customer", "Resolve Appointment Barrier", "Book Appointment", "Confirm / Attend Appointment", "Send Quotation", "Push for Deposit", "Push for Decision", "Resolve Closing Barrier", "Nurture Lead", "Activate Lead", "Qualify Lead", "Closed", "Won"] as const;
export const DUE_FILTERS = ["Overdue", "Due Today", "Upcoming", "No Date", "Closed"] as const;
export const FILTER_SELECTS = [
  { key: "priority", label: "Priority", values: PRIORITY_CLASSES },
  { key: "direction", label: "Inbound / Outbound", values: LEAD_DIRECTIONS },
  { key: "stage", label: "Funnel Stage", values: FUNNEL_STAGES },
  { key: "status", label: "Lead Status", values: LEAD_STATUSES },
  { key: "outcome", label: "Last Contact Outcome", values: LEAD_OUTCOMES },
  { key: "action", label: "Action Required", values: ACTION_FILTERS },
  { key: "due", label: "Due Status", values: DUE_FILTERS },
  { key: "channel", label: "Contact Channel", values: CONTACT_CHANNELS },
  { key: "source", label: "Lead Source", values: LEAD_SOURCES },
  { key: "product", label: "Product", values: PRIMARY_PRODUCTS },
] as const;
export const FILTER_DATES = [
  { key: "created", label: "Created Date" },
  { key: "initiated", label: "Initiated Date" },
  { key: "contact", label: "Last Contact Date" },
  { key: "next", label: "Next Action Date" },
] as const;
export const validFilterDate = (value: string | undefined): value is string => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export function selectedFilterValues(value: string | undefined, allowed: readonly string[]) {
  if (!value) return [];
  return [...new Set(value.split(",").map(item => item.trim()).filter(item => allowed.includes(item)))];
}
export function workspaceProductLabel(value: string): string {
  if (value === "Curtains / Blinds") return "Curtains & Blinds (legacy)";
  return value === "Both" ? "Both (legacy)" : value;
}

export type WorkspaceFilterChip = { key: string; label: string; value?: string; choice?: string };

export function workspaceFilterChips(params: LeadWorkspaceParams, owners: readonly { id: string; full_name: string | null }[]): WorkspaceFilterChip[] {
  const fields = FILTER_SELECTS.map(field => ({ ...field, label: field.key === "stage" ? "Stage" : field.key === "due" ? "Due" : field.label }));
  const chips: WorkspaceFilterChip[] = [];
  if (params.q?.trim()) chips.push({ key: "q", label: "Search", value: params.q.trim() });
  if (params.owner === "me" && currentLeadWorkspacePreset(params) !== "my") chips.push({ key: "owner", label: "Owner", value: "Me" });
  if (params.owner === "unassigned") chips.push({ key: "owner", label: "Owner", value: "Unassigned" });
  const owner = owners.find(person => person.id === params.owner);
  if (owner) chips.push({ key: "owner", label: "Owner", value: owner.full_name ?? "Unnamed" });
  for (const field of fields) {
    const multi = field.key === "stage" || field.key === "priority";
    const values = multi ? selectedFilterValues(params[field.key], field.values) : field.values.filter(value => value === params[field.key]);
    for (const value of values) chips.push({
      key: field.key,
      label: field.label,
      value: field.key === "product" ? workspaceProductLabel(value) : value,
      choice: multi ? value : undefined,
    });
  }
  for (const field of FILTER_DATES) for (const bound of ["from", "to"]) {
    const key = `${field.key}_${bound}`;
    if (validFilterDate(params[key])) chips.push({ key, label: `${field.label} ${bound}`, value: params[key] });
  }
  if (params.detail?.trim()) chips.push({ key: "detail", label: "Remark", value: params.detail.trim() });
  if (params.needs_review === "1") chips.push({ key: "needs_review", label: "Needs review" });
  return chips;
}
