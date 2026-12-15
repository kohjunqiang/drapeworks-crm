// The factory's MaxGuard 2-in-1 blind fabric choices, in the order the
// customer-facing list presents them. Pure and static so the consultation
// form, CRM displays and purchase-order renderer cannot drift apart.

export const MESH_BLIND_CHOICES = [
  { labelCn: "沙色全遮光", code: "NF-0107", blackout: true },
  { labelCn: "沙色半遮光", code: "LV03-0107", blackout: false },
  { labelCn: "白色半遮光", code: "LV03-0101", blackout: false },
  { labelCn: "白色全遮光", code: "NF-0101", blackout: true },
  { labelCn: "灰白全遮光", code: "NF-0105", blackout: true },
  { labelCn: "灰白半遮光", code: "LV03-0105", blackout: false },
  { labelCn: "黑色半遮光", code: "LV03-0404", blackout: false },
  { labelCn: "黑色全遮光", code: "NF-0404", blackout: true },
] as const;

export type MeshBlindChoice = (typeof MESH_BLIND_CHOICES)[number];
export type MeshBlindCode = MeshBlindChoice["code"];

const MESH_BLIND_CHOICES_BY_CODE: ReadonlyMap<string, MeshBlindChoice> = new Map(
  MESH_BLIND_CHOICES.map((choice) => [choice.code, choice] as const),
);

/** Exact-code lookup. Unknown, null and blank values are safely no choice. */
export function meshBlindChoiceByCode(
  code: string | null | undefined,
): MeshBlindChoice | null {
  if (code == null) return null;
  return MESH_BLIND_CHOICES_BY_CODE.get(code) ?? null;
}

/** PO wording is Chinese label plus factory code; the English blackout note never prints. */
export function meshBlindChoicePoText(choice: MeshBlindChoice): string {
  return `${choice.labelCn} ${choice.code}`;
}
