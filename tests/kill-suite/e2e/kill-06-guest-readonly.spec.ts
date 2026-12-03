// KILL-06 guest half (04 KILL-06, SPEC 12): a READ guest cannot write (editor read-only, no OP frames,
// a crafted OP_DELTA gets ERROR code 1 and nothing is persisted); after revoke-and-rotate the revoked
// link is closed and a surviving WRITE link keeps working (ADR-10).
import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { gotoGuest } from "./fixtures/guest-scene";
import { NodePeer, type TextEditor } from "./fixtures/peer";
import { parseLinkKey } from "./fixtures/link";

let relay: RelayHandle;
let guest: GuestServer;
let host: NodePeer;
let hostEd: TextEditor;
let room: string;
let readLink: string;
let writeLink: string;

test.beforeAll(async () => {
  const gport = await freePort();
  relay = await startRelay(`http://127.0.0.1:${gport}`);
  guest = await startGuestServer(relay.httpUrl, gport);
  host = new NodePeer({ name: "Alice", relay: relay.wsUrl });
  const h = await host.engine.createShare("Note.md", "note");
  room = h.roomIdB64u;
  hostEd = await host.bindText(h, h.files()[0] ?? "Note.md");
  hostEd.type(0, "Shared text.");
  await host.waitFor(() => host.lastStatus(room)?.state === "live", 15_000, "host live");
  const local = (l: string) => l.replace("https://mp-share.abhaymettu.com", guest.origin);
  readLink = local(await h.makeLink(1));
  writeLink = local(await h.makeLink(3));
});

test.afterAll(async () => {
  await host?.close();
  await guest?.close();
  await relay?.close();
});

interface Tap {
  route: WebSocketRoute | null;
  server: { send(m: Buffer): void } | null;
  fromServer: Buffer[];
  fromPage: Buffer[];
  serverClosed: boolean;
}

async function tap(page: Page): Promise<Tap> {
  const t: Tap = { route: null, server: null, fromServer: [], fromPage: [], serverClosed: false };
  await page.routeWebSocket(/\/v1\/ws/, (ws) => {
    const s = ws.connectToServer();
    t.route = ws;
    t.server = { send: (m) => s.send(m) };
    ws.onMessage((m) => {
      t.fromPage.push(Buffer.from(m as Buffer));
      s.send(m);
    });
    s.onMessage((m) => {
      t.fromServer.push(Buffer.from(m as Buffer));
      ws.send(m);
    });
    s.onClose((code, reason) => {
      t.serverClosed = true;
      void ws.close({ code, reason });
    });
    ws.onClose((code, reason) => void s.close({ code, reason }));
  });
  return t;
}

const frameType = (f: Buffer) => f[1];

function craftOpDelta(epoch: number, capId: Buffer, requestId: number): Buffer {
  const ct = randomBytes(256 + 16);
  const body = Buffer.concat([randomBytes(16), capId, Buffer.from([0]), randomBytes(24), u32(ct.length), ct, randomBytes(32), randomBytes(64)]);
  const hdr = Buffer.alloc(16);
  hdr[0] = 1;
  hdr[1] = 0x10;
  hdr[2] = 0;
  hdr[3] = 1;
  hdr.writeUInt32BE(epoch, 4);
  hdr.writeUInt32BE(body.length, 8);
  hdr.writeUInt32BE(requestId, 12);
  return Buffer.concat([hdr, body]);
}
function u32(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

test("@guest KILL-06: READ guest is read-only, crafted OP_DELTA gets ERROR 1, revoke closes it, WRITE link survives", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const ta = await tap(a);
  await a.goto(readLink);
  await expect(a.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
  await expect(a.locator(".cm-content")).toContainText("Shared text.");

  // read-only editor: typing changes nothing and sends no OP frame
  await a.locator(".cm-content").click();
  await a.keyboard.type("zzz");
  await a.waitForTimeout(500);
  await expect(a.locator(".cm-content")).not.toContainText("zzz");
  expect(ta.fromPage.filter((f) => frameType(f) === 0x10 || frameType(f) === 0x11).length).toBe(0);

  // crafted OP_DELTA from the page's socket (link cap id, current epoch)
  const challenge = ta.fromServer.find((f) => frameType(f) === 0x01)!;
  expect(challenge).toBeTruthy();
  const curEpoch = challenge.readUInt32BE(16 + 32);
  const cap = Buffer.from(parseLinkKey(readLink).capIdB64u, "base64url");
  const before = host.lastStatus(room)?.headSeq ?? 0;
  const textBefore = hostEd.text();
  const rid = 0x0bad0001;
  ta.server!.send(craftOpDelta(curEpoch, cap, rid));
  await expect
    .poll(() => ta.fromServer.find((f) => frameType(f) === 0x06 && f.readUInt32BE(12) === rid), { timeout: 5_000 })
    .toBeTruthy();
  const err = ta.fromServer.find((f) => frameType(f) === 0x06 && f.readUInt32BE(12) === rid)!;
  expect(err.readUInt16BE(16)).toBe(1); // WS_CAPABILITY_DENIED
  await a.waitForTimeout(1_000);
  expect(host.lastStatus(room)?.headSeq ?? 0).toBe(before);
  expect(hostEd.text()).toBe(textBefore);

  // WRITE guest B joins and edits
  const ctxB = await browser.newContext();
  const b = await ctxB.newPage();
  await gotoGuest(b, writeLink);
  await expect(b.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
  await b.locator(".cm-content").click();
  await b.keyboard.type("x");
  await b.getByRole("dialog", { name: "Your name" }).getByRole("textbox").fill("Bea");
  await b.getByRole("button", { name: "Join" }).click();
  await expect(b.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });

  // revoke-and-rotate the READ link
  await host.share(room).revoke(cap);
  await expect.poll(() => ta.serverClosed, { timeout: 5_000 }).toBe(true);
  await a.waitForTimeout(5_000);
  await expect(a.locator(".g-status")).not.toHaveText("Live");

  // surviving WRITE link: both directions after the rotation
  await b.locator(".cm-content").click();
  await b.keyboard.press("ControlOrMeta+End");
  await b.keyboard.type(" From Bea.");
  await host.waitFor(() => hostEd.text().includes("From Bea."), 5_000, "B's edit at host");
  hostEd.type(hostEd.text().length, " From Alice.");
  await expect(b.locator(".cm-content")).toContainText("From Alice.", { timeout: 5_000 });
  await ctxA.close();
  await ctxB.close();
});
