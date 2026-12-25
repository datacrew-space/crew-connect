// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";
import { providerIconsPlugin } from "./web/provider-icons-plugin.ts";

export default defineConfig({
  plugins: [providerIconsPlugin({ iconUrls: {} })],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./web/src", import.meta.url)),
    },
  },
  test: {
    // The CI runner shares its disk and processors with other jobs. A test that takes under a second there has taken
    // over 12 s on a busy day, in file, database and subprocess work, so no test can rely on the 5 s default. This is
    // the limit the slowest suites already set for themselves. A test that hangs still fails, after 30 s.
    testTimeout: 30_000,
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "web/src/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    globalSetup: ["./src/server/storage/mongo/test-global-setup.ts"],
  },
});
