// Everything the Chinese purchase order (采购订单) prints, derived from the
// frozen manufacturing measurements.
//
// Pure on purpose, and for a specific reason: the reconciliation screen previews
// the documents and the generate action writes them. If those two derived their
// own rows they could disagree — a preview showing four windows while the PDF
// carries three — and the difference would only surface on a cutting table in
// Shenzhen. Same shape as manufacture/preconditions.ts: hand it already-loaded
// rows, get back what to render plus what is wrong with it.
//
// NOTHING HERE READS THE DATABASE, THE CLOCK OR THE FILESYSTEM.
//
// The arithmetic is checked against resource/documents/40 Omar 957B
// Tampines_{Day,Night,Blinds} PO.pdf, which are the only specification it has.

import type { FreightMode, RoomType } from "@/lib/db/schema";
import { scaleDoubleDrawSplit } from "@/lib/manufacture/double-draw-split";
import type { SFoldBeads } from "@/lib/manufacture/sfold-beads";
import { windowLabel } from "@/lib/orders/window-label";

import { SIDE_INSTALLATION_NOTE_CN } from "./track-options";
import type { MeshPoRow } from "./mesh-build";

/** The singleton procurement_settings row, as the document needs it. */
export type PoSettings = {
  companyName: string;
  companyUen: string;
  addressLine1: string;
  addressLine2: string;
  phone: string;
  wechat: string;
  website: string;
  curtainStyleCn: string | null;
  heatSettingCn: string | null;
  floorClearanceCm: number | null;
};

/** A vendor's 供应商 block. Every contact field is optional; see `problems`. */
export type PoVendor = {
  id: string;
  name: string;
  nameCn: string | null;
  addressCn: string | null;
  phone: string | null;
  internalRef: string | null;
};

/**
 * One covering, which is one row of the table.
 *
 * NOT one window: a window carrying both a day and a night curtain is two
 * coverings, and on the Omar order those two went to different vendors and so
 * onto different documents. The caller splits windows into coverings; this
 * module only ever groups.
 */
export type PoLine = {
  /** Stable id for the covering — used only for the caller's own bookkeeping. */
  lineId: string;
  /** `curtain_series.vendor_id`. Null means the series has no vendor set. */
  vendorId: string | null;
  roomId: string;
  /** The consultant's own room label, used to NAME PROBLEMS, never printed. */
  roomLabel: string;
  roomType: RoomType;
  roomPosition: number;
  /** 0-based position of the window within its room. */
  position: number;
  /** The consultant's own window label, used to NAME PROBLEMS, never printed. */
  windowName?: string | null;
  /** Decides the fourth column: fabric length for curtains, area for blinds. */
  kind: "curtain" | "blind";
  /** Determines which separate vendor document this covering belongs to. */
  category: LegacyPoCategory;
  /**
   * 窗帘款式 cell — "窗帘 Night", "纱窗 Day", "卷帘". Printed verbatim.
   *
   * Null means po_type_labels (or the blind's curtain_series.name_cn) has no
   * Chinese for this piece yet. buildPos REFUSES on null; it does not print an
   * empty cell. See the note on openingLabel.
   */
  typeLabel: string | null;
  /** 型号 cell — the catalogue label. Printed verbatim; it is a vendor's code. */
  fabricLabel: string | null;
  /** Print a prominent per-covering factory instruction in the fabric cell. */
  blackout: boolean;
  /** Whether this curtain uses an S-fold track and needs the supplier remark. */
  sFold: boolean;
  /**
   * windows.side_installation, carried on the covering. Only a blind row
   * reads it: side installation needs L-brackets for the whole cut, and a
   * blind has no rail order to say so, so the row carries the same instruction
   * the rail order prints for curtains.
   */
  sideInstallation: boolean;
  /** Raw draw direction, used to calculate runners per curtain side. */
  draw: "Double" | "Single Left" | "Single Right" | null;
  /**
   * 开法 cell — "对开 Double draw", "要罩盒 - with cover". Verbatim.
   *
   * Null means po_opening_labels has no Chinese for this draw direction. Only
   * 对开 Double draw is evidenced by the samples; Single Left and Single Right
   * are seeded NULL and wait for the business.
   */
  openingLabel: string | null;
  /** Optional measured allocation for an off-centre double draw. */
  splitLeftCm?: number | null;
  splitRightCm?: number | null;
  /**
   * The bead counts frozen at confirmation. NULL means the row predates
   * their recording — the remark then derives from the manufacturing width
   * exactly as it always has, so an already-issued document never changes.
   */
  sFoldBeads?: SFoldBeads | null;
  mfgWidthCm: number;
  mfgHeightCm: number;
};

