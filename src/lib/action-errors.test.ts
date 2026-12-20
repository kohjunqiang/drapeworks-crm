import { unstable_isUnrecognizedActionError } from "next/navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { isStaleDeployError, STALE_DEPLOY_MESSAGE } from "./action-errors";

vi.mock("next/navigation", () => ({
  unstable_isUnrecognizedActionError: vi.fn(),
}));

const unrecognizedActionError = vi.mocked(unstable_isUnrecognizedActionError);

beforeEach(() => {
  unrecognizedActionError.mockReset();
  unrecognizedActionError.mockReturnValue(false);
});

describe("isStaleDeployError", () => {
  it("detects Next's unrecognized server action error", () => {
    const error = new Error("action missing");
    unrecognizedActionError.mockReturnValue(true);

    expect(isStaleDeployError(error)).toBe(true);
  });

  it("detects the error class Next throws for an action from another deploy", async () => {
    // Real Next detector and error class, not the mock: guards against Next
    // renaming or reshaping the unstable API this check depends on.
    const actual = await vi.importActual<{
      unstable_isUnrecognizedActionError: typeof unstable_isUnrecognizedActionError;
    }>("next/navigation");
    unrecognizedActionError.mockImplementation(
      actual.unstable_isUnrecognizedActionError,
    );
    const { UnrecognizedActionError } = await import(
      "next/dist/client/components/unrecognized-action-error"
    );

    expect(isStaleDeployError(new UnrecognizedActionError("action gone"))).toBe(
      true,
    );
    expect(isStaleDeployError(new Error("action gone"))).toBe(false);
  });

  it("detects the server action missing message", () => {
    expect(
      isStaleDeployError(
        new Error('Server Action "60e7abc" was not found on the server.'),
      ),
    ).toBe(true);
  });

  it("reads the message from error-like objects", () => {
    expect(
      isStaleDeployError({
        message: 'Server Action "60e7abc" was not found on the server.',
      }),
    ).toBe(true);
  });

  it("does not classify an ordinary server action failure as stale", () => {
    expect(isStaleDeployError(new Error("Save failed"))).toBe(false);
  });

  it("does not classify values without a useful message as stale", () => {
    expect(isStaleDeployError(null)).toBe(false);
    expect(isStaleDeployError(undefined)).toBe(false);
    expect(isStaleDeployError({ message: 42 })).toBe(false);
  });
});

describe("STALE_DEPLOY_MESSAGE", () => {
  it("tells the consultant what is preserved and what must be redone", () => {
    expect(STALE_DEPLOY_MESSAGE).toBe(
      "The app was just updated. Tap Reload — your entries are kept, but photos need to be added again.",
    );
  });
});
