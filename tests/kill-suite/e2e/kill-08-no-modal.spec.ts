// KILL-08 plugin half (SPEC 12, FM-03 B3): a remote rename arrives through Vault.rename and raises no
// "update links" modal; links to the renamed note from notes outside the share are rewritten locally
// (01 V4b, "Always update internal links" on). Two Obsidian instances share one folder via the relay.
import { test, expect } from "./fixtures/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startRelay } from "./fixtures/relay";

test("@obsidian KILL-08: remote rename raises no modal, outside backlinks rewritten", async ({ obsidian }) => {
  test.setTimeout(180_000);
  const relay = await startRelay("http://127.0.0.1:1");
  try {
    const a = await obsidian({
      name: "kill08-a",
      files: { "Shared/Alpha.md": "# Alpha\n\nShared note.\n", "Index.md": "See [[Alpha]] and [[Shared/Alpha#Alpha|the alpha]].\n" },
      app: { alwaysUpdateLinks: true },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Ann Lee", initials: "AL", shares: [] },
    });
    const b = await obsidian({
      name: "kill08-b",
      files: { "Other.md": "# Other\n" },
      app: { alwaysUpdateLinks: true },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Ben Ortiz", initials: "BO", shares: [] },
    });
    const modals: string[] = [];
    a.page.on("console", (m) => {
      if (/update links|modal/i.test(m.text())) modals.push(m.text());
    });

    const { room, link } = await a.page.evaluate(async () => {
      const app = (window as any).app;
      const pl = app.plugins.plugins["multiplayer"];
      const { handle } = await pl.ctrl.shareFile(app.vault.getAbstractFileByPath("Shared"));
      return { room: handle.roomIdB64u as string, link: (await handle.makeLink(3)) as string };
    });
    await a.page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });

    await b.page.evaluate(async (l) => {
      await (window as any).app.plugins.plugins["multiplayer"].ctrl.join(l, "Shared");
    }, link);
    await b.page.waitForFunction(() => !!(window as any).app.vault.getAbstractFileByPath("Shared/Alpha.md"), null, { timeout: 30_000 });

    // B renames inside the share; A gets it as a remote rename
    await b.page.evaluate(async () => {
      const app = (window as any).app;
      await app.fileManager.renameFile(app.vault.getAbstractFileByPath("Shared/Alpha.md"), "Shared/Beta.md");
    });
    await a.page.waitForFunction(() => !!(window as any).app.vault.getAbstractFileByPath("Shared/Beta.md"), null, { timeout: 30_000 });

    // zero modal dialogs on A, now and after the link rewrite settles
    await a.page.waitForTimeout(1500);
    expect(await a.page.locator(".modal-container").count()).toBe(0);
    expect(modals).toEqual([]);
    expect(existsSync(join(a.vault, "Shared", "Alpha.md"))).toBe(false);
    expect(readFileSync(join(a.vault, "Shared", "Beta.md"), "utf8")).toBe("# Alpha\n\nShared note.\n");

    // the note outside the share now points at Beta, subpath and alias kept; the link text comes from
    // fileManager.generateMarkdownLink, as in Obsidian's own rename update ("New link format", default shortest)
    const rewritten = "See [[Beta]] and [[Beta#Alpha|the alpha]].\n";
    await expect.poll(() => readFileSync(join(a.vault, "Index.md"), "utf8"), { timeout: 10_000 }).toBe(rewritten);

    // "Always update internal links" off on A: still no modal, one non-modal notice, outside note untouched
    await a.page.evaluate(() => (window as any).app.vault.setConfig("alwaysUpdateLinks", false));
    await b.page.evaluate(async () => {
      const app = (window as any).app;
      await app.fileManager.renameFile(app.vault.getAbstractFileByPath("Shared/Beta.md"), "Shared/Gamma.md");
    });
    await a.page.waitForFunction(() => !!(window as any).app.vault.getAbstractFileByPath("Shared/Gamma.md"), null, { timeout: 30_000 });
    await expect(a.page.locator(".notice")).not.toHaveCount(0, { timeout: 5_000 });
    await a.page.waitForTimeout(1500);
    expect(await a.page.locator(".modal-container").count()).toBe(0);
    expect(readFileSync(join(a.vault, "Index.md"), "utf8")).toBe(rewritten);
    expect(existsSync(join(a.vault, "Shared", "Gamma.md"))).toBe(true);
  } finally {
    await relay.close();
  }
});
