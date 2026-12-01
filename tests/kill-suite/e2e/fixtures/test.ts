// Playwright test with an `obsidian` launcher fixture whose teardown always closes every instance,
// including after a timeout (a test body's finally does not run on timeout).
import { test as base } from "@playwright/test";
import { type ObsidianHandle, type VaultSpec, launchObsidian } from "./obsidian";

export const test = base.extend<{ obsidian: (spec: VaultSpec) => Promise<ObsidianHandle> }>({
  obsidian: async ({}, use) => {
    const opened: ObsidianHandle[] = [];
    await use(async (spec) => {
      const h = await launchObsidian(spec);
      opened.push(h);
      return h;
    });
    for (const h of opened) await h.close();
  },
});
export { expect } from "@playwright/test";
