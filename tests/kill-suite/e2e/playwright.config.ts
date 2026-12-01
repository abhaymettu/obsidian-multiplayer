import { defineConfig } from "@playwright/test";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

// guest-chromium and guest-webkit need no Obsidian (script `test`); obsidian drives the desktop app
// over CDP (script `test:obsidian`). Tags in test titles pick the project: @guest, @webkit, @obsidian.
const deps = process.env.OBMP_WEBKIT_DEPS ?? join(homedir(), ".cache", "ms-playwright", "obmp-webkit-deps");
// Rootless WebKit on hearth: scripts/webkit-deps.mjs fetched the libs; scripts/webkit-run.sh launches it.
const rootlessWebkit = process.platform === "linux" && existsSync(deps);
if (rootlessWebkit) process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "1";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  outputDir: "artifacts/test-results",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["json", { outputFile: "artifacts/results.json" }]],
  use: { trace: "retain-on-failure" },
  projects: [
    { name: "guest-chromium", grep: /@guest/, use: { browserName: "chromium" } },
    {
      name: "guest-webkit",
      grep: /@webkit/,
      use: { browserName: "webkit", launchOptions: rootlessWebkit ? { executablePath: join(import.meta.dirname, "scripts", "webkit-run.sh") } : {} },
    },
    { name: "obsidian", grep: /@obsidian/ },
  ],
});
