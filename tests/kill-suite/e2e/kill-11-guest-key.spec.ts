// KILL-11 guest half (SPEC 12 C6, 04 KILL-11 step 3): a valid #v1. link whose K_epoch is
// ASCII("TOP_SECRET_KEY_999") || 14 zero bytes. The page must reach the live state, then no request,
// header, body or WebSocket frame may carry the key, and nothing may persist it.
import { test, expect } from "@playwright/test";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { NodePeer } from "./fixtures/peer";
import { parseLinkKey } from "./fixtures/link";

const LITERAL = "TOP_SECRET_KEY_999";
const K = new Uint8Array(32);
K.set(new TextEncoder().encode(LITERAL));

let relay: RelayHandle;
let guest: GuestServer;
let host: NodePeer;
let link: string;

test.beforeAll(async () => {
  const gport = await freePort();
  relay = await startRelay(`http://127.0.0.1:${gport}`);
  guest = await startGuestServer(relay.httpUrl, gport);
  // Every 32-byte RandomPort draw during rotate() is the fixture key, so K_epoch[1] = K.
  let fixtureMode = false;
  host = new NodePeer({
    name: "Host",
    relay: relay.wsUrl,
    fill: (b) => {
      if (fixtureMode && b.length === 32) b.set(K);
      else crypto.getRandomValues(b);
    },
  });
  const h = await host.engine.createShare("Note.md", "note");
  const ed = await host.bindText(h, h.files()[0] ?? "Note.md");
  ed.type(0, "Hello from the host. https://external.test/check");
  await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
  fixtureMode = true;
  await h.rotate();
  fixtureMode = false;
  // rotate() resolves once EPOCH_ROTATE is sent, and core emits no status on an epoch change, so the
  // spec waits until a fresh link carries epoch 1
  const end = Date.now() + 10_000;
  for (;;) {
    link = (await h.makeLink(1)).replace("https://mp-share.abhaymettu.com", guest.origin);
    if (parseLinkKey(link).epoch >= 1 || Date.now() > end) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const key = parseLinkKey(link);
  expect(key.epoch).toBeGreaterThanOrEqual(1);
  expect(Buffer.from(key.kEpoch).equals(Buffer.from(K))).toBe(true);
});

test.afterAll(async () => {
  await host?.close();
  await guest?.close();
  await relay?.close();
});

test("@guest KILL-11: fragment key never leaves the page or persists", async ({ page, context }) => {
  const fragment = link.slice(link.indexOf("#") + 1);
  const needles = [LITERAL, Buffer.from(LITERAL).toString("hex"), Buffer.from(LITERAL).toString("base64url"), Buffer.from(K).toString("hex"), Buffer.from(K).toString("base64url"), fragment];
  const hits: string[] = [];
  const scan = (where: string, s: string | Buffer | null | undefined) => {
    if (s == null) return;
    const str = typeof s === "string" ? s : s.toString("latin1");
    const hex = typeof s === "string" ? "" : s.toString("hex");
    for (const n of needles) if (str.includes(n) || (hex && hex.includes(n))) hits.push(`${where}: ${n.slice(0, 24)}`);
  };
  const hosts = new Set<string>();
  page.on("request", async (r) => {
    hosts.add(new URL(r.url()).host);
    // Playwright reports the document request with the fragment attached; the wire request (guest
    // server log, below) never carries it, so the client view is checked without the fragment.
    scan(`url ${r.resourceType()}`, r.isNavigationRequest() ? r.url().split("#")[0] : r.url());
    for (const [k, v] of Object.entries(await r.allHeaders())) scan(`header ${k}`, v);
    scan("body", r.postDataBuffer());
  });
  page.on("websocket", (ws) => {
    hosts.add(new URL(ws.url()).host);
    scan("ws url", ws.url());
    ws.on("framesent", (f) => scan("ws sent", typeof f.payload === "string" ? f.payload : Buffer.from(f.payload)));
  });
  const csp: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) csp.push(m.text());
  });
  await page.addInitScript(() => {
    (window as any).__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => (window as any).__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await context.route("https://external.test/**", (route) => route.fulfill({ status: 200, body: "ok" }));
  const ext: Array<Record<string, string>> = [];
  context.on("request", async (r) => {
    if (r.url().startsWith("https://external.test/")) ext.push(await r.allHeaders());
  });

  await page.goto(link);
  await page.waitForTimeout(50);
  const href50 = await page.evaluate(() => window.location.href);
  expect(href50).not.toContain(LITERAL);
  expect(href50).not.toContain("v1.");

  // live state first: status "Live" and the host's text on screen
  await expect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
  await expect(page.locator(".cm-content")).toContainText("Hello from the host.");

  expect(await page.evaluate(() => location.hash)).toBe("");
  const storage = await page.evaluate(async () => ({
    local: localStorage.length,
    session: Object.keys(sessionStorage),
    cookie: document.cookie,
    idb: (await indexedDB.databases()).map((d) => d.name),
  }));
  // SPEC 5.13 (0.2.4), design C58: one tab-scoped session entry for this link's path, nothing anywhere else
  expect(storage).toEqual({ local: 0, session: [`obmp:${new URL(link).pathname}`], cookie: "", idb: [] });
  const other = await context.newPage();
  await other.goto(new URL(link).origin + new URL(link).pathname);
  expect(await other.evaluate(() => sessionStorage.length)).toBe(0);
  await expect(other.locator(".g-message-text")).toHaveText("This link is incomplete. Open it again from the message it came in.");
  await other.close();
  expect(await context.cookies()).toEqual([]);

  // Mod-click the external URL: new tab, no Referer
  const popup = context.waitForEvent("page");
  await page.locator(".cm-line", { hasText: "external.test" }).getByText("external.test/check").click({ modifiers: ["ControlOrMeta"] });
  await (await popup).waitForLoadState();
  expect(ext.length).toBe(1);
  expect(ext[0]["referer"]).toBeUndefined();

  // wire view: the guest server saw no fragment in any request line or header
  for (const r of guest.seen) {
    scan(`server url`, r.url);
    for (const [k, v] of Object.entries(r.headers)) scan(`server header ${k}`, String(v));
  }
  expect(hits).toEqual([]);
  expect(await page.evaluate(() => (window as any).__csp)).toEqual([]);
  expect(csp).toEqual([]);
  const allowed = new Set([new URL(guest.origin).host, new URL(relay.httpUrl).host, "external.test"]);
  expect([...hosts].filter((h) => !allowed.has(h))).toEqual([]);
});
