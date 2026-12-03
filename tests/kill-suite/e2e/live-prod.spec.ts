// Live production smoke (opt-in, OBMP_LIVE=1): the deployed relay (https://mp-relay.abhaymettu.com) and the
// deployed Web Guest (https://mp-share.abhaymettu.com) with real Chromium and WebKit, plus Obsidian desktop
// running a published plugin build (OBMP_PLUGIN_DIR, e.g. the GitHub Release assets). Every room is a fresh
// throwaway with synthetic text; the relay's room TTL sweeps them. Receipts go to artifacts/live-prod/.
//
//   OBMP_LIVE=1 pnpm exec playwright test live-prod --project guest-chromium --project guest-webkit
//   OBMP_LIVE=1 OBMP_PLUGIN_DIR=<release dir> pnpm exec playwright test live-prod --project obsidian
import { test, expect } from "./fixtures/test";
import { webkit, devices, type Browser, type Page, type BrowserContext } from "@playwright/test";
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS, openFile } from "./fixtures/obsidian";
import { NodePeer } from "./fixtures/peer";
import { gotoGuest } from "./fixtures/guest-scene";

const RELAY = process.env.OBMP_LIVE_RELAY ?? "https://mp-relay.abhaymettu.com";
const SHARE = "https://mp-share.abhaymettu.com";
const OUT = join(ARTIFACTS, "live-prod");
mkdirSync(OUT, { recursive: true });
const LOG = join(OUT, "receipts.jsonl");
const receipt = (o: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n");

test.skip(!process.env.OBMP_LIVE, "live production smoke runs only with OBMP_LIVE=1");

const NOTE = [
  "# OBMP live prod smoke test",
  "",
  "Synthetic note for the 0.2.3 launch check.",
  "",
  "- first item",
  "- **bold item**",
  "- [a link](https://example.com)",
  "",
].join("\n");
const PATH = "OBMP live prod smoke.md";

/** Collects page errors, console errors and WebSocket opens; the guest must open one socket and keep it. */
function watch(page: Page) {
  const w = { errors: [] as string[], sockets: [] as string[], closed: 0, socketLog: [] as string[] };
  const t0 = Date.now(), at = (what: string) => w.socketLog.push(`${Date.now() - t0} ms ${what}`);
  page.on("console", (m) => { if (/obmp-ws/.test(m.text())) at(m.text()); });
  page.on("pageerror", (e) => w.errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") w.errors.push(`console: ${m.text()}`); });
  page.on("websocket", (ws) => { w.sockets.push(ws.url().replace(/\?.*/, "?…")); at("open"); ws.on("close", () => { w.closed++; at("close"); }); });
  return w;
}

async function host(name: string) {
  const h = new NodePeer({ name, relay: RELAY, initials: "HS" });
  const share = await h.engine.createShare(PATH, "note");
  const ed = await h.bindText(share, share.files()[0] ?? PATH);
  ed.edit(0, 0, NOTE);
  await h.waitFor(() => h.lastStatus(share.roomIdB64u)?.state === "live", 20_000, "host live");
  return { h, share, ed };
}

async function until(pred: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("@guest @webkit live prod: View-only link renders the note and follows a host edit", async ({ browser, browserName }) => {
  const { h, share, ed } = await host("Host");
  let ctx: BrowserContext | undefined;
  try {
    const link = await share.makeLink(1);
    expect(link.startsWith(`${SHARE}/r/`)).toBe(true);
    ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    const gp = await ctx.newPage();
    const w = watch(gp);
    const t0 = Date.now();
    await gp.goto(link);
    await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
    const openMs = Date.now() - t0;
    await expect(gp.locator(".g-ro")).toHaveText("Read-only");
    await expect(gp.locator(".cm-content")).toContainText("OBMP live prod smoke test");
    await expect(gp.locator(".cm-content")).toContainText("bold item");
    await expect(gp.locator(".cm-content")).toContainText("a link");
    expect(gp.url()).not.toContain("#"); // boot.js scrubbed the key fragment

    const tok = `Live edit ${browserName} ${Date.now().toString(36)}`;
    const t1 = Date.now();
    ed.edit(ed.text().length, ed.text().length, `\n${tok}\n`);
    await expect(gp.locator(".cm-content")).toContainText(tok, { timeout: 2_000 });
    const hostToGuestMs = Date.now() - t1;
    await gp.waitForTimeout(3_000); // a reconnect loop would open more sockets in this window
    await gp.screenshot({ path: join(OUT, `view-only-${browserName}.png`) });
    receipt({ flow: "view-only", browserName, room: share.roomIdB64u.slice(0, 8), openMs, hostToGuestMs, sockets: w.sockets.length, closed: w.closed, errors: w.errors });
    expect(w.errors).toEqual([]);
    expect(w.sockets.length).toBe(1);
    expect(w.closed).toBe(0);
    expect(hostToGuestMs).toBeLessThan(2_000);
  } finally {
    await ctx?.close();
    await h.close();
  }
});

test("@guest @webkit live prod: single-use Editor link claims its box, edits converge, a second open is refused", async ({ browser, browserName }) => {
  const { h, share, ed } = await host("Host");
  const ctxs: BrowserContext[] = [];
  try {
    const link = await share.makeLink(3);
    const c1 = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    ctxs.push(c1);
    const gp = await c1.newPage();
    const w = watch(gp);
    const boxes: Array<[string, number]> = [];
    gp.on("response", (r) => { if (r.url().includes("/v1/box/") && r.request().method() !== "OPTIONS") boxes.push([r.request().method(), r.status()]); });
    await gotoGuest(gp, link);
    await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
    await expect(gp.locator(".cm-content")).toContainText("OBMP live prod smoke test");
    expect(boxes).toEqual([["POST", 200]]);   // 0.2.4 nonce claim

    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    await gp.keyboard.type("G");
    const dlg = gp.getByRole("dialog", { name: "Your name" });
    await expect(dlg).toBeVisible();
    await dlg.getByRole("textbox").fill("Smoke Guest");
    await dlg.getByRole("button", { name: "Join" }).click();
    await expect(dlg).toBeHidden();

    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    const tok = `Guest edit ${browserName} ${Date.now().toString(36)}`;
    const t0 = Date.now();
    await gp.keyboard.insertText(tok);
    await until(() => ed.text().includes(tok), 2_000, "guest edit at host");
    const guestToHostMs = Date.now() - t0;

    // presence: the host sees the guest's named cursor; the guest sees the host's badge
    ed.presence(3);
    await until(() => h.events.some((e: any) => e.type === "presence" && JSON.stringify(e).includes("Smoke Guest")), 10_000, "guest presence at host");
    await expect(gp.locator(".obmp-caret .obmp-badge", { hasText: "HS" })).toHaveCount(1, { timeout: 10_000 });

    const tok2 = `Host reply ${Date.now().toString(36)}`;
    const t1 = Date.now();
    ed.edit(ed.text().length, ed.text().length, `\n${tok2}`);
    await expect(gp.locator(".cm-content")).toContainText(tok2, { timeout: 2_000 });
    const hostToGuestMs = Date.now() - t1;
    await gp.screenshot({ path: join(OUT, `editor-${browserName}.png`) });

    // the same link a second time: the box is burned, the relay answers 404 and the guest says so
    const c2 = await browser.newContext({ viewport: { width: 800, height: 500 } });
    ctxs.push(c2);
    const g2 = await c2.newPage();
    const w2 = watch(g2);
    const boxes2: Array<[string, number]> = [];
    g2.on("response", (r) => { if (r.url().includes("/v1/box/") && r.request().method() !== "OPTIONS") boxes2.push([r.request().method(), r.status()]); });
    await gotoGuest(g2, link);
    await expect(g2.locator(".g-message-text")).toHaveText("This link was already used. Ask for a new one.", { timeout: 20_000 });
    await expect(g2.locator(".cm-content")).toHaveCount(0);
    expect(boxes2).toEqual([["POST", 404]]);
    await g2.screenshot({ path: join(OUT, `editor-spent-${browserName}.png`) });

    receipt({ flow: "editor-single-use", browserName, room: share.roomIdB64u.slice(0, 8), boxes, boxes2, guestToHostMs, hostToGuestMs, sockets: w.sockets.length, closed: w.closed, socketLog: w.socketLog, errors: w.errors, spentErrors: w2.errors });
    expect(w.errors).toEqual([]);
    expect(w.sockets.length).toBe(1);
    expect(w.closed).toBe(0);
    expect(guestToHostMs).toBeLessThan(2_000);
    expect(hostToGuestMs).toBeLessThan(2_000);
    // the spent open logs only the browser's own line for the 404 fetch
    expect(w2.errors.filter((e) => !/404/.test(e))).toEqual([]);
  } finally {
    for (const c of ctxs) await c.close();
    await h.close();
  }
});

test("@guest live prod: Propose (agent key on a folder share) proposals reach the host, one rejected and one accepted", async () => {
  // proposals need a folder share (C42: a note share has no .agents/); the plugin's folder share is the same engine call
  const h = new NodePeer({ name: "Host", relay: RELAY, initials: "HS" });
  const agent = new NodePeer({ name: "smoke-agent", relay: RELAY, agent: "Smoke Agent" });
  try {
    const share = await h.engine.createShare("Smoke", "folder");
    const hp = "Smoke/Plan.md";
    await share.agentEdit(hp, [], { newText: NOTE }, "direct");
    await h.waitFor(() => h.lastStatus(share.roomIdB64u)?.state === "live", 20_000, "host live");
    const key = await share.makeAgentKey({ name: "Smoke Agent", slug: "smoke-agent", role: 3, expiresInS: 3600, mode: "propose" });
    const a: any = await agent.engine.mountShare(key.key, "");
    await agent.waitFor(() => a.state === "live" && a.files().includes("Plan.md"), 30_000, "agent live");
    const hostText = async () => (await share.read(hp)).text;

    let v = await a.read("Plan.md");
    expect(v.text).toBe(NOTE);
    await a.agentEdit("Plan.md", v.version, { newText: v.text + "\nProposed line one (reject me).\n" }, "propose");
    const t0 = Date.now();
    await until(() => share.proposals(hp).length === 1, 5_000, "proposal 1 at host");
    const proposeMs = Date.now() - t0;
    expect(await hostText()).not.toContain("Proposed line one");
    await share.rejectProposal(hp, share.proposals(hp)[0].pidHex);
    await until(() => share.proposals(hp).length === 0, 5_000, "proposal 1 rejected");

    v = await a.read("Plan.md");
    await a.agentEdit("Plan.md", v.version, { newText: v.text + "\nProposed line two (accept me).\n" }, "propose");
    await until(() => share.proposals(hp).length === 1, 5_000, "proposal 2 at host");
    await share.acceptProposal(hp, share.proposals(hp)[0].pidHex);
    await until(() => share.proposals(hp).length === 0, 5_000, "proposal 2 accepted");
    const final = await hostText();
    expect(final).toContain("Proposed line two (accept me).");
    expect(final).not.toContain("Proposed line one");
    receipt({ flow: "propose", room: share.roomIdB64u.slice(0, 8), proposeMs, accepted: true, rejected: true });
  } finally {
    await agent.close();
    await h.close();
  }
});

test("@obsidian live prod: Obsidian with the published plugin shares a note, a Chromium guest co-edits it, disk converges", async ({ obsidian, browser }) => {
  test.setTimeout(180_000);
  const ob = await obsidian({ name: "live-prod", files: { [PATH]: NOTE }, pluginData: { displayName: "Smoke Host", initials: "SH", shares: [] } });
  const op = ob.page;
  const manifest = await op.evaluate(() => (window as any).app.plugins.plugins["multiplayer"].manifest.version as string);
  const relayUrl = await op.evaluate(() => (window as any).app.plugins.plugins["multiplayer"].settings?.relayUrl as string);
  await ob.setViewport(1100, 720, 1);
  await openFile(op, PATH);
  const { room, link } = await op.evaluate(async (p) => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath(p));
    return { room: handle.roomIdB64u as string, link: (await handle.makeLink(3)) as string };
  }, PATH);
  await op.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  expect(link.startsWith(`${SHARE}/r/`)).toBe(true);

  const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
  try {
    const gp = await ctx.newPage();
    const w = watch(gp);
    await gotoGuest(gp, link.replace("#", "?obmp-test#"));
    await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
    await expect(gp.locator(".cm-content")).toContainText("Synthetic note for the 0.2.3 launch check.");
    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    await gp.keyboard.type("G");
    const dlg = gp.getByRole("dialog", { name: "Your name" });
    await expect(dlg).toBeVisible();
    await dlg.getByRole("textbox").fill("Smoke Guest");
    await dlg.getByRole("button", { name: "Join" }).click();
    await expect(dlg).toBeHidden();

    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    const fromGuest = "Hello from the live guest.";
    const t0 = Date.now();
    await gp.keyboard.insertText(fromGuest);
    await op.waitForFunction((s) => (window as any).app.workspace.activeEditor.editor.getValue().includes(s), fromGuest, { timeout: 5_000, polling: 10 });
    const guestToObsidianMs = Date.now() - t0;

    const fromObsidian = "\nHello from live Obsidian.";
    const t1 = Date.now();
    await op.evaluate((s) => {
      const ed = (window as any).app.workspace.activeEditor.editor;
      ed.replaceRange(s, ed.offsetToPos(ed.getValue().length));
      ed.setCursor(ed.offsetToPos(ed.getValue().length));
    }, fromObsidian);
    await expect(gp.locator(".cm-content")).toContainText("Hello from live Obsidian.", { timeout: 5_000 });
    const obsidianToGuestMs = Date.now() - t1;

    // Carets. Presence is unsequenced and can outrun the op its caret points into; the guest on mp-share re-resolves
    // it when the op lands (core reresolvePresence, tests/kill-suite/core/presence-before-op.test.ts). The published
    // 0.2.3 plugin predates that fix: its caret for the guest can stay hidden until the guest moves, so for 0.2.3 the
    // Obsidian side is checked after a guest cursor move and the first look is recorded.
    await expect(gp.locator(".obmp-caret .obmp-badge", { hasText: "SH" })).toHaveCount(1, { timeout: 10_000 });
    const sg = op.locator(".obmp-caret .obmp-badge", { hasText: "SG" });
    const obsidianFirst = await expect(sg).toHaveCount(1, { timeout: 10_000 }).then(() => true, () => false);
    if (!obsidianFirst) {
      expect(manifest, "a plugin with the re-resolve fix shows the guest's caret without a cursor move").toBe("0.2.3");
      await gp.keyboard.press("ArrowLeft");
      await expect(sg).toHaveCount(1, { timeout: 5_000 });
    }

    const guestText = await gp.evaluate(() => (window as any).__obmpTest.text() as string);
    const t2 = Date.now();
    await expect.poll(() => readFileSync(join(ob.vault, PATH), "utf8"), { timeout: 6_000, intervals: [100] }).toBe(guestText);
    const diskMs = Date.now() - t2;
    await op.screenshot({ path: join(OUT, "obsidian-0.2.3.png") });
    await gp.screenshot({ path: join(OUT, "obsidian-guest-chromium.png") });
    writeFileSync(join(OUT, "obsidian-disk.md"), readFileSync(join(ob.vault, PATH), "utf8"));
    receipt({ flow: "obsidian-roundtrip", manifest, relayUrl, obsidianSeesGuestCaretFirst: obsidianFirst, room: room.slice(0, 8), guestToObsidianMs, obsidianToGuestMs, diskMs, sockets: w.sockets.length, closed: w.closed, errors: w.errors });
    expect(manifest).toBe(JSON.parse(readFileSync(join(import.meta.dirname, "../../../manifest.json"), "utf8")).version);   // the release under test
    expect(w.errors).toEqual([]);
    expect(w.sockets.length).toBe(1);
    expect(guestToObsidianMs).toBeLessThan(2_000);
    expect(obsidianToGuestMs).toBeLessThan(2_000);
  } finally {
    await ctx.close();
  }
});

// Live prod 2026-12-02 (Abhay, 17:49): a guest closed its browser tab and its caret stayed in his Obsidian. Presence had
// no leave and no expiry; the guest on mp-share now sends a presence leave on pagehide or hidden (ttl 0, zero doc), which
// the published 0.2.3 plugin resolves to no doc and no offset, so it draws no caret. Its status-bar badge stays in 0.2.3
// (a receiver that drops ttl-0 peers ships in 0.2.4); recorded, not asserted.
test("@obsidian live prod: a guest that closes its tab or navigates away takes its caret out of Obsidian (Chromium and WebKit)", async ({ obsidian, browser }) => {
  test.setTimeout(300_000);
  const ob = await obsidian({ name: "live-leave", files: { [PATH]: NOTE }, pluginData: { displayName: "Smoke Host", initials: "SH", shares: [] } });
  const op = ob.page;
  const manifest = await op.evaluate(() => (window as any).app.plugins.plugins["multiplayer"].manifest.version as string);
  await ob.setViewport(1100, 720, 1);
  await openFile(op, PATH);
  const room = await op.evaluate(async (p) => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath(p));
    (window as any).__leaveHandle = handle;
    return handle.roomIdB64u as string;
  }, PATH);
  await op.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  const deps = process.env.OBMP_WEBKIT_DEPS ?? join(homedir(), ".cache", "ms-playwright", "obmp-webkit-deps");
  const wk = await webkit.launch(process.platform === "linux" && existsSync(deps) ? { executablePath: join(import.meta.dirname, "scripts", "webkit-run.sh") } : {});
  const engines: Array<[string, Browser]> = [["chromium", browser], ["webkit", wk]];
  const caret = (initials: string) => op.locator(".obmp-caret .obmp-badge", { hasText: initials });
  const badge = (initials: string) => op.locator(".obmp-status-peers .obmp-badge", { hasText: initials });
  try {
    for (const [engine, b] of engines) {
      for (const how of ["navigate", "close"] as const) {
        const initials = `${engine[0].toUpperCase()}${how[0].toUpperCase()}`;   // CC, CN, WC, WN
        const link = await op.evaluate(async () => (await (window as any).__leaveHandle.makeLink(3)) as string);
        const ctx = await b.newContext({ viewport: { width: 1100, height: 720 } });
        try {
          const gp = await ctx.newPage();
          const w = watch(gp);
          await gotoGuest(gp, link.replace("#", "?obmp-test#"));
          await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 30_000 });
          await gp.locator(".cm-content").click();
          await gp.keyboard.press("ControlOrMeta+End");
          await gp.keyboard.type("x");
          const dlg = gp.getByRole("dialog", { name: "Your name" });
          await expect(dlg).toBeVisible();
          await dlg.getByRole("textbox").fill(`${engine[0].toUpperCase()}${engine.slice(1)} ${how[0].toUpperCase()}${how.slice(1)}`);   // initials CC, CN, WC, WN
          await dlg.getByRole("button", { name: "Join" }).click();
          await expect(dlg).toBeHidden();
          await gp.locator(".cm-content").click();
          await gp.keyboard.press("ControlOrMeta+End");
          await gp.keyboard.press("ArrowLeft");
          await expect(caret(initials)).toHaveCount(1, { timeout: 10_000 });
          const t0 = Date.now();
          if (how === "close") await gp.close({ runBeforeUnload: true });
          else await gp.goto("about:blank");
          const gone = await expect(caret(initials)).toHaveCount(0, { timeout: 8_000 }).then(() => true, () => false);
          const goneMs = gone ? Date.now() - t0 : null;
          const badgeStays = (await badge(initials).count()) > 0;
          const peersAfter = await op.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.peerViews(r).map((p: any) => ({ initials: p.initials, path: p.path ?? null, head: p.head ?? null })), room);
          await op.screenshot({ path: join(OUT, `leave-${engine}-${how}.png`) });
          receipt({ flow: "guest-leave", engine, how, manifest, room: room.slice(0, 8), caretGone: gone, goneMs, statusBadgeStays: badgeStays, peersAfter, errors: w.errors });
          expect(gone, `${engine} ${how}: the guest caret leaves Obsidian`).toBe(true);
          expect(goneMs!).toBeLessThan(2_000);
          expect(w.errors).toEqual([]);
        } finally {
          await ctx.close();
        }
      }
    }
  } finally {
    await wk.close();
  }
});

