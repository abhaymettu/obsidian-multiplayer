// Agents popover in the real Obsidian DOM: Pause clicked in the status-bar popover shows Resume at once, and focus
// stays on that button (the popover skipped every re-render while focus was inside it, so the row kept saying Pause).
import { test, expect } from "./fixtures/test";
import { openFile } from "./fixtures/obsidian";
import { startRelay } from "./fixtures/relay";

const PL = "multiplayer";

test("@obsidian popover Pause re-renders the row to Resume and keeps focus on it", async ({ obsidian }) => {
  const relay = await startRelay("http://127.0.0.1:1");
  try {
    const { page } = await obsidian({
      name: "agents-popover",
      files: { "Shared/Plain.md": "# Plain\n" },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
    });
    await openFile(page, "Shared/Plain.md");
    const room = await page.evaluate(async (id) => {
      const app = (window as any).app;
      const { handle } = await app.plugins.plugins[id].ctrl.shareFile(app.vault.getAbstractFileByPath("Shared"));
      return handle.roomIdB64u as string;
    }, PL);
    await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.roomState(r) === "live", [room, PL] as const, { timeout: 30_000 });
    await page.evaluate(
      ([r, id]) => (window as any).app.plugins.plugins[id].ctrl.addAgent(r, { name: "Scout", mode: "editor", expiry: "24h", runsOn: "Elsewhere", client: "Claude Code" }),
      [room, PL] as const,
    );
    const pill = page.locator(".obmp-agent-pill");
    await expect(pill).toBeVisible({ timeout: 15_000 });
    await pill.click();
    const pause = page.locator(".obmp-agent-popover .obmp-agent-row .obmp-pause");
    await expect(pause).toHaveText("Pause", { timeout: 10_000 });
    await pause.click();
    await expect(pause).toHaveText("Resume", { timeout: 3_000 });
    expect(await page.evaluate(() => document.activeElement?.classList.contains("obmp-pause") ?? false)).toBe(true);
    await pause.click();
    await expect(pause).toHaveText("Pause", { timeout: 3_000 });
  } finally {
    await relay.close();
  }
});
