import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const batchEdit = vi.hoisted(() => ({ selection: null as null | Record<string, unknown> }));

vi.mock("@/components/leads/batch-edit-context", () => ({
  useBatchEdit: () => batchEdit.selection ? { selection: batchEdit.selection } : null,
}));

import { LeadBulkCardSelectionControls, LeadBulkSelectCheckbox } from "@/components/leads/bulk-selection";

const selection = (overrides: Record<string, unknown> = {}) => ({
  selectedCount: 0,
  headerState: "none",
  cardMode: false,
  busy: false,
  gridActive: false,
  isSelected: () => false,
  toggleLead: vi.fn(),
  toggleAll: vi.fn(),
  clearSelection: vi.fn(),
  enterCardMode: vi.fn(),
  exitCardMode: vi.fn(),
  restoreSelection: vi.fn(),
  deselect: vi.fn(),
  ...overrides,
});

beforeEach(() => {
  batchEdit.selection = null;
});

describe("card selection controls", () => {
  it("renders a 44px Select control in browse mode without Select page", () => {
    batchEdit.selection = selection();
    const html = renderToStaticMarkup(<LeadBulkCardSelectionControls/>);

    expect(html).toContain('aria-label="Select leads on this page"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("min-h-11");
    expect(html).toContain('data-lead-selection-focus="toggle"');
    expect(html).not.toContain("Select page");
  });

  it("reveals Cancel and a mixed-state Select page checkbox in card mode", () => {
    batchEdit.selection = selection({ cardMode: true, headerState: "some", selectedCount: 1 });
    const html = renderToStaticMarkup(<LeadBulkCardSelectionControls/>);

    expect(html).toContain('aria-label="Cancel lead selection"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Select page");
    expect(html).not.toContain('checked=""');
  });

  it("checks Select page when the whole page is selected", () => {
    batchEdit.selection = selection({ cardMode: true, headerState: "all", selectedCount: 2 });
    const html = renderToStaticMarkup(<LeadBulkCardSelectionControls/>);

    expect(html).toContain('data-lead-selection-focus="card-page"');
    expect(html).toContain('checked=""');
  });

  it.each([{ busy: true }, { gridActive: true }])("disables entry, exit and Select page while unavailable", override => {
    batchEdit.selection = selection({ cardMode: true, ...override });
    const html = renderToStaticMarkup(<LeadBulkCardSelectionControls/>);

    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it("shows card checkboxes only in card mode while desktop checkboxes remain available", () => {
    batchEdit.selection = selection();
    expect(renderToStaticMarkup(<LeadBulkSelectCheckbox leadId="one" leadName="Bren Tan" layout="card"/>)).toBe("");
    expect(renderToStaticMarkup(<LeadBulkSelectCheckbox leadId="one" leadName="Bren Tan"/>)).toContain('type="checkbox"');

    batchEdit.selection = selection({ cardMode: true });
    const card = renderToStaticMarkup(<LeadBulkSelectCheckbox leadId="one" leadName="Bren Tan" layout="card"/>);
    expect(card).toContain('aria-label="Select Bren Tan for bulk update"');
    expect(card).toContain('data-lead-selection-focus="row-card"');
    expect(card).toContain('data-lead-selection-lead-id="one"');
  });
});
