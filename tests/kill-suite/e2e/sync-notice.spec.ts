// SPEC 6.10 Sync notice in Obsidian 1.15.1 (0.2.5). On 0.2.4 a vault with two shares under Obsidian Sync showed two
// sticky notices with no Dismiss, again at every launch. Pass: two shares under Sync show one notice with Open Sync
// settings and Dismiss, Dismiss hides it, data.json saves syncNoticeShown, a plugin reload (a relaunch) and a
// DUAL_CHANNEL alert show none, dual mode still applies, and the settings tab keeps one Obsidian Sync row.
// Sync is faked: getPluginById("sync") answers enabled with a connected vault and no excluded folder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures/test";
import { ARTIFACTS } from "./fixtures/obsidian";
import { startRelay, type RelayHandle } from "./fixtures/relay";

let relay: RelayHandle;
test.beforeAll(async () => { relay = await startRelay("http://127.0.0.1:1"); });
test.afterAll(async () => relay?.close());

const SYNC = ".notice:has-text('Obsidian Sync')";
const fakeSync = (page: Page) => page.evaluate(() => {
  const ip = (window as any).app.internalPlugins, orig = ip.getPluginById.bind(ip);
  ip.getPluginById = (id: string) => (id === "sync" ? { enabled: true, instance: { vaultId: "e2e", ignoreFolders: [] } } : orig(id));
});

test("@obsidian Sync notice: one for two shares, Dismiss, saved, none after a reload or an alert", async ({ obsidian }) => {
  const ob = await obsidian({
    name: "sync-notice",
    files: { "A/one.md": "# One\n", "B/two.md": "# Two\n" },
    pluginData: { relayUrl: relay.httpUrl, displayName: "Abhay Mettu", initials: "AM", shares: [] },
  });
  const { page } = ob;
  await fakeSync(page);
  await page.evaluate(async () => {
    const app = (window as any).app, ctrl = app.plugins.plugins["multiplayer"].ctrl;
    for (const f of ["A", "B"]) await ctrl.shareFile(app.vault.getAbstractFileByPath(f));
  });
  await expect(page.locator(SYNC)).toHaveCount(1);
  const notice = page.locator(SYNC);
  await expect(notice.getByRole("button", { name: "Open Sync settings" })).toBeVisible();
  await expect(notice.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await ob.capture(join(ARTIFACTS, "sync-notice-light.png"));
  await ob.setTheme("dark");
  await ob.capture(join(ARTIFACTS, "sync-notice-dark.png"));
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(page.locator(SYNC)).toHaveCount(0);

  const data = JSON.parse(readFileSync(join(ob.vault, ".obsidian", "plugins", "multiplayer", "data.json"), "utf8"));
  expect(data.syncNoticeShown).toBe(true);
  expect(data.shares).toHaveLength(2);

  // a relaunch of the plugin: it reads data.json, resumes both shares under Sync, and an alert arrives
  const dual = await page.evaluate(async () => {
    const app = (window as any).app;
    await app.plugins.disablePlugin("multiplayer"); await app.plugins.enablePlugin("multiplayer");
    const ctrl = app.plugins.plugins["multiplayer"].ctrl;
    await ctrl.ensureEngine();
    ctrl.onEvent({ type: "alert", alert: { code: "DUAL_CHANNEL", roomIdB64u: ctrl.host.settings.shares[0].room_id_b64u, detail: "x" } });
    return { shown: ctrl.host.settings.syncNoticeShown, overlaps: ctrl.syncOverlaps() };
  });
  expect(dual).toEqual({ shown: true, overlaps: true });
  await page.waitForTimeout(1_500);
  await expect(page.locator(SYNC)).toHaveCount(0);

  await page.evaluate(() => { const s = (window as any).app.setting; s.open(); s.openTabById("multiplayer"); });
  // Obsidian 1.15 draws settings outside the main document: read the tab through its element
  const row = () => page.evaluate(() => {
    const rows = [...((window as any).app.setting.activeTab.containerEl as HTMLElement).querySelectorAll(".setting-item")];
    const hit = rows.filter((r) => r.querySelector(".setting-item-name")?.textContent === "Obsidian Sync");
    return { count: hit.length, desc: hit[0]?.querySelector(".setting-item-description")?.textContent ?? "" };
  });
  expect(await row()).toEqual({ count: 1, desc: "Obsidian Sync also syncs a shared folder. Exclude it in Sync settings for the cleanest result." });
  await page.evaluate(() => {
    const rows = [...((window as any).app.setting.activeTab.containerEl as HTMLElement).querySelectorAll(".setting-item")];
    (rows.find((r) => r.querySelector(".setting-item-name")?.textContent === "Obsidian Sync") as HTMLElement).click();
  });
  await expect.poll(() => page.evaluate(() => (window as any).app.setting.activeTab?.id)).toBe("sync");
});

test("@obsidian Sync notice closes by itself after 8 s", async ({ obsidian }) => {
  const ob = await obsidian({
    name: "sync-notice-timeout",
    files: { "A/one.md": "# One\n" },
    pluginData: { relayUrl: relay.httpUrl, displayName: "Abhay Mettu", initials: "AM", shares: [] },
  });
  const { page } = ob;
  await fakeSync(page);
  await page.evaluate(async () => {
    const app = (window as any).app;
    await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath("A"));
  });
  await expect(page.locator(SYNC)).toHaveCount(1);
  await page.waitForTimeout(6_000);
  await expect(page.locator(SYNC)).toHaveCount(1);
  await expect(page.locator(SYNC)).toHaveCount(0, { timeout: 6_000 });
});