/**
 * A row of room_type_labels: 客厅 + LR.
 *
 * `nameCn` is nullable because a row can be half-known: Service Yard's code SR
 * is evidenced by the Blinds sample, its Chinese name is not. That is the same
 * state as having no row at all — "we do not know" — and buildPos gives the two
 * the same behaviour, which is to refuse.
 */
export type PoRoomLabel = { nameCn: string | null; code: string };

/** Prefer the configured Chinese wording, but never discard known English. */
export function procurementLabel(
  labelCn: string | null | undefined,
  english: string,
): string {
  const configured = labelCn?.trim();
  return configured || english;
}

export const BLIND_CONTROL_LABEL_KEYS = {
  "Single Left": "Blind Pulley Left",
  "Single Right": "Blind Pulley Right",
} as const;

/** Blind control sides are factory pulley instructions, not curtain draws. */
export function blindControlLabel(
  draw: "Single Left" | "Single Right",
  configured: string | null | undefined,
): string {
  return procurementLabel(
    configured,
    draw === "Single Left" ? "Pulley left" : "Pulley right",
  );
}

/** Complete order roster, including rooms without windows or coverings. */
export type PoRoom = {
  id: string;
  type: RoomType;
  position: number;
  /**
   * The consultant's own label — "Bedroom 2", "Custom 99". A standard
   * numbered-bedroom label carries the room's saved number; anything else
   * falls back to order-wide position numbering.
   */
  label: string;
};

export type PoInput = {
  settings: PoSettings;
  /** orders.order_reference, snapshotted by the caller. */
  poNumber: string;
  custRef: string | null;
  /** Passed in rather than read, so the same input always builds the same PO. */
  generatedAt: Date;
  freightMode: FreightMode;
  /**
   * The default delivery_vendors row, or null when there is none. Resolved by
   * the caller: buildPos decides what to PRINT, never which address is current.
   */
  delivery: PoDelivery | null;
  /** pricing_assumptions.style_multiplier — 20000 bps is 2.0. */
  fullnessBps: number;
  vendors: readonly PoVendor[];
  roomLabels: ReadonlyMap<string, PoRoomLabel>;
  rooms: readonly PoRoom[];
  lines: readonly PoLine[];
  /** manufacture_pos.notes, per vendor — the Night sample's 都要绑带. */
  notesByDocument?: ReadonlyMap<string, string | null>;
};

/** One table row, fully formatted. The renderer prints these strings as-is. */
export type PoRow = {
  /** 房间 Room — "客厅 LR", "次卧 1 BR1". */
  room: string;
  /** 窗帘款式 Type. */
  type: string;
  /** 型号 Fabric. */
  fabric: string;
  /** Whether the fabric cell must call out 遮光 / BLACKOUT. */
  blackout: boolean;
  /** 面料米数 for curtains, 平方 for blinds — see the table's columnSet. */
  derived: string;
  /** 窗宽 Width (M). */
  widthM: string;
  /** 窗高 Height (M). */
  heightM: string;
  /** 开法 Opening. */
  opening: string;
  /** Red S-fold supplier instruction, printed in this row's Opening cell. */
  sFoldRemark?: string;
  /** Red side-installation supplier instruction, printed in this row's Opening cell. */
  sideInstallRemark?: string;
};

/**
 * A run of rows sharing a fourth column.
 *
 * Normally a document has exactly one. A vendor supplying both curtains and
 * blinds gets two, because 面料米数 and 平方 are different quantities and one
 * header cannot honestly cover both. The samples never mix, but
 * curtain_series.vendor_id permits it.
 */
export type LegacyPoTable = { columnSet: "curtain" | "blind"; rows: PoRow[] };
export type MeshPoTable = { columnSet: "mesh"; rows: MeshPoRow[] };
export type PoTable = LegacyPoTable | MeshPoTable;
export type LegacyPoCategory = "day" | "night" | "blind";
export type PoCategory = LegacyPoCategory | "mesh";

