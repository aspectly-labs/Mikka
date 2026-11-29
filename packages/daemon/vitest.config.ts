import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
    env: { MIKKA_TEST_MODE: "1" },
    reporters: process.env.MIKKA_DAEMON_JUNIT_REPORT
      ? [
          "default",
          "github-actions",
          "json",
          [
            "junit",
            {
              outputFile: process.env.MIKKA_DAEMON_JUNIT_REPORT,
              includeConsoleOutput: false,
            },
          ],
        ]
      : undefined,
    // Parallel files all create git worktrees; 20s is tight on a small machine.
    testTimeout: 45_000,
  },
})
