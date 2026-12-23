import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { HeaderBookButton } from "./header-book-button";

describe("HeaderBookButton", () => {
  it("renders as a button rather than a hash link", () => {
    const markup = renderToStaticMarkup(<HeaderBookButton/>);
    expect(markup).toMatch(/^<button\b/);
    expect(markup).toContain('type="button"');
    expect(markup).not.toMatch(/\shref=/);
    expect(markup).toContain("Book appointment");
  });
});
