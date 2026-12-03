// Visual proof: light and dark, 1x and 2x, of the share modal, the status bar, carets with badges for
// four collaborators (one agent) in Obsidian, and the Web Guest page. Writes PNGs to artifacts/screens.
import { test, expect } from "./fixtures/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS, type ObsidianHandle, openFile } from "./fixtures/obsidian";
import { NOTE } from "./fixtures/peers";
import { startRelay } from "./fixtures/relay";
import { startScenePeers, type ScenePeer } from "./fixtures/scene";

const OUT = join(ARTIFACTS, "screens");
mkdirSync(OUT, { recursive: true });

const CAST: ScenePeer[] = [
  { name: "Ben Ortiz", initials: "BO", agent: false, idx: 0, at: "Relay on hearth", sel: 0 },
  { name: "Cleo Park", initials: "CP", agent: false, idx: 4, at: "two people", sel: -10 },
  { name: "Dev Rao", initials: "DR", agent: false, idx: 2, at: "Undo only touches", sel: 0 },
  { name: "Claude", initials: "AI", agent: true, idx: 6, at: "no dropped frames", sel: 0 },
];

async function shot(ob: ObsidianHandle, name: string, clip?: { x: number; y: number; width: number; height: number }) {
  await ob.page.waitForTimeout(250);
  await ob.capture(join(OUT, `${name}.png`), clip);
}

test("@obsidian screens: share modal, status bar, carets with 4 collaborators", async ({ obsidian }) => {
  const relay = await startRelay("http://127.0.0.1:1");
  const ob = await obsidian({
    name: "screens",
    files: { "Plan.md": NOTE },
    pluginData: { relayUrl: relay.httpUrl, displayName: "Abhay Mettu", initials: "AM", shares: [] },
  });
  let scene: Awaited<ReturnType<typeof startScenePeers>> | undefined;
  try {
    const { page } = ob;
    await ob.setViewport(1100, 720, 1);
    await openFile(page, "Plan.md");
    scene = await startScenePeers(page, "Plan.md", CAST, relay.wsUrl);
    for (const theme of ["light", "dark"] as const) {
      await ob.setTheme(theme);
      for (const scale of [1, 2]) {
        await ob.setViewport(1100, 720, scale);
        await scene.refresh();
        await expect(page.locator(".obmp-caret .obmp-badge")).toHaveCount(CAST.length);
        await shot(ob, `obsidian-carets-${theme}-${scale}x`);
        const sb = await page.locator(".status-bar").boundingBox();
        if (sb) await shot(ob, `obsidian-statusbar-${theme}-${scale}x`, { x: Math.max(0, sb.x + sb.width - 520), y: sb.y - 4, width: Math.min(520, sb.width), height: sb.height + 8 });
        await scene.openShareModal();
        const m = await page.locator(".obmp-share-modal").boundingBox();
        expect(m).not.toBeNull();
        await shot(ob, `obsidian-share-modal-${theme}-${scale}x`, { x: m!.x - 24, y: m!.y - 24, width: m!.width + 48, height: m!.height + 48 });
        await page.keyboard.press("Escape");
        await expect(page.locator(".obmp-share-modal")).toHaveCount(0);
      }
    }
    // every badge carries a shape and a text label, never colour alone (SPEC 8, KILL-12)
    const badges = await page.locator(".obmp-caret .obmp-badge").evaluateAll((els) =>
      els.map((e) => ({ label: e.getAttribute("aria-label"), text: e.textContent, shape: e.querySelector("svg")?.getAttribute("data-shape") })),
    );
    for (const b of badges) {
      expect(b.label).toMatch(/^.+, (agent|collaborator), (circle|square|triangle|diamond|pentagon|hexagon|star|cross)$/);
      expect((b.text ?? "").trim().length).toBeGreaterThan(0);
      expect(b.shape).toBeTruthy();
    }
    expect(badges.some((b) => b.text?.startsWith("[AI: "))).toBe(true);
  } finally {
    await scene?.stop();
    await relay.close();
  }
});