// UX audit repro checks (obmp-ux-bug-audit PROPOSAL.md 192-200), live with the published plugin.
// 1: the shared note open in two Obsidian panes; typing in one must not double in the other pane, the guest or on disk
//    (binding.ts forwards every transaction that is not mpRemote; Obsidian syncs same-file panes with its own transactions).
// 2: one pane in Reading view while the guest edits: the preview follows.
test("@obsidian live prod: split view on the shared note types once, and a Reading view pane follows guest edits", async ({ obsidian, browser }) => {
  test.setTimeout(240_000);
  const ob = await obsidian({ name: "live-split", files: { [PATH]: NOTE }, pluginData: { displayName: "Smoke Host", initials: "SH", shares: [] } });
  const op = ob.page;
  const manifest = await op.evaluate(() => (window as any).app.plugins.plugins["multiplayer"].manifest.version as string);
  await ob.setViewport(1400, 800, 1);
  await openFile(op, PATH);
  const { room, link } = await op.evaluate(async (p) => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath(p));
    return { room: handle.roomIdB64u as string, link: (await handle.makeLink(3)) as string };
  }, PATH);
  await op.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  // pane B: the same file in a split, source mode
  await op.evaluate(async (p) => {
    const app = (window as any).app;
    const leaf = app.workspace.getLeaf("split", "vertical");
    await leaf.openFile(app.vault.getAbstractFileByPath(p), { state: { mode: "source" } });
  }, PATH);
  await expect(op.locator(".workspace-leaf .cm-content")).toHaveCount(2, { timeout: 10_000 });
  await op.waitForTimeout(1_000);   // both panes bound
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
  try {
    const gp = await ctx.newPage();
    const w = watch(gp);
    await gotoGuest(gp, link.replace("#", "?obmp-test#"));
    await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 30_000 });
    const guestText = () => gp.evaluate(() => (window as any).__obmpTest.text() as string);
    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    await gp.keyboard.type("G");
    const dlg = gp.getByRole("dialog", { name: "Your name" });
    await expect(dlg).toBeVisible();
    await dlg.getByRole("textbox").fill("Split Guest");
    await dlg.getByRole("button", { name: "Join" }).click();
    await expect(dlg).toBeHidden();
    const panesText = () => op.evaluate(() => (window as any).app.workspace.getLeavesOfType("markdown").map((l: any) => l.view.editor.getValue() as string));
    const setMode = (i: number, mode: string) => op.evaluate(async ([i, mode]) => {
      const l = (window as any).app.workspace.getLeavesOfType("markdown")[i as number]; const vs = l.getViewState();
      await l.setViewState({ ...vs, state: { ...vs.state, mode } });
    }, [i, mode] as const);
    const hostType = async (i: number, tok: string) => {
      await op.locator(".workspace-leaf .cm-content:visible").nth(i).click();
      await op.keyboard.press("ControlOrMeta+End");
      await op.keyboard.type(tok, { delay: 30 });
    };
    const guestType = async (tok: string) => {
      await gp.locator(".cm-content").click();
      await gp.keyboard.press("ControlOrMeta+End");
      await gp.keyboard.type(tok, { delay: 30 });
    };
    const phases: Array<Record<string, unknown>> = [];
    const check = async (phase: string, tok: string) => {
      const n = (t: string) => t.split(tok).length - 1;
      await expect.poll(async () => n(await guestText()) > 0 && n(readFileSync(join(ob.vault, PATH), "utf8")) > 0, { timeout: 8_000 }).toBe(true).catch(() => undefined);
      await op.waitForTimeout(2_500);   // let any echo or mirror land
      const panes = await panesText(), g = await guestText(), disk = readFileSync(join(ob.vault, PATH), "utf8");
      const ref: string = panes[panes.length - 1];   // pane B: in source mode in every phase checked here
      const at = [...g].findIndex((c, i) => c !== ref[i]);
      const r = { phase, panes: panes.map(n), guest: n(g), disk: n(disk), guestEqualsPane: g === ref, diskEqualsPane: disk === ref,
        ...(g === ref ? {} : { mismatch: { at, guestLen: g.length, paneLen: ref.length, guest: JSON.stringify(g.slice(Math.max(0, at - 24), at + 24)), pane: JSON.stringify(ref.slice(Math.max(0, at - 24), at + 24)) } }) };
      phases.push(r);
      return r;
    };
    const tag = Date.now().toString(36);
    await hostType(0, ` A${tag}a`); await check("type in pane A", ` A${tag}a`);
    await hostType(1, ` B${tag}b`); await check("type in pane B", ` B${tag}b`);
    await guestType(` G${tag}g`); await check("guest types, both panes source", ` G${tag}g`);
    await op.screenshot({ path: join(OUT, "split-view.png") });

    // 2: pane B to Reading view; the guest types; the preview follows
    await setMode(1, "preview");
    await expect(op.locator(".markdown-reading-view:visible")).toHaveCount(1, { timeout: 10_000 });
    const rtok = `Reading view live ${tag}`;
    const t0 = Date.now();
    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    await gp.keyboard.insertText(`\n\n${rtok}`);
    const shown = await expect(op.locator(".markdown-reading-view:visible")).toContainText(rtok, { timeout: 8_000 }).then(() => true, () => false);
    const readingMs = shown ? Date.now() - t0 : null;
    await op.screenshot({ path: join(OUT, "reading-view.png") });

    // pane A (the first pane) to Reading view, type in pane B
    await setMode(1, "source"); await setMode(0, "preview");
    await expect(op.locator(".workspace-leaf .cm-content:visible")).toHaveCount(1, { timeout: 10_000 });
    await hostType(0, ` C${tag}c`); await check("pane A reading, type in pane B", ` C${tag}c`);
    receipt({ flow: "split-and-reading", manifest, room: room.slice(0, 8), phases, readingViewUpdated: shown, readingMs, errors: w.errors });
    for (const r of phases) expect(r, String(r.phase)).toMatchObject({ guest: 1, disk: 1, guestEqualsPane: true, diskEqualsPane: true });
    for (const r of phases.slice(0, 3)) expect(r.panes, String(r.phase)).toEqual([1, 1]);   // the last phase's pane A is in Reading view: Obsidian does not mirror into it
    expect(shown).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await ctx.close();
  }
});

