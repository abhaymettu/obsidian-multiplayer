// OPEN-01..03 (0.2.4): the Web Guest hands a share link to the desktop or mobile app through the plugin's protocol
// handler, obsidian://multiplayer?open=<link> (packages/plugin/src/main.ts registerObsidianProtocolHandler).
// A single-use edit link burns its relay box on the first claim (B5), so the button must come before any claim and
// its click must claim nothing: the app then gets an unspent link. A view link is reusable: the button sits in the bar.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { NodePeer } from "./fixtures/peer";
import { SHARE_ORIGIN } from "./fixtures/guest-scene";

let relay: RelayHandle;
let guest: GuestServer;
let host: NodePeer;
let room: string;
const TEXT = "Hello from the host.";

test.beforeAll(async () => {
  const gport = await freePort();
  relay = await startRelay(`http://127.0.0.1:${gport}`);
  guest = await startGuestServer(relay.httpUrl, gport);
  host = new NodePeer({ name: "Host", relay: relay.wsUrl });
  const h = await host.engine.createShare("Note.md", "note");
  const ed = await host.bindText(h, h.files()[0] ?? "Note.md");
  ed.type(0, TEXT);
  await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
  room = h.roomIdB64u;
});
test.afterAll(async () => {
  await host?.close();
  await guest?.close();
  await relay?.close();
});

const fresh = async (role: 1 | 3) => (await host.share(room).makeLink(role)).replace(SHARE_ORIGIN, guest.origin);
const uri = (link: string) => `obsidian://multiplayer?open=${encodeURIComponent(link)}`;
// desktop render check (1280 px): OBMP_SHOTS, as in mobile-guest.spec.ts
async function shot(page: Page, name: string) {
  const dir = process.env.OBMP_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${test.info().project.name}.png`) });
}
function boxClaims(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/v1/box/")) seen.push(r.url()); });
  return seen;
}

test("OPEN-01 (C29 C31) edit link: Open in Obsidian comes before the claim and leaves the box unspent @guest @webkit", async ({ page }) => {
  const link = await fresh(3);
  const claims = boxClaims(page);
  await page.goto(link);
  const open = page.getByRole("link", { name: "Open in Obsidian" });
  await expect(open).toBeVisible();
  expect(await open.getAttribute("href")).toBe(uri(link));
  await expect(page.getByRole("button", { name: "Continue in browser" })).toBeVisible();
  await shot(page, "open-01-gate-desktop");
  // the browser would hand the URI to the OS; here the navigation is caught so the page stays put
  await page.route("obsidian://**", (r) => r.abort());
  await open.click();
  await page.waitForTimeout(1500);
  expect(claims).toEqual([]);
  await expect(page.locator(".cm-content")).toHaveCount(0);
  // the app's half: a native peer mounts the same link, which needs the box unspent
  const app = new NodePeer({ name: "App", relay: relay.wsUrl });
  try {
    const m = await app.engine.mountShare(link.replace(guest.origin, SHARE_ORIGIN), "Joined.md");
    await app.waitFor(() => app.lastStatus(m.roomIdB64u)?.state === "live", 20_000, "app live");
  } finally { await app.close(); }
});

test("OPEN-02 (C32) edit link: Continue in browser claims once and opens the editor; no app button after the claim @guest @webkit", async ({ page }) => {
  const link = await fresh(3);
  const claims = boxClaims(page);
  await page.goto(link);
  await page.getByRole("button", { name: "Continue in browser" }).click();
  await expect(page.locator(".cm-content")).toContainText(TEXT, { timeout: 20_000 });
  expect(claims.length).toBe(1);
  await expect(page.getByRole("link", { name: "Open in Obsidian" })).toHaveCount(0);   // the link is spent now
});

test("OPEN-03 (C33) view link: the editor opens at once and Open in Obsidian sits in the bar @guest @webkit", async ({ page }) => {
  const link = await fresh(1);
  await page.goto(link);
  await expect(page.locator(".cm-content")).toContainText(TEXT, { timeout: 20_000 });
  const open = page.locator(".g-bar").getByRole("link", { name: "Open in Obsidian" });
  await expect(open).toBeVisible();
  expect(await open.getAttribute("href")).toBe(uri(link));
  await shot(page, "open-03-bar-desktop");
});
