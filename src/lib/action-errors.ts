import { unstable_isUnrecognizedActionError } from "next/navigation";

export const STALE_DEPLOY_MESSAGE =
  "The app was just updated. Tap Reload — your entries are kept, but photos need to be added again.";

function errorMessage(error: unknown): string {
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return "";
  }
  return typeof error.message === "string" ? error.message : "";
}

export function isStaleDeployError(error: unknown): boolean {
  return (
    unstable_isUnrecognizedActionError(error) ||
    errorMessage(error).includes("was not found on the server")
  );
}
