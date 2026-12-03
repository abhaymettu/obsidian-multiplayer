// MOB-01..02 (0.2.4 universal): the Web Guest on a phone-sized touch screen (390 x 844, isMobile, hasTouch) in
// WebKit (the Mobile Safari engine) and Chromium, against the real relay and the built guest. A host peer and the
// guest co-edit one note; then the guest's tab closes and its caret and pill leave the host at once (PRES-E2E).
// Screenshots go to OBMP_SHOTS when set (the lane keeps them beside RESULT.md).
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { EngineEvent } from "@obsidian-mp/core";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { NodePeer, type TextEditor } from "./fixtures/peer";
import { SHARE_ORIGIN } from "./fixtures/guest-scene";

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
const TEXT = "# Field notes\n\nThe tide came in early today.\n";
let relay: RelayHandle;
let guest: GuestServer;
let host: NodePeer;
let hostEd: TextEditor;
let room: string;

test.beforeAll(async () => {
  const gport = await freePort();
  relay = await startRelay(`http://127.0.0.1:${gport}`);
  guest = await startGuestServer(relay.httpUrl, gport);
  host = new NodePeer({ name: "Host", relay: relay.wsUrl });
  const h = await host.engine.createShare("Field notes.md", "note");
  hostEd = await host.bindText(h, h.files()[0] ?? "Field notes.md");
  hostEd.type(0, TEXT);
  await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
  room = h.roomIdB64u;
});
test.afterAll(async () => {
  await host?.close();
  await guest?.close();
  await relay?.close();
});

const peersAtHost = () => {
  const p = [...host.events].reverse().find((e): e is Extract<EngineEvent, { type: "presence" }> => e.type === "presence" && e.roomIdB64u === room);
  return p ? p.peers.map((x) => x.name) : [];
};
async function shot(page: Page, name: string) {
  const dir = process.env.OBMP_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${test.info().project.name}.png`) });
}
async function noOverflow(page: Page) {
  const w = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: window.innerWidth }));
  expect(w.doc, JSON.stringify(w)).toBeLessThanOrEqual(w.vw);
  expect(w.body, JSON.stringify(w)).toBeLessThanOrEqual(w.vw);
}

test("MOB-01 (C25 C26 C27) phone: gate, join, type, converge, see the host's caret, no overflow or zoom traps @guest @webkit", async ({ browser }) => {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  const link = (await host.share(room).makeLink(3)).replace(SHARE_ORIGIN, guest.origin).replace("#", "?obmp-test#");
  await page.goto(link);
  // the gate: both choices are thumb-sized, nothing claimed yet
  const app = page.getByRole("link", { name: "Open in Obsidian" }), browse = page.getByRole("button", { name: "Continue in browser" });
  for (const b of [app, browse]) { const r = await b.boundingBox(); expect(r!.height).toBeGreaterThanOrEqual(44); }
  await noOverflow(page);
  await shot(page, "mob-01-gate");
  await browse.tap();
  await expect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
  await expect(page.locator(".cm-content")).toContainText("The tide came in early today.");
  await noOverflow(page);

  // first edit asks for a name; inputs are 16 px so iOS does not zoom on focus
  await page.locator(".cm-line", { hasText: "The tide" }).tap();
  await page.keyboard.type("x");
  const name = page.getByRole("dialog", { name: "Your name" }).getByRole("textbox");
  await expect(name).toBeVisible();
  expect(await name.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
  expect(await page.locator(".cm-content").evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
  await name.fill("Bea");
  await shot(page, "mob-01-name");
  await page.getByRole("button", { name: "Join" }).tap();

  // live typing converges both ways
  await page.locator(".cm-line", { hasText: "The tide" }).tap();
  await page.keyboard.press("End");
  await page.keyboard.type(" Gulls on the jetty.");
  await host.waitFor(() => hostEd.text().includes("Gulls on the jetty."), 15_000, "guest text at host");
  hostEd.type(hostEd.text().length, "Low tide at six.\n");
  await expect(page.locator(".cm-content")).toContainText("Low tide at six.", { timeout: 15_000 });
  const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
  // Live Preview hides markup, so compare the editor's document, not its rendered text
  const guestDoc = () => page.evaluate(() => (window as unknown as { __obmpTest: { text(): string } }).__obmpTest.text());
  expect(lines(await guestDoc())).toEqual(lines(hostEd.text()));

  // presence both ways: the host's caret renders on the phone, the guest shows up at the host
  const at = hostEd.text().indexOf("tide");
  hostEd.bound!.presence({ anchor: at, head: at });
  await expect(page.locator(".obmp-caret")).toHaveCount(1, { timeout: 15_000 });
  await host.waitFor(() => peersAtHost().includes("Bea"), 15_000, "guest presence at host");
  await expect(page.locator(".g-peers")).toBeVisible();
  await noOverflow(page);
  await shot(page, "mob-01-editing");
  await page.locator(".g-peers").tap();
  await expect(page.locator(".g-pop")).toBeVisible();
  await noOverflow(page);
  await shot(page, "mob-01-people");
  await page.locator(".g-peers").tap();

  // PRES-E2E: the tab closes; the host drops the guest's caret and pill in under 2 s
  const t0 = Date.now();
  await page.close();   // pagehide fires (runBeforeUnload: true defers WebKit's close past this window: a harness artifact)
  await host.waitFor(() => !peersAtHost().includes("Bea"), 2_000, "guest presence gone after tab close");
  test.info().annotations.push({ type: "leave-ms", description: String(Date.now() - t0) });
  await ctx.close();
});

test("MOB-02 (C25 C26) phone: a view link opens straight to the note with Open in Obsidian in the bar, no overflow @guest @webkit", async ({ browser }) => {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  const link = (await host.share(room).makeLink(1)).replace(SHARE_ORIGIN, guest.origin);
  await page.goto(link);
  await expect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
  const open = page.locator(".g-bar").getByRole("link", { name: "Open in Obsidian" });
  await expect(open).toBeVisible();
  expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.locator(".g-ro")).toHaveText("Read-only");
  await noOverflow(page);
  await shot(page, "mob-02-view");
  await ctx.close();
});
