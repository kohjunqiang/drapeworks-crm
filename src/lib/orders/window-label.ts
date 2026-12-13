/**
 * Every window-specific document (PO, manufacture, install) calls a window by
 * the consultant's location label when one exists, and falls back to the
 * legacy positional "Window N" otherwise.
 */
export function windowLabel(position: number, label?: string | null): string {
  const trimmed = label?.trim();
  return trimmed || `Window ${position + 1}`;
}

/**
 * The mesh counterpart: a panel is called by the consultant's window name when
 * one exists, and by the positional "Panel N" the mesh documents have always
 * used otherwise — so an unnamed panel reads exactly as it did before naming.
 */
export function meshPanelLabel(position: number, label?: string | null): string {
  const trimmed = label?.trim();
  return trimmed || `Panel ${position + 1}`;
}
