import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { setupFiles: ["./test/fake-worker-api.mjs"], include: ["test/**/*.test.{ts,mjs}"], testTimeout: 60_000, environment: "node" },
});
