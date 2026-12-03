// GED-01..07 (0.2.4): the Web Guest's Live Preview editor and session against the real relay and the built guest.
// GED-01 guest-reload: an opened Edit link survives reload in its tab, same person, no second claim.
// GED-02 join keeps the editor: the keystroke that asked for a name lands, scroll and the EditorView stay.
// GED-03 checkbox (C53): one character changes at the host; on a View link the box is inert.
// GED-04 XSS: raw HTML and javascript: links stay text, nothing opens, no CSP violation.
// GED-05 phone toolbar: inside the viewport, Bold wraps the selection.
// GED-06 guest-revoke: the host revokes the link; the editor stops taking edits and says "Access removed."
// GED-07 deleted file: the open file is deleted at the host; Reading view and "Deleted." with a way to the next file.
// GED-08 guest-close: closing the tab drops the guest from the host's list within 2 s.
// Screenshots (light and dark, desktop and phone) go to OBMP_SHOTS when set.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { NodePeer, type TextEditor } from "./fixtures/peer";
import { SHARE_ORIGIN } from "./fixtures/guest-scene";
import { parseLinkKey } from "./fixtures/link";
import { VirtualFS } from "../harness/vfs";

const LONG = Array.from({ length: 90 }, (_, i) => `Line ${i + 1} of the plan.`).join("\n");
const TEXT = `---\ntitle: Plan\n---\n# Plan\n\nSome **bold** and *soft* words, a [link](https://example.test/x) and [[Other]].\n\n- [ ] milk\n- bread\n> [!note] Callout\n\n<img src=x onerror="window.__xss=1"> [bad](javascript:window.__xss=2)\n\n${LONG}\n`;
let relay: RelayHandle, guest: GuestServer, host: NodePeer, hostEd: TextEditor, room: string;

test.beforeAll(async () => {
  const gport = await freePort();
  relay = await startRelay(`http://127.0.0.1:${gport}`);
  guest = await startGuestServer(relay.httpUrl, gport);
  host = new NodePeer({ name: "Host", relay: relay.wsUrl });
  const h = await host.engine.createShare("Plan.md", "note");
  hostEd = await host.bindText(h, h.files()[0] ?? "Plan.md");
  hostEd.type(0, TEXT);
  await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
  room = h.roomIdB64u;
});
test.afterAll(async () => { await host?.close(); await guest?.close(); await relay?.close(); });

/** a link on the local guest; `hooks` adds ?obmp-test (window.__obmpTest) before the fragment */
const local = (l: string, hooks = false) => l.replace(SHARE_ORIGIN, guest.origin).replace("#", hooks ? "?obmp-test#" : "#");
const link = async (role: 1 | 3, hooks = false) => local(await host.share(room).makeLink(role), hooks);
const hook = <T>(page: Page, name: string) => page.evaluate((n) => (window as any).__obmpTest?.[n]?.() ?? -1, name) as Promise<T>;

