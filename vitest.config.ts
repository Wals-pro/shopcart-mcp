import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Default-deny: no test may reach the network (only loopback / local fixtures).
    setupFiles: ["tests/setup/network-guard.ts"],
    testTimeout: 15000
  }
});