const LEGACY_SFOLD_REMARKS = new Set([
  "蛇形，待供应商确认走珠数量",
  "蛇形,待供应商确认走珠数量",
]);
const SINGLE_DRAW_OPENING = "单开 Single draw";
export const NIGHT_CURTAIN_BELT_NOTE = "都要绑带";

/** Remove the former document-level S-fold line while retaining manual notes. */
export function withoutLegacySFoldRemark(
  notes: string | null | undefined,
): string | null {
  const remaining = (notes ?? "")
    .split(/\r?\n/)
    .filter((line) => !LEGACY_SFOLD_REMARKS.has(line.trim()))
    .join("\n")
    .trim();
  return remaining || null;
}

/** Remove the former document-level side-installation line while retaining manual notes. */
export function withoutLegacySideInstallationRemark(
  notes: string | null | undefined,
): string | null {
  const remaining = (notes ?? "")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== SIDE_INSTALLATION_NOTE_CN)
    .join("\n")
    .trim();
  return remaining || null;
}

/** 订单资料 — curtain-only; blank on the Blinds sample. */
export type PoOrderDetails = {
  styleCn: string | null;
  heatSettingCn: string | null;
  fullnessLabel: string;
  floorClearanceCm: number | null;
};

/**
 * 收货地址 — where the goods go, air freight only.
 *
 * A record of its own (delivery_vendors), not four fields on the company
 * settings: the business consolidates through a forwarder, and a forwarder is
 * something you can have more than one of and change.
 *
 * Its `label` is not here. That is what WE call the address, for the admin
 * screen; the samples print these four lines and nothing else, and a company
 * name on a Chinese delivery block would be content we invented.
 */
export type PoDelivery = {
  airShippingMark: string | null;
  warehouseAddressCn: string | null;
  recipientCn: string | null;
  phone: string | null;
};

/**
 * One rendered document. Everything is already resolved and formatted so the
 * renderer decides nothing: no arithmetic, no conditionals on freight mode, no
 * "is this a curtain" in the component.
 */
export type PoDocData = {
  category: PoCategory;
  settings: PoSettings;
  vendor: PoVendor;
  poNumber: string;
  custRef: string | null;
  dateLabel: string;
  /** Null on a sea order: the block we have is the AIR one. */
  delivery: PoDelivery | null;
  /** Null when the document carries no curtains: the four labels print empty. */
  orderDetails: PoOrderDetails | null;
  tables: PoTable[];
  notes: string | null;
};

export type LegacyPoDocData = Omit<PoDocData, "category" | "tables"> & {
  category: LegacyPoCategory;
  tables: LegacyPoTable[];
};

// ── Numbers ────────────────────────────────────────────────────────────────
//
// The document is in metres to two decimals; storage is integer centimetres.
// A centimetre IS a hundredth of a metre, so every quantity below is carried as
// an integer count of hundredths and formatted once, at the end. That is not
// fastidiousness: 2.67 m × 2.5 is 6.675 exactly, but the double nearest 2.67 is
// a shade under, so multiplying the metres yields 6.67 while the centimetres
// yield 6.68. A fabric length that disagrees with the width printed beside it
// is a phone call from the factory.

/** Formats a signed integer count of hundredths as "2.74", "2.50", "0.05". */
function formatHundredths(hundredths: number): string {
  const sign = hundredths < 0 ? "-" : "";
  const abs = Math.abs(hundredths);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}${whole}.${String(frac).padStart(2, "0")}`;
}

/** 274 → "2.74". Padded to 2dp: 250 → "2.50", never "2.5". */
export function cmToM(cm: number): string {
  return formatHundredths(Math.round(cm));
}

/**
 * 面料米数 = width × fullness, in metres.
 *
 * 274 cm at 2.0 → "5.48", reproducing the Night sample.
 */
export function fabricLengthM(widthCm: number, fullnessBps: number): string {
  // widthCm is already hundredths of a metre; fullnessBps is ten-thousandths.
  return formatHundredths(Math.round((widthCm * fullnessBps) / 10_000));
}

/**
 * 平方 = width × height, in square metres.
 *
 * 205 × 120 cm → "2.46", reproducing the Blinds sample.
 */
export function sqmM(widthCm: number, heightCm: number): string {
  // cm² → hundredths of a m²: divide by 10 000 for m², multiply by 100 back.
  return formatHundredths(Math.round((widthCm * heightCm) / 100));
}

/**
 * "客厅 LR", or "次卧 1 BR1" when the type repeats within one document.
 *
 * Name first, then code — always. The Blinds sample prints "SR Service Yard"
 * the other way round, but only because that row has no Chinese at all and the
 * document fell back to the English name; the layout it would have used with a
 * Chinese name is the one every other row on every sample shows.
 *
 * TOTAL BY CONSTRUCTION: it takes a name, so it cannot be asked to render an
 * absent one. Deciding what to do about a missing label is buildPos's job.
 */
export function roomLabel(
  nameCn: string,
  code: string,
  index: number | null,
): string {
  if (!code) return index == null ? nameCn : `${nameCn} ${index}`;
  return index == null
    ? `${nameCn} ${code}`
    : `${nameCn} ${index} ${code}${index}`;
}

/** 窗帘褶皱 — 20000 bps prints as the samples' "2 倍". */
export function fullnessLabel(bps: number): string {
  const whole = Math.floor(bps / 10_000);
  const frac = String(bps % 10_000).padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac} 倍` : `${whole} 倍`;
}