// 3: Safari back/forward cache. The guest navigates away, then Back: Live again within 3 s with current text and one
// open socket. A View-only link and an Editor link (single-use: a reload instead of a bfcache restore would spend it).
for (const role of [1, 3] as const) {
  test(`@guest @webkit live prod: Back and Forward to a ${role === 1 ? "View-only" : "Editor"} link reconnect within 3 s`, async ({ browser, browserName }) => {
    const { h, share, ed } = await host("Host");
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    try {
      const gp = await ctx.newPage();
      const w = watch(gp);
      const open = () => w.sockets.length - w.closed;
      await gp.addInitScript(() => { addEventListener("pageshow", (e) => { (window as any).__shows = [...((window as any).__shows ?? []), (e as PageTransitionEvent).persisted]; }); });
      await gotoGuest(gp, await share.makeLink(role));
      await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 30_000 });
      const rounds: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 2; i++) {
        await gp.goto(`${SHARE}/`);
        const tok = `Away edit ${i} ${Date.now().toString(36)}`;
        ed.edit(ed.text().length, ed.text().length, `\n${tok}\n`);
        const t0 = Date.now();
        await gp.goBack();
        const live = await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 3_000 }).then(() => true, () => false);
        const liveMs = live ? Date.now() - t0 : null;
        const current = live && await expect(gp.locator(".cm-content")).toContainText(tok, { timeout: 3_000 }).then(() => true, () => false);
        const body = (await gp.locator("body").innerText()).slice(0, 80).replace(/\s+/g, " ");
        const restored = await gp.evaluate(() => ((window as any).__shows ?? []).at(-1) ?? null);
        rounds.push({ round: i, live, liveMs, current, openSockets: open(), bfcacheRestore: restored, body: live ? undefined : body });
        if (i === 0) { await gp.goForward(); await gp.waitForTimeout(500); await gp.goBack(); await gp.waitForTimeout(500); await gp.goForward(); }
      }
      await gp.screenshot({ path: join(OUT, `bfcache-${role === 1 ? "view" : "editor"}-${browserName}.png`) });
      receipt({ flow: "bfcache", browserName, role, room: share.roomIdB64u.slice(0, 8), rounds, sockets: w.sockets.length, closed: w.closed, errors: w.errors });
      // A fresh load (no bfcache restore, Chromium here) unloads the old document and its socket; Playwright reports no
      // close for it, so the one-socket bound applies to restored pages only.
      for (const r of rounds) { expect(r.live).toBe(true); expect(r.current).toBe(true); if (r.bfcacheRestore) expect(r.openSockets).toBeLessThanOrEqual(1); }
    } finally {
      await ctx.close();
      await h.close();
    }
  });
}

