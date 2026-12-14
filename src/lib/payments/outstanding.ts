export function isOutstandingListRow(row: {
  stage: string;
  currentStatus: string;
  legacy: boolean;
  outstandingCents: number;
  inFlight: boolean;
}): boolean {
  if (row.stage !== "order" || row.legacy) return false;
  if (row.inFlight) return true;
  return row.outstandingCents > 0 && ["installation_completed", "completed"].includes(row.currentStatus);
}
