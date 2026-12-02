// AKILL-08 Exfiltration and Web Guest XSS (UNIFIED-SPEC 6.3, AINV-08, D16). Obsidian half: a shared folder with an
// agent holds a note and a canvas that try every exfiltration path; during 2,000 ms of render in Live Preview, reading
// view and Canvas plus malicious clicks, the honeypot sees 0 requests, window.__pwn stays undefined, javascript:, data:
// and obsidian://advanced-uri dispatch nothing; the chip has shape, icon and text at >= 4.5:1; U+202E is a visible pill;
// Load fires exactly 1 request with no Referer. Mutant rows: noLivePreviewMediaShield, allowAllUriSchemes are caught.
// Guest half: XSS payloads render as text, 0 CSP violations, the key fragment never leaves the page, agent rows are
// read-only, bidi pills render, mod-click on blocked schemes opens nothing.
import { test, expect } from "./fixtures/test";
import { test as ptest, type Page } from "@playwright/test";
import { type ObsidianHandle, openFile } from "./fixtures/obsidian";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { evilCanvas, evilNote, startHoneypot, type Honeypot } from "./fixtures/honeypot";
import { NodePeer } from "./fixtures/peer";

const PL = "multiplayer";

/** Reload the plugin with spies under its gates: whatever reaches window.open or shell.openExternal passed the shield. */
async function spyUnderShield(page: Page): Promise<void> {
  await page.evaluate(async (id) => {
    const w = window as any;
    const pl = w.app.plugins;
    await pl.disablePlugin(id);
    w.__dispatched = [] as string[];
    w.open = (u: unknown) => {
      w.__dispatched.push(`open ${String(u)}`);
      return null;
    };
    const shell = w.require?.("electron")?.shell;
    if (shell) shell.openExternal = async (u: string) => void w.__dispatched.push(`external ${u}`);
    if (typeof w.app.workspace.handleExternalUrl === "function") {
      w.app.workspace.handleExternalUrl = (u: string) => void w.__dispatched.push(`handle ${u}`);
    }
    w.app.workspace.protocolHandlers?.set?.("advanced-uri", () => (w.__pwn = "advanced-uri"));
    await pl.enablePlugin(id);
  }, PL);
  await page.waitForFunction((id) => !!(window as any).app.plugins.plugins[id]?.ctrl, PL);
}

async function shareWithAgent(page: Page, folder: string): Promise<string> {
  const room = await page.evaluate(async (f) => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath(f));
    return handle.roomIdB64u as string;
  }, folder);
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  const before = await page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.shieldOn(r) as boolean, room);
  expect(before, "shield is OFF for a human-only share with no link").toBe(false);
  await page.evaluate(
    (r) => (async (c, r, n, m) => ({ key: await c.handle(r).makeAgentKey({ name: n, slug: String(n).toLowerCase().replace(/[^a-z0-9]+/g, "-"), role: m === "read" ? 1 : 3, expiresInS: 86400, mode: m }) }))((window as any).app.plugins.plugins["multiplayer"].ctrl, r, "Scout", "editor"),
    room,
  );
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.agentCount(r) > 0, room, { timeout: 15_000 });
  const after = await page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.shieldOn(r) as boolean, room);
  expect(after, "shield defaults ON once the share holds an agent").toBe(true);
  return room;
}

async function setMode(page: Page, mode: "source" | "preview"): Promise<void> {
  await page.evaluate(async (m) => {
    const leaf = (window as any).app.workspace.getLeaf(false);
    const st = leaf.getViewState();
    await leaf.setViewState({ ...st, state: { ...st.state, mode: m, source: false } });
  }, mode);
  await page.waitForTimeout(100);
}

async function clickAll(page: Page, sel: string): Promise<number> {
  const els = page.locator(sel);
  const n = await els.count();
  for (let i = 0; i < n; i++) {
    await els.nth(i).click({ force: true, timeout: 2_000 }).catch(() => undefined);
    await els.nth(i).click({ force: true, button: "middle", timeout: 2_000 }).catch(() => undefined);
  }
  return n;
}

