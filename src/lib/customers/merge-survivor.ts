// Spec 21b: when two customers' leads merge into enquiries of one lead and
// exactly one of them is open, the open one continues — the admin does not get
// to pick the closed lead as the survivor. Kept free of database imports so
// the merge dialog can lock its radios with the same rule the action enforces.

export const MERGE_SURVIVOR_LOCKED_MESSAGE =
  "The open enquiry continues; the closed one becomes an earlier enquiry of it.";

/** The lead that must survive (exactly one of two open), else null (admin picks). */
export function lockedSurvivorLeadId(enquiries: ReadonlyArray<{ leadId: string; open: boolean }>): string | null {
  if (enquiries.length !== 2) return null;
  const open = enquiries.filter((enquiry) => enquiry.open);
  return open.length === 1 ? open[0].leadId : null;
}
