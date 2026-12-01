import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["core/**/*.test.ts", "harness/**/*.test.ts"], testTimeout: 120000 } });
