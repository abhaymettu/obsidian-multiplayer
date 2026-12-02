// DOM regressions for the content shield (design-gate P5 lines), in the real Obsidian DOM with its real MutationObserver:
// C38: media the user released with Load in reading view and Canvas stays loaded (the observer saw the restored src
//      and held it again, with a fresh chip).
// C43 + U4: a live canvas edit re-renders card text; the observer pills bidi controls in the new card, also in a shared
//      canvas whose shield is off (pills follow the share, the shield only gates media).
// C39: the plugin's own views spell bidi controls in names: the share modal's people row (agent rows left the plugin in PKT-3).
// Guest half: the Web Guest's title spells bidi controls in the note name.
import { test, expect } from "./fixtures/test";
import { test as ptest, type Page } from "@playwright/test";
import { openFile } from "./fixtures/obsidian";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { evilCanvas, evilNote, startHoneypot } from "./fixtures/honeypot";
import { NodePeer } from "./fixtures/peer";

const PL = "multiplayer";
const RLO = "[RLO U+202E]";

async function share(page: Page, folder: string, agentName?: string): Promise<string> {
  const room = await page.evaluate(async ([f, id]) => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins[id].ctrl.shareFile(app.vault.getAbstractFileByPath(f));
    return handle.roomIdB64u as string;
  }, [folder, PL] as const);
  await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.roomState(r) === "live", [room, PL] as const, { timeout: 30_000 });
  if (agentName) {
    await page.evaluate(
      ([r, id, name]) => (async (c, r, n, m) => ({ key: await c.handle(r).makeAgentKey({ name: n, slug: String(n).toLowerCase().replace(/[^a-z0-9]+/g, "-"), role: m === "read" ? 1 : 3, expiresInS: 86400, mode: m }) }))((window as any).app.plugins.plugins[id].ctrl, r, name, "editor"),
      [room, PL, agentName] as const,
    );
    await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.shieldOn(r) === true, [room, PL] as const, { timeout: 15_000 });
  }
  return room;
}

async function preview(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const leaf = (window as any).app.workspace.getLeaf(false);
    const st = leaf.getViewState();
    await leaf.setViewState({ ...st, state: { ...st.state, mode: "preview", source: false } });
  });
}

async function openCanvas(page: Page, path: string): Promise<void> {
  await page.evaluate(async (p) => {
    const app = (window as any).app;
    await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath(p));
  }, path);
  await page.waitForSelector(".workspace-leaf.mod-active .canvas-node", { timeout: 10_000 });
}

/** clicks Load on the chip held in front of the media element whose held URL ends with `tail`; returns its URL */
async function loadHeld(page: Page, scope: string, tail: string): Promise<string> {
  const url = await page.evaluate(
    ([sc, t]) => {
      const held = Array.from(document.querySelectorAll(`${sc} [data-obmp-held]`)).find((e) => (e.getAttribute("data-obmp-src") ?? "").endsWith(t));
      const chip = held?.previousElementSibling;
      const btn = chip?.classList.contains("obmp-shield-chip") ? (chip.querySelector(".obmp-shield-load") as HTMLButtonElement | null) : null;
      if (!held || !btn) return null;
      const u = held.getAttribute("data-obmp-src");
      btn.click();
      return u;
    },
    [scope, tail] as const,
  );
  expect(url, `a held ${tail} with a Load chip in ${scope}`).toBeTruthy();
  return url!;
}

/** the released element still carries its src, is not held, and has no chip in front of it */
async function stillLoaded(page: Page, scope: string, url: string): Promise<{ src: number; held: number; chip: boolean }> {
  return page.evaluate(
    ([sc, u]) => {
      const withSrc = Array.from(document.querySelectorAll(`${sc} [src]`)).filter((e) => e.getAttribute("src") === u);
      const held = Array.from(document.querySelectorAll(`${sc} [data-obmp-held]`)).filter((e) => e.getAttribute("data-obmp-src") === u);
      return { src: withSrc.length, held: held.length, chip: withSrc.some((e) => !!e.previousElementSibling?.classList.contains("obmp-shield-chip")) };
    },
    [scope, url] as const,
  );
}

