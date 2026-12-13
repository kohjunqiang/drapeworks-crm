import { meshPanelLabel } from "./window-label";

// The quotation line description the team used to type by hand for a mesh
// order: one bullet per panel naming the room (and the window, when the room
// has more than one or the consultant named it) and how it draws.
//
// Pure and deterministic so the detail page can compute it server-side and the
// quotation workspace can offer it as a default and a "Fill from rooms" reset.
// Notes, sizes and category are deliberately left out — the consultant edits
// the text freely before it goes to Zoho Books.

export const MESH_DESCRIPTION_HEADER =
  "For the following rooms and configurations,";

/** Zoho Books / quotationLineSchema limit on a line description. */
export const MESH_DESCRIPTION_MAX_CHARS = 2000;

// A measured split snaps to a named fraction only when it is this close to
// it; anything further is described in centimetres instead.
const SPLIT_SNAP_TOLERANCE = 0.02;

const FRACTIONS: ReadonlyArray<{ value: number; text: string; rest: string }> = [
  { value: 1 / 4, text: "1/4", rest: "3/4" },
  { value: 1 / 3, text: "1/3", rest: "2/3" },
  { value: 1 / 2, text: "1/2", rest: "1/2" },
  { value: 2 / 3, text: "2/3", rest: "1/3" },
  { value: 3 / 4, text: "3/4", rest: "1/4" },
];

const SINGLE_DRAW_TEXT: Record<string, string> = {
  "Single Left": "Single draw left",
  "Single Right": "Single draw right",
  "Single Top": "Single draw top",
  "Single Bottom": "Single draw bottom",
};

export type MeshDescriptionRoom = {
  id: string;
  label: string;
  position: number;
};

export type MeshDescriptionPanel = {
  room_id: string;
  position: number;
  label: string | null;
  draw: string | null;
  split_left_cm: number | null;
  split_right_cm: number | null;
};

// Room and window names are written verbatim; only line breaks and runs of
// whitespace collapse, because each panel must stay on its own bullet line.
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function formatCm(value: number): string {
  return `${Math.round(value * 100) / 100} cm`;
}

function doubleDrawText(left: number | null, right: number | null): string {
  if (left == null || right == null || left <= 0 || right <= 0) {
    return "Double draw";
  }
  const ratio = left / (left + right);
  let best: (typeof FRACTIONS)[number] | null = null;
  for (const fraction of FRACTIONS) {
    const distance = Math.abs(ratio - fraction.value);
    if (
      distance <= SPLIT_SNAP_TOLERANCE &&
      (!best || distance < Math.abs(ratio - best.value))
    ) {
      best = fraction;
    }
  }
  if (!best) {
    return `Double draw, left ${formatCm(left)}, right ${formatCm(right)}`;
  }
  if (best.value === 1 / 2) return "Double draw, equal halves";
  return `Double draw, left ${best.text}, right ${best.rest}`;
}

/** How one panel draws, in the words the customer quotation uses. */
export function meshDrawDescription(panel: {
  draw: string | null;
  split_left_cm: number | null;
  split_right_cm: number | null;
}): string {
  if (!panel.draw) return "Draw not set";
  if (panel.draw === "Double") {
    return doubleDrawText(panel.split_left_cm, panel.split_right_cm);
  }
  return SINGLE_DRAW_TEXT[panel.draw] ?? panel.draw;
}

/**
 * The generated description, or "" when the order has no panels. Rooms are
 * listed by room position and panels by panel position. Never ends in
 * whitespace and never exceeds 2000 characters: when it would, whole trailing
 * bullet lines are dropped so no line is cut mid-way.
 */
export function buildMeshQuotationDescription(
  rooms: readonly MeshDescriptionRoom[],
  panels: readonly MeshDescriptionPanel[],
): string {
  const bullets: string[] = [];
  const orderedRooms = [...rooms].sort((a, b) => a.position - b.position);
  for (const room of orderedRooms) {
    const roomPanels = panels
      .filter((panel) => panel.room_id === room.id)
      .sort((a, b) => a.position - b.position);
    const roomLabel = oneLine(room.label);
    roomPanels.forEach((panel, index) => {
      const name = oneLine(panel.label ?? "");
      const where =
        name || roomPanels.length > 1
          ? `${roomLabel} - ${meshPanelLabel(index, name)}`
          : roomLabel;
      bullets.push(`- ${where}: ${meshDrawDescription(panel)}`);
    });
  }
  if (bullets.length === 0) return "";

  const lines = [MESH_DESCRIPTION_HEADER];
  let length = MESH_DESCRIPTION_HEADER.length;
  for (const bullet of bullets) {
    const next = length + 1 + bullet.length;
    if (next > MESH_DESCRIPTION_MAX_CHARS) break;
    lines.push(bullet);
    length = next;
  }
  return lines.join("\n");
}

/**
 * The description a quotation line takes when a Zoho catalogue item is picked.
 * A mesh line keeps what is already written (typically the generated room
 * summary) rather than losing it to the item's stock text; curtain lines, and
 * mesh lines with an empty description, take the item's description as before.
 */
export function catalogueItemDescription(
  productLine: "curtain" | "mesh",
  current: string,
  itemDescription: string,
): string {
  return productLine === "mesh" && current.trim() !== ""
    ? current
    : itemDescription;
}
