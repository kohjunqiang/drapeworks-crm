import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// Unit tests target pure logic plus server-rendered component markup — a plain
// node environment is enough; no jsdom/React setup by design.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