/** "08 August 2026", as the samples print the date. */
export function formatPoDate(at: Date): string {
  // Singapore time: the business's day, not the server's.
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Singapore",
  }).format(at);
}

// ── Assembly ───────────────────────────────────────────────────────────────

function locate(line: PoLine): string {
  // position is 0-based in the database and 1-based on every screen. Naming
  // "window 0" sends the reader hunting for a row that is not on their page.
  return `${line.roomLabel} ${windowLabel(line.position, line.windowName)}`;
}

// The standard wordings a bedroom's label uses to carry its number — the
// form's quick-add writes "Bedroom 2", and consultants save "Bedroom 2 (kids)"
// or "BR2" themselves. The digits must end cleanly — at the label's end or
// ahead of whitespace, a parenthesis or a dash — so a fragment like
// "Bedroom 12A" or "Bedroom 2.5" can never lend half a number. Anything else
// is a custom name and is never parsed into a room number at all.
const BEDROOM_NUMBER_LABEL = /^bedroom\s+(\d+)(?=$|[\s(–—-])/i;
const BR_NUMBER_LABEL = /^br\s*(\d+)(?=$|[\s(–—-])/i;

/**
 * The room number a label explicitly claims, or null when the label is not a
 * standard numbered-bedroom wording. `raw` keeps the digits as written so a
 * refusal can quote them back.
 */
function claimedRoomNumber(label: string): { raw: string; n: number } | null {
  const match =
    BEDROOM_NUMBER_LABEL.exec(label.trim()) ?? BR_NUMBER_LABEL.exec(label.trim());
  return match ? { raw: match[1], n: Number(match[1]) } : null;
}

/**
 * Number the complete order roster before splitting by vendor or category.
 * Empty rooms count; singleton types remain unnumbered (for example 客厅 LR).
 *
 * A bedroom keeps the number its label was saved with — "Bedroom 2" prints
 * BR2 wherever it sits in room order. Explicit numbers are reserved first;
 * bedrooms without one take the smallest free positive number in room order.
 * A number two bedrooms claim, or one that is not a positive whole number, is
 * a problem — an explicit label is never silently renumbered.
 */
export function numberRooms(roster: readonly PoRoom[]): {
  indexes: Map<string, number | null>;
  problems: string[];
} {
  const problems: string[] = [];
  const byType = new Map<RoomType, PoRoom[]>();
  for (const room of roster) {
    const rooms = byType.get(room.type) ?? [];
    rooms.push(room);
    byType.set(room.type, rooms);
  }

  const indexes = new Map<string, number | null>();
  for (const [type, rooms] of byType) {
    rooms.sort((a, b) => a.position - b.position);
    if (type !== "Bedroom") {
      for (const [i, room] of rooms.entries()) {
        indexes.set(room.id, rooms.length > 1 ? i + 1 : null);
      }
      continue;
    }

    const claimed = new Map<number, PoRoom[]>();
    const unnamed: PoRoom[] = [];
    for (const room of rooms) {
      const claim = claimedRoomNumber(room.label);
      if (claim == null) {
        unnamed.push(room);
        continue;
      }
      if (!Number.isSafeInteger(claim.n) || claim.n < 1) {
        problems.push(
          `The bedroom labelled "${room.label}" claims room number ${claim.raw}, which is not a usable number. Give it a positive whole number, or rename the room, before generating.`,
        );
        indexes.set(room.id, null);
        continue;
      }
      const same = claimed.get(claim.n) ?? [];
      same.push(room);
      claimed.set(claim.n, same);
      indexes.set(room.id, claim.n);
    }

    for (const [n, same] of claimed) {
      if (same.length < 2) continue;
      for (const room of same) {
        problems.push(
          `The bedroom labelled "${room.label}" claims room number ${n}, which another bedroom on this order also claims. Rename one of them so each bedroom keeps its own number before generating.`,
        );
      }
    }

    // A singleton bedroom stays unnumbered unless its own label carries one.
    if (rooms.length === 1) {
      for (const room of unnamed) indexes.set(room.id, null);
      continue;
    }
    let next = 1;
    for (const room of unnamed) {
      while (claimed.has(next)) next++;
      claimed.set(next, [room]);
      indexes.set(room.id, next);
    }
  }
  return { indexes, problems };
}

/**
 * A line that has passed every check in buildPos, carrying the strings it will
 * print already resolved.
 *
 * Having a separate type is the point rather than ceremony: on this side of the
 * boundary nothing is nullable, so no `?? ""` downstream can quietly drop a
 * blank cell onto a cutting instruction. Everything nullable is decided ONCE,
 * in buildPos, where a missing value becomes a named problem.
 */
type ReadyLine = {
  line: PoLine;
  /** room_type_labels.name_cn, known to be present. */
  nameCn: string;
  /** room_type_labels.code. */
  code: string;
  typeLabel: string;
  openingLabel: string;
  /** curtain_types.label, verbatim, known to be present. */
  fabricLabel: string;
};

/** S-fold runners are spaced at 6 cm and supplied in even counts per leaf. */
function runnersForWidth(widthCm: number): number {
  return Math.ceil(widthCm / 12) * 2;
}

export function sFoldRunnerRemark(
  line: Pick<
    PoLine,
    "draw" | "mfgWidthCm" | "splitLeftCm" | "splitRightCm" | "sFoldBeads"
  >,
): string {
  const beads = line.sFoldBeads ?? null;
  if (line.draw !== "Double") {
    // An off-centre double draw renders as two single-draw rows; each names
    // ITS leaf's recorded count, so the two rows still sum to the pair.
    const recorded =
      beads?.kind === "single"
        ? beads.count
        : beads?.kind === "pair"
          ? line.draw === "Single Right"
            ? beads.right
            : beads.left
          : null;
    return `需要蛇形，总数${recorded ?? runnersForWidth(line.mfgWidthCm)}走珠`;
  }

  // A recorded pair drives the remark — the counts a human confirmed, not a
  // recomputation. The total is their sum, read straight off the document.
  if (beads?.kind === "pair") {
    const total = beads.left + beads.right;
    return beads.left === beads.right
      ? `需要蛇形，总数${total}走珠，单边${beads.left}走珠`
      : `需要蛇形，总数${total}走珠，左边${beads.left}走珠，右边${beads.right}走珠`;
  }
  if (beads?.kind === "single") {
    return `需要蛇形，总数${beads.count}走珠`;
  }

  let leftWidthCm = line.mfgWidthCm / 2;
  let rightWidthCm = line.mfgWidthCm / 2;
  const split = scaleDoubleDrawSplit(
    line.mfgWidthCm,
    line.splitLeftCm,
    line.splitRightCm,
  );
  if (split) {
    leftWidthCm = split.leftCm;
    rightWidthCm = split.rightCm;
  }

  const leftRunners = runnersForWidth(leftWidthCm);
  const rightRunners = runnersForWidth(rightWidthCm);
  const totalRunners = leftRunners + rightRunners;
  return leftRunners === rightRunners
    ? `需要蛇形，总数${totalRunners}走珠，单边${leftRunners}走珠`
    : `需要蛇形，总数${totalRunners}走珠，左边${leftRunners}走珠，右边${rightRunners}走珠`;
}

function toRow(ready: ReadyLine, room: string, fullnessBps: number): PoRow {
  const { line } = ready;
  // A consultant-named opening rides the printed room cell — the supplier
  // matches the cut to a named window, not a position. No custom name → the
  // canonical room identity renders byte-for-byte as it always has.
  const windowName = line.windowName?.trim();
  return {
    room: windowName ? `${room} · ${windowName}` : room,
    // Catalogue and type labels verbatim — they are the vendor's own language.
    type: ready.typeLabel,
    // NOTE: 型号 is still a nullable pass-through and still renders blank when
    // the caller cannot resolve the catalogue label. It is the last cell in
    // this row that can print empty.
    fabric: ready.fabricLabel,
    blackout: line.blackout,
    derived:
      line.kind === "curtain"
        ? fabricLengthM(line.mfgWidthCm, fullnessBps)
        : sqmM(line.mfgWidthCm, line.mfgHeightCm),
    widthM: cmToM(line.mfgWidthCm),
    heightM: cmToM(line.mfgHeightCm),
    opening: ready.openingLabel,
    ...(line.sFold ? { sFoldRemark: sFoldRunnerRemark(line) } : {}),
    ...(line.kind === "blind" && line.sideInstallation
      ? { sideInstallRemark: SIDE_INSTALLATION_NOTE_CN }
      : {}),
  };
}

/** An off-centre double draw is ordered as two separately sized single draws. */
function toRows(ready: ReadyLine, room: string, fullnessBps: number): PoRow[] {
  const { line } = ready;
  if (line.kind !== "curtain") return [toRow(ready, room, fullnessBps)];
  const split = scaleDoubleDrawSplit(
    line.mfgWidthCm,
    line.splitLeftCm,
    line.splitRightCm,
  );
  if (!split) return [toRow(ready, room, fullnessBps)];

  return [
    { widthCm: split.leftCm, draw: "Single Left" as const },
    { widthCm: split.rightCm, draw: "Single Right" as const },
  ].map(({ widthCm, draw }) => toRow({
    ...ready,
    openingLabel: SINGLE_DRAW_OPENING,
    line: {
      ...line,
      draw,
      mfgWidthCm: widthCm,
      splitLeftCm: null,
      splitRightCm: null,
    },
  }, room, fullnessBps));
}

function documentNotes(
  category: LegacyPoCategory,
  existing: string | null | undefined,
): string | null {
  const cleaned = withoutLegacySFoldRemark(existing);
  if (category === "blind") {
    return withoutLegacySideInstallationRemark(cleaned);
  }
  const lines = cleaned?.split("\n").map((line) => line.trim()) ?? [];
  if (category !== "night") return cleaned;
  return lines.includes(NIGHT_CURTAIN_BELT_NOTE)
    ? cleaned
    : [...lines, NIGHT_CURTAIN_BELT_NOTE].filter(Boolean).join("\n");
}

function deliveryOf(input: PoInput): PoDelivery | null {
  // 空运唛头 is literally an AIR shipping mark and the mark itself ends in 空.
  // What a sea shipment prints instead is an open question (spec §8.3), and a
  // wrong shipping mark on a crate is worse than no block at all.
  if (input.freightMode !== "air") return null;
  if (!input.delivery) return null;

  // A record whose every line is blank is the same as no record: the block
  // would print its 收货地址 bar over nothing.
  const empty = Object.values(input.delivery).every((v) => v == null);
  return empty ? null : input.delivery;
}

export function buildPos(input: PoInput): {
  pos: LegacyPoDocData[];
  problems: string[];
} {
  const problems: string[] = [];
  const vendorsById = new Map(input.vendors.map((v) => [v.id, v]));

  const { indexes: roomIndexes, problems: roomProblems } = numberRooms(
    input.rooms,
  );
  problems.push(...roomProblems);

  // Room order, then window order determines row and document ordering.
  const ordered = [...input.lines].sort(
    (a, b) => a.roomPosition - b.roomPosition || a.position - b.position,
  );

  // Vendor grouping in first-appearance order. The split is by VENDOR, not by
  // product type: an order whose day and night curtains share a vendor is one
  // document, which is what that vendor wants.
  const groups = new Map<string, { vendorId: string; category: LegacyPoCategory; lines: ReadyLine[] }>();

  for (const line of ordered) {
    const label = input.roomLabels.get(line.roomType);
    // A translation improves the document, but is not required to identify the
    // room. Fall back to the canonical English room type; retain a known short
    // code when the label row is only partially configured.
    const roomName = procurementLabel(label?.nameCn, line.roomType);
    const roomCode = label?.code ?? "";

    if (!line.vendorId) {
      problems.push(
        `${locate(line)} has no vendor. Set one on its series before generating.`,
      );
      continue;
    }

    if (!vendorsById.has(line.vendorId)) {
      problems.push(
        `${locate(line)} points at a vendor that no longer exists. Set its series to a current vendor before generating.`,
      );
      continue;
    }

    // 窗帘款式 and 开法. Both are reported together rather than one at a time:
    // they are fixed in the same place, and a person who has just filled in a
    // type label should not have to regenerate to discover the opening label
    // was missing too.
    //
    // Neither may render empty. An empty 窗帘款式 does not say "no style" to a
    // factory, it says nothing, and what happens next is a guess on a cutting
    // table — the exact substitution this phase exists to remove. Most of these
    // labels ARE null today: only 纱窗 Day, 窗帘 Night and 对开 Double draw are
    // evidenced by the samples, and the rest sit null in po_type_labels /
    // po_opening_labels until the business supplies them.
    const { typeLabel, openingLabel } = line;
    if (typeLabel == null) {
      problems.push(
        `${locate(line)} has no 窗帘款式 (type) label. Set it under Admin → Procurement before generating.`,
      );
    }
    if (openingLabel == null) {
      problems.push(
        `${locate(line)} has no 开法 (opening) label. Set it under Admin → Procurement before generating.`,
      );
    }
    // 型号 is the cell that says WHICH FABRIC to cut. A blank one is the worst
    // of the three: a vendor missing a type or an opening will ask, but a
    // vendor missing a fabric code has nothing to ask about.
    const { fabricLabel } = line;
    if (fabricLabel == null) {
      problems.push(
        `${locate(line)} has no 型号 (fabric) label — the catalogue entry it points at is missing one.`,
      );
    }
    if (typeLabel == null || openingLabel == null || fabricLabel == null) {
      continue;
    }

    const key = `${line.vendorId}:${line.category}`;
    const group = groups.get(key) ?? { vendorId: line.vendorId, category: line.category, lines: [] };
    const lines = group.lines;
    lines.push({
      line,
      nameCn: roomName,
      code: roomCode,
      typeLabel,
      openingLabel,
      fabricLabel,
    });
    group.lines = lines;
    groups.set(key, group);
  }

  const dateLabel = formatPoDate(input.generatedAt);
  const delivery = deliveryOf(input);

  const pos: LegacyPoDocData[] = [];
  for (const { vendorId, category, lines: ready } of groups.values()) {
    const rowsFor = (kind: PoLine["kind"]): PoRow[] =>
      ready
        .filter((r) => r.line.kind === kind)
        .flatMap((r) =>
          toRows(
            r,
            roomLabel(r.nameCn, r.code, roomIndexes.get(r.line.roomId)!),
            input.fullnessBps,
          ),
        );

    const curtainRows = rowsFor("curtain");
    const blindRows = rowsFor("blind");

    const tables: LegacyPoTable[] = [];
    if (curtainRows.length > 0) {
      tables.push({ columnSet: "curtain", rows: curtainRows });
    }
    if (blindRows.length > 0) {
      tables.push({ columnSet: "blind", rows: blindRows });
    }

    const notes = documentNotes(
      category,
      input.notesByDocument?.get(`${vendorId}:${category}`),
    );

    pos.push({
      category,
      settings: input.settings,
      vendor: vendorsById.get(vendorId)!,
      poNumber: input.poNumber,
      custRef: input.custRef,
      dateLabel,
      delivery,
      // 订单资料 is curtain-only: every one of its four labels is printed but
      // left blank on the Blinds sample.
      orderDetails:
        curtainRows.length > 0
          ? {
              styleCn: input.settings.curtainStyleCn,
              heatSettingCn: input.settings.heatSettingCn,
              fullnessLabel: fullnessLabel(input.fullnessBps),
              floorClearanceCm: input.settings.floorClearanceCm,
            }
          : null,
      tables,
      notes,
    });
  }

  // `pos` is a best-effort preview, not a licence to send. When `problems` is
  // non-empty the caller REFUSES to generate — but the screen can still show
  // the rows that are fine beside the list of what is not, which is how the
  // person fixing it finds the gap.
  return { pos, problems: [...new Set(problems)] };
}