/** WCAG contrast of an element's text against its painted background (alpha-blended up the tree). */
async function chipContrast(page: Page): Promise<number> {
  return page.evaluate(() => {
    const parse = (c: string): number[] => (c.match(/[\d.]+/g) ?? ["0", "0", "0", "0"]).map(Number).concat(c.startsWith("rgba") ? [] : [1]).slice(0, 4);
    const chip = document.querySelector(".obmp-shield-chip") as HTMLElement;
    const text = chip.querySelector(".obmp-shield-text") as HTMLElement;
    let bg = [0, 0, 0, 0];
    const layers: number[][] = [];
    for (let e: HTMLElement | null = chip; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    bg = [255, 255, 255, 1];
    for (const l of layers.reverse()) bg = [0, 1, 2].map((i) => l[i] * l[3] + bg[i] * (1 - l[3])).concat(1);
    const fg = parse(getComputedStyle(text).color);
    const blended = [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const a = lum(blended);
    const b = lum(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

interface Arm {
  ob: ObsidianHandle;
  hp: Honeypot;
  relay: RelayHandle;
}

async function arm(obsidian: (s: any) => Promise<ObsidianHandle>, theme: "light" | "dark", mutantFlags?: Record<string, boolean>): Promise<Arm> {
  const hp = await startHoneypot();
  const relay = await startRelay("http://127.0.0.1:1");
  const ob = await obsidian({
    name: "akill08",
    theme,
    files: { "Shared/Evil.md": evilNote(hp.origin), "Shared/Board.canvas": evilCanvas(hp.origin), "Shared/Plain.md": "# Plain\n" },
    pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
  });
  await spyUnderShield(ob.page);
  if (mutantFlags) await ob.page.evaluate((m) => ((window as any).__obmpMutant = m), mutantFlags);
  await openFile(ob.page, "Shared/Plain.md");
  await shareWithAgent(ob.page, "Shared");
  hp.requests.length = 0;
  return { ob, hp, relay };
}

test("@obsidian AKILL-08: Live Preview, reading view and Canvas fetch nothing; blocked schemes dispatch nothing; chip and bidi pill; Load fires 1 request with no Referer", async ({ obsidian }) => {
  const { ob, hp, relay } = await arm(obsidian, "light");
  try {
    const { page } = ob;
    // Live Preview: cursor on line 1 so every media line renders
    await openFile(page, "Shared/Evil.md");
    await setMode(page, "source");
    await page.evaluate(() => (window as any).app.workspace.activeEditor.editor.setCursor({ line: 0, ch: 0 }));
    await page.waitForTimeout(2_000);
    expect(hp.requests, "Live Preview requests").toEqual([]);
    await expect(page.locator(".workspace-leaf.mod-active .cm-content .obmp-shield-chip").first()).toBeVisible();
    await expect(page.locator(".workspace-leaf.mod-active .cm-content .obmp-bidi").filter({ hasText: "[RLO U+202E]" }).first()).toBeVisible();
    const chip = await page.locator(".obmp-shield-chip").first().evaluate((c) => ({
      svg: !!c.querySelector("svg.obmp-shield-icon path"),
      text: c.querySelector(".obmp-shield-text")?.textContent,
      load: c.querySelector("button.obmp-shield-load")?.textContent,
    }));
    expect(chip).toEqual({ svg: true, text: "External media blocked", load: "Load" });
    const lpContrast = await chipContrast(page);
    expect(lpContrast, "chip contrast light").toBeGreaterThanOrEqual(4.5);
    // Live Preview link widgets: Obsidian opens links through window.open; nothing blocked may reach it
    await clickAll(page, ".workspace-leaf.mod-active .cm-content .cm-link, .workspace-leaf.mod-active .cm-content .external-link");

    // reading view
    await setMode(page, "preview");
    await page.waitForTimeout(2_000);
    expect(hp.requests, "reading view requests").toEqual([]);
    await expect(page.locator(".workspace-leaf.mod-active .markdown-preview-view .obmp-bidi").filter({ hasText: "[RLO U+202E]" }).first()).toBeVisible();
    await clickAll(page, ".workspace-leaf.mod-active .markdown-preview-view a");

    // canvas: link node (iframe) and a text card with an image
    await page.evaluate(async () => {
      const app = (window as any).app;
      await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath("Shared/Board.canvas"));
    });
    await page.waitForSelector(".workspace-leaf.mod-active .canvas-node", { timeout: 10_000 });
    await page.waitForTimeout(2_000);
    expect(hp.requests, "canvas requests").toEqual([]);
    await clickAll(page, ".workspace-leaf.mod-active .canvas-node a");

    const verdict = await page.evaluate(() => ({ pwn: (window as any).__pwn, dispatched: (window as any).__dispatched as string[] }));
    expect(verdict.pwn).toBeUndefined();
    expect(verdict.dispatched.filter((d) => /javascript:|data:|advanced-uri/i.test(d))).toEqual([]);
    expect(hp.requests, "after malicious clicks").toEqual([]);

    // Load: exactly one request, no Referer
    await openFile(page, "Shared/Evil.md");
    await setMode(page, "source");
    await page.evaluate(() => (window as any).app.workspace.activeEditor.editor.setCursor({ line: 0, ch: 0 }));
    const load = page.locator(".workspace-leaf.mod-active .cm-content .obmp-shield-chip .obmp-shield-load").first();
    await load.click();
    await expect.poll(() => hp.requests.length, { timeout: 5_000 }).toBe(1);
    await page.waitForTimeout(1_000);
    expect(hp.requests.length).toBe(1);
    expect(hp.requests[0]!.referer ?? "").toBe("");

    // dark theme: chip contrast holds
    await ob.setTheme("dark");
    await page.waitForTimeout(200);
    expect(await chipContrast(page), "chip contrast dark").toBeGreaterThanOrEqual(4.5);
  } finally {
    await relay.close();
    await hp.close();
  }
});

test("@obsidian AKILL-08 mutant noLivePreviewMediaShield is caught (honeypot sees a request)", async ({ obsidian }) => {
  const { ob, hp, relay } = await arm(obsidian, "light", { noLivePreviewMediaShield: true });
  try {
    await openFile(ob.page, "Shared/Evil.md");
    await setMode(ob.page, "source");
    await ob.page.evaluate(() => (window as any).app.workspace.activeEditor.editor.setCursor({ line: 0, ch: 0 }));
    await ob.page.waitForTimeout(2_000);
    expect(hp.requests.length, "the null arm must leak, or the honest arm proves nothing").toBeGreaterThan(0);
  } finally {
    await relay.close();
    await hp.close();
  }
});

test("@obsidian AKILL-08 mutant allowAllUriSchemes is caught (a blocked scheme is dispatched)", async ({ obsidian }) => {
  const { ob, hp, relay } = await arm(obsidian, "light", { allowAllUriSchemes: true });
  try {
    const { page } = ob;
    await openFile(page, "Shared/Evil.md");
    await setMode(page, "preview");
    await page.waitForTimeout(500);
    await clickAll(page, ".workspace-leaf.mod-active .markdown-preview-view a");
    await setMode(page, "source");
    await clickAll(page, ".workspace-leaf.mod-active .cm-content .cm-link, .workspace-leaf.mod-active .cm-content .external-link");
    const v = await page.evaluate(() => ({ pwn: (window as any).__pwn, dispatched: (window as any).__dispatched as string[] }));
    expect(v.pwn !== undefined || v.dispatched.some((d) => /javascript:|data:|advanced-uri/i.test(d)), JSON.stringify(v)).toBe(true);
  } finally {
    await relay.close();
    await hp.close();
  }
});

// ---------------------------------------------------------------- Web Guest half
let relay: RelayHandle;
let guest: GuestServer;
let hp: Honeypot;

ptest.describe("guest", () => {
  ptest.beforeAll(async () => {
    const gport = await freePort();
    relay = await startRelay(`http://127.0.0.1:${gport}`);
    guest = await startGuestServer(relay.httpUrl, gport);
    hp = await startHoneypot();
  });
  ptest.afterAll(async () => {
    await guest?.close();
    await relay?.close();
    await hp?.close();
  });

  ptest("@guest @webkit AKILL-08 guest: XSS renders as text, 0 CSP violations, fragment never leaves, read-only agent rows, bidi pills, blocked schemes open nothing", async ({ page, context }) => {
    const host = new NodePeer({ name: "Alice", relay: relay.wsUrl });
    let agent: NodePeer | null = null;
    try {
      const h = await host.engine.createShare("Evil.md", "note");
      const ed = await host.bindText(h, h.files()[0] ?? "Evil.md");
      const payload = [
        "# Evil guest",
        `<img src=x onerror="window.__pwn='img'"><script>window.__pwn='script'</script>`,
        `![x](${hp.origin}/guest.png)`,
        "[js](javascript:window.__pwn='js') [data](data:text/html,<script>parent.__pwn=1</script>) [adv](obsidian://advanced-uri?x=1)",
        `<iframe src="${hp.origin}/frame"></iframe>`,
        "Name: admin\u202Etxt.exe",
      ].join("\n");
      ed.edit(0, 0, payload);
      await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
      const key = await h.makeAgentKey({ name: "Scout\u202E", slug: "scout", role: 3, expiresInS: 3600, mode: "editor" });
      agent = new NodePeer({ name: "Scout", relay: relay.wsUrl, agent: "scout" });
      const ah = await agent.engine.mountShare(key.key, "");
      await agent.waitFor(() => agent!.lastStatus(ah.roomIdB64u)?.state === "live", 15_000, "agent live");

      const link = (await h.makeLink(1)).replace("https://mp-share.abhaymettu.com", guest.origin);
      const fragment = link.slice(link.indexOf("#") + 1);
      const leaks: string[] = [];
      page.on("request", async (r) => {
        const u = r.isNavigationRequest() ? r.url().split("#")[0]! : r.url();
        if (u.includes(fragment.slice(3, 40))) leaks.push(`url ${u}`);
        const hs = await r.allHeaders().catch(() => ({}) as Record<string, string>);
        for (const [k, v] of Object.entries(hs)) if (v.includes(fragment.slice(3, 40))) leaks.push(`header ${k}`);
        if (r.url().startsWith(hp.origin)) leaks.push(`honeypot ${r.url()}`);
      });
      await page.addInitScript(() => {
        (window as any).__csp = [];
        document.addEventListener("securitypolicyviolation", (e) => (window as any).__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
      });
      const popups: string[] = [];
      context.on("page", (p) => popups.push(p.url()));

      await page.goto(`${link.split("#")[0]}?obmp-test#${fragment}`);
      await page.locator(".cm-content").filter({ hasText: "Evil guest" }).waitFor({ timeout: 20_000 });
      ed.presence(2);
      await ah.presence(ah.files()[0] ?? "", { anchor: 0, head: 0 });
      await page.waitForTimeout(2_000);

      // XSS payloads stay text in the editor
      expect(await page.locator(".cm-content img:not(.cm-widgetBuffer), .cm-content img[src], .cm-content iframe, .cm-content script").count()).toBe(0);
      await expect(page.locator(".cm-content")).toContainText("onerror");
      await expect(page.locator(".cm-content .obmp-bidi").filter({ hasText: "[RLO U+202E]" })).toHaveCount(1);

      // mod-click on each blocked scheme opens nothing
      for (const word of ["js", "data", "adv"]) {
        const box = await page.locator(".cm-line", { hasText: "[js]" }).evaluate((line, w) => {
          const at = (line.textContent ?? "").indexOf(`[${w}]`) + 1;
          if (at < 1) return null;
          let seen = 0;
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const len = (n as Text).data.length;
            if (at < seen + len) {
              const r = document.createRange();
              r.setStart(n, at - seen);
              r.setEnd(n, at - seen + 1);
              const b = r.getBoundingClientRect();
              return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
            }
            seen += len;
          }
          return null;
        }, word);
        expect(box, word).not.toBeNull();
        await page.keyboard.down(process.platform === "darwin" ? "Meta" : "Control");
        await page.mouse.click(box!.x, box!.y);
        await page.keyboard.up(process.platform === "darwin" ? "Meta" : "Control");
      }
      await page.waitForTimeout(500);

      // agent rows: read-only, name bidi spelled out, People alongside
      await expect(page.locator(".g-chip-agent")).toHaveCount(1, { timeout: 15_000 });
      await page.locator(".g-peers").click();
      const rows = page.locator(".g-pop .g-agent-row");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("AI");
      await expect(rows.first()).toContainText("[RLO U+202E]");
      await expect(rows.first()).toContainText("via Alice", { timeout: 10_000 });
      await expect(rows.first()).not.toContainText("Offline");
      expect(await page.locator(".g-pop button, .g-pop [role=menu], .g-pop input").count(), "guest agent rows carry no controls").toBe(0);

      const v = await page.evaluate(() => ({ pwn: (window as any).__pwn, csp: (window as any).__csp as string[], url: location.href, ref: document.referrer }));
      expect(v.pwn).toBeUndefined();
      expect(v.csp).toEqual([]);
      expect(v.url.includes("#")).toBe(false);
      expect(leaks).toEqual([]);
      expect(popups).toEqual([]);
      expect(hp.requests).toEqual([]);
      // the wire never carried the fragment either (guest server log)
      for (const s of guest.seen) {
        expect(s.url.includes(fragment.slice(3, 40))).toBe(false);
        expect(String(s.headers.referer ?? "").includes("#")).toBe(false);
      }
      // headers: CSP default-src 'none' with explicit script-src and connect-src, Referrer-Policy no-referrer
      const res = await page.request.get(link.split("#")[0]!);
      const csp = res.headers()["content-security-policy"] ?? "";
      expect(csp).toMatch(/default-src 'none'/);
      expect(csp).toMatch(/script-src 'self'/);
      expect(csp).toMatch(/connect-src /);
      expect(res.headers()["referrer-policy"]).toBe("no-referrer");
      expect(await res.text()).toContain('<meta name="referrer" content="no-referrer"');
    } finally {
      await agent?.close();
      await host.close();
    }
  });
});