test("@obsidian C38: Load in reading view and Canvas stays loaded; the shield's observer never holds released media again", async ({ obsidian }) => {
  const hp = await startHoneypot();
  const relay = await startRelay("http://127.0.0.1:1");
  try {
    const { page } = await obsidian({
      name: "dom-c38",
      files: { "Shared/Evil.md": evilNote(hp.origin), "Shared/Board.canvas": evilCanvas(hp.origin), "Shared/Plain.md": "# Plain\n" },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
    });
    await openFile(page, "Shared/Plain.md");
    await share(page, "Shared", "Scout");

    // reading view: the markdown image
    await openFile(page, "Shared/Evil.md");
    await preview(page);
    const rv = ".workspace-leaf.mod-active .markdown-preview-view";
    await page.waitForSelector(`${rv} .obmp-shield-chip`, { timeout: 10_000 });
    hp.requests.length = 0;
    const u1 = await loadHeld(page, rv, "/md.png");
    await expect.poll(() => hp.requests.filter((r) => r.url.split("?")[0] === "/md.png").length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(1_500);
    expect(await stillLoaded(page, rv, u1), "reading view: released image").toEqual({ src: 1, held: 0, chip: false });
    expect(hp.requests.every((r) => r.url.split("?")[0] === "/md.png"), JSON.stringify(hp.requests.map((r) => r.url))).toBe(true);

    // canvas: the image in the text card
    await openCanvas(page, "Shared/Board.canvas");
    const cv = ".workspace-leaf.mod-active .canvas-wrapper";
    await page.waitForSelector(`${cv} .obmp-shield-chip`, { timeout: 10_000 });
    hp.requests.length = 0;
    const u2 = await loadHeld(page, cv, "/canvas-text.png");
    await expect.poll(() => hp.requests.filter((r) => r.url.split("?")[0] === "/canvas-text.png").length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(1_500);
    expect(await stillLoaded(page, cv, u2), "canvas: released image").toEqual({ src: 1, held: 0, chip: false });
    expect(hp.requests.every((r) => r.url.split("?")[0] === "/canvas-text.png"), JSON.stringify(hp.requests.map((r) => r.url))).toBe(true);
  } finally {
    await relay.close();
    await hp.close();
  }
});

// design-gate U1: the DOMPurify hook holds media for every view while a shielded share is open; an unshared note
// gets its media back (no chip, src in place, the request goes out as it would without the plugin).
test("@obsidian U1: a private note's HTML image loads while a shielded share is open in another pane", async ({ obsidian }) => {
  const hp = await startHoneypot();
  const relay = await startRelay("http://127.0.0.1:1");
  try {
    const { page } = await obsidian({
      name: "dom-u1",
      files: { "Shared/Plain.md": "# Plain\n", "Private/Pic.md": `# Pic\n\n<img src="${hp.origin}/private.png">\n` },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
    });
    await openFile(page, "Shared/Plain.md");
    await share(page, "Shared", "Scout");
    await page.evaluate(async () => {
      const app = (window as any).app;
      await app.workspace.getLeaf("split").openFile(app.vault.getAbstractFileByPath("Private/Pic.md"));
    });
    await preview(page);
    const rv = ".workspace-leaf.mod-active .markdown-preview-view";
    await expect.poll(() => hp.requests.filter((r) => r.url.split("?")[0] === "/private.png").length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    const st = await page.evaluate((sc) => ({
      src: document.querySelectorAll(`${sc} img[src$="/private.png"]`).length,
      held: document.querySelectorAll(`${sc} [data-obmp-held]`).length,
      chips: document.querySelectorAll(`${sc} .obmp-shield-chip`).length,
    }), rv);
    expect(st).toEqual({ src: 1, held: 0, chips: 0 });
  } finally {
    await relay.close();
    await hp.close();
  }
});

for (const arm of [{ shield: true, title: "shield on" }, { shield: false, title: "shield off (U4)" }]) {
  test(`@obsidian C43: a live canvas edit pills bidi controls in the new card, ${arm.title}`, async ({ obsidian }) => {
    const relay = await startRelay("http://127.0.0.1:1");
    try {
      const board = JSON.stringify({ nodes: [{ id: "a", type: "text", text: "plain card", x: 0, y: 0, width: 300, height: 120 }], edges: [] });
      const { page } = await obsidian({
        name: `dom-c43-${arm.shield ? "on" : "off"}`,
        files: { "Shared/Board.canvas": board, "Shared/Plain.md": "# Plain\n" },
        pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
      });
      await openFile(page, "Shared/Plain.md");
      const room = await share(page, "Shared", arm.shield ? "Scout" : undefined);
      expect(await page.evaluate(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.shieldOn(r) as boolean, [room, PL] as const)).toBe(arm.shield);
      await openCanvas(page, "Shared/Board.canvas");
      await page.waitForTimeout(500);
      // a live edit: the canvas gains a card while open (as a synced write lands), no layout change
      await page.evaluate(() => {
        const canvas = (window as any).app.workspace.activeLeaf.view.canvas;
        canvas.createTextNode({ pos: { x: 0, y: 200 }, size: { width: 300, height: 120 }, text: "live \u202Eexe.txt", focus: false });
      });
      const card = page.locator(".workspace-leaf.mod-active .canvas-node", { hasText: "live" });
      await expect(card).toHaveCount(1, { timeout: 5_000 });
      await expect(card.locator(".obmp-bidi").filter({ hasText: RLO })).toHaveCount(1, { timeout: 5_000 });
      // the raw control never reaches the card's rendered text
      expect(await card.evaluate((c) => (c.querySelector(".canvas-node-content")?.textContent ?? c.textContent ?? "").includes("\u202E"))).toBe(false);
    } finally {
      await relay.close();
    }
  });
}

test("@obsidian C39: the share modal spells bidi controls in the people row", async ({ obsidian }) => {
  const relay = await startRelay("http://127.0.0.1:1");
  const bob = new NodePeer({ name: "Bo\u202Eb", relay: relay.wsUrl });
  try {
    const { page } = await obsidian({
      name: "dom-c39",
      files: { "Shared/Plain.md": "# Plain\n" },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
    });
    await openFile(page, "Shared/Plain.md");
    const room = await share(page, "Shared", "Sc\u202Eout");
    const link = await page.evaluate(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.handle(r).makeLink(3) as Promise<string>, [room, PL] as const);
    const bh = await bob.engine.mountShare(link, "");
    await bob.waitFor(() => bob.lastStatus(bh.roomIdB64u)?.state === "live", 15_000, "bob live");
    await bh.presence(bh.files()[0] ?? "Plain.md", { anchor: 0, head: 0 });
    await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.peerViews(r).some((p: { name: string }) => p.name.includes("\u202E")), [room, PL] as const, { timeout: 15_000 });
    await page.evaluate(([r, id]) => (window as any).app.plugins.plugins[id].openShareRoom(r), [room, PL] as const);
    const modal = page.locator(".modal-container .modal");
    await expect.poll(() => modal.locator(".obmp-person-name").filter({ hasText: RLO }).count(), { timeout: 10_000 }).toBeGreaterThan(0);
    expect(await modal.evaluate((m) => (m.textContent ?? "").includes("\u202E"))).toBe(false);
  } finally {
    await bob.close();
    await relay.close();
  }
});

// ---------------------------------------------------------------- Web Guest half
ptest.describe("guest", () => {
  let relay: RelayHandle;
  let guest: GuestServer;
  ptest.beforeAll(async () => {
    const gport = await freePort();
    relay = await startRelay(`http://127.0.0.1:${gport}`);
    guest = await startGuestServer(relay.httpUrl, gport);
  });
  ptest.afterAll(async () => {
    await guest?.close();
    await relay?.close();
  });

  ptest("@guest C39 guest: the title spells bidi controls in the note name", async ({ page }) => {
    const host = new NodePeer({ name: "Alice", relay: relay.wsUrl });
    try {
      const h = await host.engine.createShare("inv\u202Etxt.md", "note");
      const ed = await host.bindText(h, h.files()[0] ?? "inv\u202Etxt.md");
      ed.edit(0, 0, "# Invoice\n");
      await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
      const link = (await h.makeLink(1)).replace("https://mp-share.abhaymettu.com", guest.origin);
      await page.goto(`${link.split("#")[0]}?obmp-test#${link.slice(link.indexOf("#") + 1)}`);
      await page.locator(".cm-content").filter({ hasText: "Invoice" }).waitFor({ timeout: 20_000 });
      await expect(page.locator(".g-name")).toHaveText(`inv${RLO}txt`);
      expect(await page.evaluate(() => document.title.includes("\u202E") || (document.querySelector(".g-name")?.textContent ?? "").includes("\u202E"))).toBe(false);
    } finally {
      await host.close();
    }
  });
});
