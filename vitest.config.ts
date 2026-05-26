import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Each integration suite boots its own in-memory Mongo; run files serially so only
    // one mongod is up at a time — deterministic, no cold-start contention on slow machines.
    fileParallelism: false,
    // mongodb-memory-server downloads a binary on first run and integration
    // suites spin up a fresh in-memory Mongo, so allow generous timeouts.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/worker.ts', 'src/api.ts'],
      reporter: ['text', 'html'],
    },
  },
});