async function shot(page: Page, name: string) {
  const dir = process.env.OBMP_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(dir, `${name}-${scheme}-${test.info().project.name}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
async function live(page: Page) {
  await expect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
  await expect(page.locator(".cm-content")).toContainText("Line 1 of the plan.");
}
/** CodeMirror renders only the lines in view: scroll down until the line is in the DOM, and return it */
async function reveal(page: Page, text: string) {
  const line = page.locator(".cm-line", { hasText: text });
  for (let i = 0; i < 40 && (await line.count()) === 0; i++) {
    await page.evaluate(() => { document.querySelector(".cm-scroller")?.scrollBy(0, 300); window.scrollBy(0, 300); });
    await page.waitForTimeout(50);
  }
  await line.first().scrollIntoViewIfNeeded();
  return line.first();
}
async function openEdit(page: Page, hooks = false) {
  await page.goto(await link(3, hooks));
  await page.getByRole("button", { name: "Continue in browser" }).click();
  await live(page);
}
/** the first keystroke asks for a name; the letter lands once the person joins */
async function typeAndJoin(page: Page, line: string, ch: string, name: string, tap = false) {
  const l = await reveal(page, line);
  if (tap) await l.tap(); else await l.click();
  await page.keyboard.type(ch);
  await page.getByRole("textbox", { name: "Your name" }).fill(name);
  const join = page.getByRole("button", { name: "Join" });
  if (tap) await join.tap(); else await join.click();
}

test("GED-01 guest-reload: reload keeps the same person and claims nothing twice @guest @webkit", async ({ page }) => {
  await openEdit(page, true);
  expect(await hook<number>(page, "claims")).toBe(1);
  await typeAndJoin(page, "Line 3 of the plan.", "Z", "Ann");
  await expect.poll(() => hostEd.text()).toContain("Line 3 of the plan.Z");
  await page.reload();
  await live(page);
  expect(await hook<number>(page, "claims")).toBe(0);
  await expect(page.getByRole("textbox", { name: "Your name" })).toHaveCount(0);
  await (await reveal(page, "Line 4 of the plan.")).click();
  await page.keyboard.type("Y");
  await expect.poll(() => hostEd.text()).toContain("Line 4 of the plan.Y");
  await shot(page, "ged-01-edit");
  // another tab never sees this tab's link
  const other = await page.context().newPage();
  await other.goto(`${guest.origin}/r/${room}`);
  await expect(other.locator(".g-message-text")).toBeVisible();
  await expect(other.locator(".cm-content")).toHaveCount(0);
  await other.close();
});

test("GED-02 join keeps the editor, its scroll and the first letter @guest @webkit", async ({ page }) => {
  await openEdit(page, true);
  const line = await reveal(page, "Line 80 of the plan.");
  await line.click();
  const views = await hook<number>(page, "views");
  const top = await hook<number>(page, "scrollTop");
  await page.keyboard.type("h");
  await page.getByRole("textbox", { name: "Your name" }).fill("Bo");
  await page.getByRole("button", { name: "Join" }).click();
  await expect.poll(() => hostEd.text()).toContain("Line 80 of the plan.h");
  expect(await hook<number>(page, "views")).toBe(views);
  expect(Math.abs((await hook<number>(page, "scrollTop")) - top)).toBeLessThan(40);
});

test("GED-03 checkbox flips one character at the host; inert on a View link @guest @webkit", async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await openEdit(page);
  await typeAndJoin(page, "Line 2 of the plan.", "k", "Cy");
  await expect.poll(() => hostEd.text()).toContain("Line 2 of the plan.k");
  await (await reveal(page, "Line 5 of the plan.")).click();
  const before = hostEd.text();
  await page.locator("input.g-lp-task").first().click();
  await expect.poll(() => hostEd.text()).toContain("- [x] milk");
  expect(hostEd.text().length).toBe(before.length);
  await ctx.close();
  const view = await browser.newPage();
  await view.goto(await link(1));
  await live(view);
  const t0 = hostEd.text();
  await view.locator("input.g-lp-task").first().click({ force: true });
  await view.waitForTimeout(500);
  expect(hostEd.text()).toBe(t0);
  await expect(view.locator(".cm-content")).toHaveAttribute("contenteditable", "false");
  await shot(view, "ged-03-reading");
  await view.close();
});

test("GED-04 raw HTML and javascript: links stay text @guest @webkit", async ({ page }) => {
  const csp: string[] = [];
  await page.exposeFunction("__cspHit", (v: string) => csp.push(v));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window as any).__cspHit(e.violatedDirective)));
  await page.goto(await link(1));
  await live(page);
  // CodeMirror's own spacers are <img class="cm-widgetBuffer"> with no src; nothing from the note renders as an element
  expect(await page.locator(".cm-content img:not(.cm-widgetBuffer), .cm-content img[src], .cm-content script").count()).toBe(0);
  await expect(page.locator(".cm-content")).toContainText('<img src=x onerror="window.__xss=1">');
  await page.locator(".cm-line", { hasText: "bad" }).getByText("bad").first().click();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
  expect(page.url()).toContain(guest.origin);
  expect(csp).toEqual([]);
});

test("GED-05 phone toolbar sits in the viewport and Bold wraps the selection @guest @webkit", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  const page = await ctx.newPage();
  await openEdit(page);
  await typeAndJoin(page, "Line 6 of the plan.", "Q", "Di", true);
  await expect.poll(() => hostEd.text()).toContain("Line 6 of the plan.Q");
  const bar = page.locator(".g-toolbar");
  await expect(bar).toBeVisible();
  const box = await bar.boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(844 + 1);
  // select the word "Line" on line 7 (end of the word, then Shift+Left x4), Bold from the toolbar
  const l7 = await reveal(page, "Line 7 of the plan.");
  await l7.tap();
  await page.keyboard.press("Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.locator('.g-toolbar [data-tool="bold"]').dispatchEvent("pointerdown");
  await expect.poll(() => hostEd.text()).toContain("**Line** 7 of the plan.");
  await shot(page, "ged-05-phone");
  await ctx.close();
});

test("GED-06 guest-revoke: the editor stops and says Access removed @guest @webkit", async ({ page }) => {
  const l = await link(3, true);
  await page.goto(l);
  await page.getByRole("button", { name: "Continue in browser" }).click();
  await live(page);
  await typeAndJoin(page, "Line 8 of the plan.", "R", "Ed");
  await expect.poll(() => hostEd.text()).toContain("Line 8 of the plan.R");
  const cap = Buffer.from(parseLinkKey(l).capIdB64u, "base64url");
  await host.share(room).revoke(cap);
  await expect(page.locator(".g-banner")).toContainText("Access removed.", { timeout: 5_000 });
  await expect(page.locator(".cm-content")).toHaveAttribute("contenteditable", "false");
  await shot(page, "ged-06-revoked");
  // the tab forgets the link: a reload asks for a new one
  await page.reload();
  await expect(page.locator(".cm-content")).toHaveCount(0);
});

test("GED-07 deleted file: Reading view, Deleted., and the next file @guest @webkit", async ({ page }) => {
  const vfs = new VirtualFS();
  vfs.externalWrite("Proj/a.md", "# A\n\nFirst file.\n");
  vfs.externalWrite("Proj/b.md", "# B\n\nSecond file.\n");
  const owner = new NodePeer({ name: "Owner", relay: relay.wsUrl, disk: vfs });
  try {
    const h = await owner.engine.createShare("Proj", "folder");
    await owner.waitFor(() => owner.lastStatus(h.roomIdB64u)?.state === "live" && h.files().length === 2, 15_000, "folder live");
    await page.goto(local(await h.makeLink(1)));
    await expect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
    await expect(page.locator(".cm-content")).toContainText("First file.");
    vfs.externalDelete("Proj/a.md");
    await expect(page.locator(".g-banner")).toContainText("Deleted.", { timeout: 10_000 });
    await expect(page.locator(".cm-content")).toHaveAttribute("contenteditable", "false");
    await shot(page, "ged-07-deleted");
    await page.locator(".g-banner button").click();
    await expect(page.locator(".cm-content")).toContainText("Second file.");
  } finally {
    await owner.close();
  }
});

test("GED-08 guest-close: closing the tab drops the guest from the host's list within 2 s @guest @webkit", async ({ browser }) => {
  const peersNow = () => {
    const ev = host.events.filter((e) => e.type === "presence" && e.roomIdB64u === room).at(-1) as { peers: Array<{ name: string }> } | undefined;
    return ev?.peers.map((p) => p.name) ?? [];
  };
  const page = await browser.newPage();
  await openEdit(page);
  await typeAndJoin(page, "Line 9 of the plan.", "G", "Flo");
  await expect.poll(peersNow, { timeout: 10_000 }).toContain("Flo");
  const t0 = Date.now();
  await page.close({ runBeforeUnload: true });
  await expect.poll(peersNow, { timeout: 2_000 }).not.toContain("Flo");
  expect(Date.now() - t0).toBeLessThan(2_000);
});

// GED-09 (design-gate C48): the relay's QUOTA_EXCEEDED reaches the guest as one alert; the guest shows "This share is full."
test("GED-09 share full: the banner says so @guest @webkit", async ({ page }) => {
  await openEdit(page, true);
  await page.evaluate(() => (window as any).__obmpTest.alert("QUOTA_EXCEEDED"));
  await expect(page.locator(".g-banner")).toHaveText("This share is full.");
});
