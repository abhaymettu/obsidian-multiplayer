// Web Guest visual proof: light and dark, 1x and 2x, desktop and phone widths, READ and WRITE.
import { test, expect, type Browser } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS } from "./fixtures/obsidian";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { NOTE } from "./fixtures/peers";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { guestScene } from "./fixtures/guest-scene";

const OUT = join(ARTIFACTS, "screens");
mkdirSync(OUT, { recursive: true });

let server: GuestServer;
let relay: RelayHandle;
let env: { relayWs: string; origin: string };
test.beforeAll(async () => {
  const port = await freePort();
  relay = await startRelay(`http://127.0.0.1:${port}`);
  server = await startGuestServer(relay.httpUrl, port);
  env = { relayWs: relay.wsUrl, origin: server.origin };
});
test.afterAll(async () => {
  await server?.close();
  await relay?.close();
});

const CAST = [
  { name: "Abhay Mettu", initials: "AM", agent: false, idx: 1, at: "Share a folder from Obsidian", sel: -6 },
  { name: "Ben Ortiz", initials: "BO", agent: false, idx: 0, at: "Relay on hearth", sel: 0 },
  { name: "Cleo Park", initials: "CP", agent: false, idx: 4, at: "two people", sel: -10 },
  { name: "Claude", initials: "AI", agent: true, idx: 6, at: "no dropped frames", sel: 0 },
];

async function capture(browser: Browser, role: 1 | 3, scheme: "light" | "dark", scale: number, width: number, height: number, tag: string) {
  const ctx = await browser.newContext({ colorScheme: scheme, deviceScaleFactor: scale, viewport: { width, height } });
  const page = await ctx.newPage();
  const scene = await guestScene(page, env, role, "Plan.md", NOTE, CAST);
  await expect(page.locator(".g-chip")).toHaveCount(CAST.length);
  await expect(page.locator(".obmp-caret .obmp-badge")).toHaveCount(CAST.length);
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(OUT, `guest-${tag}-${scheme}-${scale}x.png`), animations: "disabled" });
  await scene.stop();
  await ctx.close();
}

test("@guest screens: guest page light/dark 1x/2x", async ({ browser }) => {
  for (const scheme of ["light", "dark"] as const)
    for (const scale of [1, 2]) {
      await capture(browser, 3, scheme, scale, 1100, 720, "write");
      await capture(browser, 1, scheme, scale, 390, 760, "read-phone");
    }
});

test("@guest screens: name prompt and newer-app link", async ({ browser }) => {
  for (const scheme of ["light", "dark"] as const) {
    const ctx = await browser.newContext({ colorScheme: scheme, deviceScaleFactor: 2, viewport: { width: 1100, height: 720 } });
    const page = await ctx.newPage();
    const scene = await guestScene(page, env, 3, "Plan.md", NOTE, CAST.slice(1));
    await page.locator(".cm-content").click();
    await page.keyboard.type("x");
    await expect(page.getByRole("dialog", { name: "Your name" })).toBeVisible();
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(OUT, `guest-name-prompt-${scheme}-2x.png`), animations: "disabled" });
    await page.goto(`${server.origin}/r/${"A".repeat(43)}#p1.AAAA`);
    await expect(page.getByText("This link needs a newer app")).toBeVisible();
    await page.screenshot({ path: join(OUT, `guest-newer-app-${scheme}-2x.png`) });
    await scene.stop();
    await ctx.close();
  }
});