// 4: phone viewport (iPhone 13 descriptor in WebKit), a long note, typing on the last line: the caret stays inside the
// visual viewport. Simulated: viewport size, DPR, touch, mobile UA, and an on-screen keyboard as a viewport that shrinks
// to 420 px tall while focused (layout resize). Not simulated: iOS's keyboard overlay (layout viewport unchanged,
// visual viewport shrinks and scrolls), which only a real device or the iOS Simulator shows.
test("@webkit live prod: phone viewport, typing on the last line keeps the caret in view", async ({ browser, browserName }) => {
  test.skip(browserName !== "webkit", "WebKit only");
  const { h, share, ed } = await host("Host");
  ed.edit(ed.text().length, ed.text().length, Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long synthetic note.`).join("\n") + "\n");
  const { defaultBrowserType: _d, ...phone } = devices["iPhone 13"];
  const ctx = await browser.newContext({ ...phone });
  try {
    const gp = await ctx.newPage();
    const w = watch(gp);
    await gotoGuest(gp, await share.makeLink(3));
    await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 30_000 });
    await expect(gp.locator(".cm-content")).toContainText("Line 60 of a long synthetic note.");
    await gp.locator(".cm-content").tap();
    await gp.keyboard.press("ControlOrMeta+End");
    await gp.keyboard.type("G");
    const dlg = gp.getByRole("dialog", { name: "Your name" });
    await expect(dlg).toBeVisible();
    await dlg.getByRole("textbox").fill("Phone Guest");
    await dlg.getByRole("button", { name: "Join" }).click();
    await expect(dlg).toBeHidden();
    await gp.locator(".cm-content").tap();
    await gp.keyboard.press("ControlOrMeta+End");
    const vp = gp.viewportSize()!;
    await gp.setViewportSize({ width: vp.width, height: 420 });   // keyboard up
    const results: Array<Record<string, unknown>> = [];
    for (const step of ["after-focus", "after-typing"]) {
      if (step === "after-typing") await gp.keyboard.type(" typed on a phone", { delay: 20 });
      await gp.waitForTimeout(300);
      results.push({ step, ...(await gp.evaluate(() => {
        const sel = getSelection(); const r = sel && sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
        const caret = document.querySelector(".cm-cursor-primary, .cm-cursor")?.getBoundingClientRect() ?? r;
        const vv = window.visualViewport!;
        return { caretTop: caret ? Math.round(caret.top) : null, caretBottom: caret ? Math.round(caret.bottom) : null, vvTop: Math.round(vv.offsetTop), vvHeight: Math.round(vv.height),
          inView: !!caret && caret.top >= vv.offsetTop - 1 && caret.bottom <= vv.offsetTop + vv.height + 1 };
      })) });
    }
    await gp.screenshot({ path: join(OUT, `phone-last-line-${browserName}.png`) });
    await until(() => ed.text().includes("typed on a phone"), 3_000, "phone edit at host");
    receipt({ flow: "phone-last-line", browserName, device: "iPhone 13", keyboard: "viewport 420 px tall", results, errors: w.errors });
    for (const r of results) expect(r.inView).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await ctx.close();
    await h.close();
  }
});
