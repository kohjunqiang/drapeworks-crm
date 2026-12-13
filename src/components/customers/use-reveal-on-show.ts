"use client";

import { useEffect, useRef } from "react";

/**
 * A refusal panel usually appears far from the button that was pressed (the
 * top of a long form or dialog). When `shown` becomes truthy or changes,
 * scroll the panel into view and move focus to it, so keyboard and
 * screen-reader users land on the message. Give the element tabIndex={-1}.
 */
export function useRevealOnShow<T extends HTMLElement>(shown: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!shown) return;
    const node = ref.current;
    if (!node) return;
    node.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    node.focus({ preventScroll: true });
  }, [shown]);
  return ref;
}
