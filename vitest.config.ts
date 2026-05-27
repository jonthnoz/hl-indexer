import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    // Integration suites spin their own MongoMemoryServer; a cold-cache mongod
    // download in beforeAll can exceed vitest's 10s hookTimeout default.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/bin/**", "src/**/*.test.ts"],
    },
  },
});
