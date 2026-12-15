// Hole mathematics and fixed Chinese drilling sentences for mesh purchase
// orders. Pure: the admin-editable edge distance and spacing arrive as input,
// while the count, spacing shrink and sentence assembly stay in code.

export type MeshDrillConfig = {
  edgeMm: number;
  spacingMm: number;
};

export type MeshDrillLength = {
  lengthMm: number;
  holes: number;
  spacingMm: number;
};

export type MeshTopTrackInstall = "front" | "upward";
export type MeshBottomTrackInstall = "front" | "downward";
export type MeshTopFrameInstall = "front" | "upward";
export type MeshBottomFrameInstall = "front" | "downward";
export type MeshSideFrameInstall = "front" | "outward";

export type MeshDrillInput = {
  widthCm: number;
  heightCm: number;
  drill: boolean;
  topTrackInstall: MeshTopTrackInstall | null;
  bottomTrackInstall: MeshBottomTrackInstall | null;
  /** AirGuard is the only product whose support frame is drilled. */
  supportFrameEligible: boolean;
  hasSupportFrame: boolean | null;
  topFrameInstall: MeshTopFrameInstall | null;
  bottomFrameInstall: MeshBottomFrameInstall | null;
  sideFrameInstall: MeshSideFrameInstall | null;
};

/** Round half up; all lengths here are positive. */
function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

/**
 * Convert the frozen two-decimal centimetre length to whole millimetres.
 * Scaling via centimetre hundredths first avoids binary floating-point error
 * at the half-millimetre boundary (183.45 cm must become 1835 mm).
 */
export function meshCmToMm(lengthCm: number): number {
  return roundHalfUp(Math.round(lengthCm * 100) / 10);
}

/**
 * Calculate the holes along one drilled length. Null is the confirmation
 * refusal case: even the two end holes cannot sit at the configured edge
 * distance because the length is too short.
 */
export function meshDrillLength(
  lengthCm: number,
  config: MeshDrillConfig,
): MeshDrillLength | null {
  const lengthMm = meshCmToMm(lengthCm);
  if (!Number.isFinite(lengthMm) || lengthMm <= config.edgeMm * 2) {
    return null;
  }

  const spanMm = lengthMm - config.edgeMm * 2;
  const holes = Math.max(2, Math.ceil(spanMm / config.spacingMm) + 1);
  const spacingMm = Math.min(
    config.spacingMm,
    roundHalfUp(spanMm / (holes - 1)),
  );
  return { lengthMm, holes, spacingMm };
}

function clause(
  prefix: string,
  lengthCm: number,
  config: MeshDrillConfig,
): string | null {
  const length = meshDrillLength(lengthCm, config);
  if (!length) return null;
  return `${prefix}：孔数=${length.holes}个，孔中心间距${length.spacingMm}mm，两端第一孔距杆端各${config.edgeMm}mm`;
}

function trackPrefixes(
  top: MeshTopTrackInstall,
  bottom: MeshBottomTrackInstall,
): string[] {
  if (top === "front" && bottom === "front") return ["上和下轨正面"];
  return [
    top === "upward" ? "上轨垂直向上" : "上轨正面",
    bottom === "downward" ? "下轨垂直向下" : "下轨正面",
  ];
}

/**
 * Build the drill cell as one clause per array element. Null means the panel
 * cannot produce a valid drill instruction (too short, or a required direction
 * is missing); readiness reports that before confirmation, so a null here is a
 * generation-time problem rather than something to print around.
 */
export function meshDrillClauses(
  input: MeshDrillInput,
  config: MeshDrillConfig,
): string[] | null {
  if (!input.drill) return [];
  if (input.topTrackInstall == null || input.bottomTrackInstall == null) {
    return null;
  }

  const clauses: string[] = [];
  for (const prefix of trackPrefixes(
    input.topTrackInstall,
    input.bottomTrackInstall,
  )) {
    const text = clause(prefix, input.widthCm, config);
    if (text == null) return null;
    clauses.push(text);
  }

  if (!input.supportFrameEligible || input.hasSupportFrame !== true) {
    return clauses;
  }
  if (
    input.topFrameInstall == null ||
    input.bottomFrameInstall == null ||
    input.sideFrameInstall == null
  ) {
    return null;
  }

  const frameClauses: Array<[string, number]> = [
    [
      input.topFrameInstall === "upward" ? "上幅框垂直向上" : "上幅框正面",
      input.widthCm,
    ],
    [
      input.bottomFrameInstall === "downward" ? "下幅框垂直向下" : "下幅框正面",
      input.widthCm,
    ],
    [
      input.sideFrameInstall === "outward" ? "左右幅框向外侧" : "左右幅框正面",
      input.heightCm,
    ],
  ];
  for (const [prefix, lengthCm] of frameClauses) {
    const text = clause(prefix, lengthCm, config);
    if (text == null) return null;
    clauses.push(text);
  }
  return clauses;
}
