import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ContactChannelIcon } from "./contact-channel-icon";

describe("order contact channel indicator", () => {
  it.each(["WhatsApp", "Telegram"] as const)("renders an accessible, non-interactive %s icon", (channel) => {
    const html = renderToStaticMarkup(createElement(ContactChannelIcon, { channel }));
    expect(html).toContain(`aria-label="${channel}"`);
    expect(html).toContain(`<title>${channel}</title>`);
    expect(html).toContain('width="16"');
    expect(html).not.toMatch(/<(a|button)\b|tabindex=/i);
  });
  it.each(["Other", null, undefined] as const)("renders no element or placeholder for %s", (channel) => {
    expect(renderToStaticMarkup(createElement(ContactChannelIcon, { channel }))).toBe("");
  });
});
