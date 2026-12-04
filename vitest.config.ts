import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      // Examples import the published entry point; tests run them against the sources.
      { find: /^@tik-choco\/mistlib-mcp\/mcp$/, replacement: fileURLToPath(new URL("./src/mcp/index.ts", import.meta.url)) },
    ],
  },
});
