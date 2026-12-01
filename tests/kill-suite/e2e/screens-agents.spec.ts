// P3 proof stills, light and dark at 2x: Add agent form, status-bar pill with its popover rows, a proposal's gutter
// mark with the inline review beside an agent's dashed caret, the External media chip with a bidi pill, and the Web
// Guest's read-only People and Agents popover at desktop and 390 px. Writes PNGs to OBMP_STILLS (default
// artifacts/stills). Asserts only that each surface rendered; the critique is done on the PNGs.
import { test, expect } from "./fixtures/test";
import { test as ptest } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS, type ObsidianHandle, openFile } from "./fixtures/obsidian";
import { NOTE } from "./fixtures/peers";
import { startRelay, freePort } from "./fixtures/relay";
import { startGuestServer } from "./fixtures/guest-server";
import { NodePeer } from "./fixtures/peer";

const MARK = '.obmp-proposal-mark:not([data-pid=""])';
const OUT = process.env.OBMP_STILLS ?? join(ARTIFACTS, "stills");
mkdirSync(OUT, { recursive: true });
const MEDIA = [
  "# Field notes",
  "",
  "Sources the agent pulled in overnight.",
  "",
  "![chart](https://example.com/q3-chart.png)",
  "",
  "Invoice file: report\u202Efdp.exe",
  "",
  "Next: check the numbers with Ben.",
  "",
].join("\n");

async function shot(ob: ObsidianHandle, name: string, box?: { x: number; y: number; width: number; height: number } | null, pad = 16) {
  await ob.page.waitForTimeout(300);
  const clip = box ? { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.width + 2 * pad, height: box.height + 2 * pad } : undefined;
  await ob.capture(join(OUT, `${name}.png`), clip);
}

test("@obsidian stills: Add agent, pill and popover, proposal review with dashed caret, shield chip and bidi pill", async ({ obsidian }) => {
  const relay = await startRelay("http://127.0.0.1:1");
  const ob = await obsidian({ name: "stills", files: { "Team/Plan.md": NOTE, "Team/Field notes.md": MEDIA }, pluginData: { relayUrl: relay.httpUrl, displayName: "Abhay", initials: "AM", shares: [] } });
  const peers: NodePeer[] = [];
  try {
    const { page } = ob;
    await ob.setViewport(1180, 760, 2);
    await openFile(page, "Team/Plan.md");
    const room: string = await page.evaluate(async () => {
      const app = (window as any).app;
      const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath("Team"));
      return handle.roomIdB64u as string;
    });
    await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
    const mint = (name: string, mode: string, client: string) =>
      page.evaluate(
        async ({ r, n, m, c }) => (await (window as any).app.plugins.plugins["multiplayer"].ctrl.addAgent(r, { name: n, mode: m, expiry: "24h", runsOn: "Elsewhere", client: c })).key.key as string,
        { r: room, n: name, m: mode, c: client },
      );
    const agents: Array<{ peer: NodePeer; h: any }> = [];
    for (const [name, mode, client] of [["Claude", "editor", "Claude Code"], ["Codex", "propose", "Codex"], ["Scout", "read", "Folder"]] as const) {
      const key = await mint(name, mode, client);
      const peer = new NodePeer({ name, relay: relay.wsUrl, agent: name });
      peers.push(peer);
      const h = await peer.engine.mountShare(key, "");
      await peer.waitFor(() => h.state === "live" && h.files().includes("Plan.md"), 30_000, `${name} live`);
      agents.push({ peer, h });
    }
    const [claude, codex] = agents;
    let parkClaude = async (): Promise<void> => undefined;
    // Claude writes and parks its caret mid-note; Codex suggests a line
    {
      const v = await claude!.h.read("Plan.md");
      const at = v.text.indexOf("\n", v.text.length >> 1) + 1;
      await claude!.h.agentEdit("Plan.md", v.version, { newText: v.text.slice(0, at) + "Owner for the relay smoke test: Ben.\n" + v.text.slice(at) }, "direct");
      await page.waitForTimeout(800);
      const v2 = await claude!.h.read("Plan.md");
      const end = v2.text.indexOf("Ben.") + 4;
      await claude!.h.presence("Plan.md", { anchor: end - 13, head: end });
      parkClaude = async () => claude!.h.presence("Plan.md", { anchor: end - 13, head: end });
    }
    {
      const v = await codex!.h.read("Plan.md");
      await codex!.h.agentEdit("Plan.md", v.version, { newText: v.text.replace(/\n*$/, "\n\nRisk: the beta date slips if the relay smoke test fails.\n") }, "propose");
    }
    await page.waitForSelector(MARK, { timeout: 20_000 });
    await page.waitForSelector(".obmp-agent-pill:visible", { timeout: 10_000 });

    for (const theme of ["light", "dark"] as const) {
      await ob.setTheme(theme);
      await openFile(page, "Team/Plan.md");
      // 1. Add agent form
      await page.evaluate(() => (window as any).app.commands.executeCommandById("multiplayer:share-live"));
      await page.waitForSelector(".obmp-share-modal .obmp-add-agent");
      await page.click(".obmp-share-modal .obmp-add-agent");
      await page.waitForSelector(".obmp-share-modal .obmp-agent-form .obmp-copy-key");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await shot(ob, `p3-add-agent-${theme}`, await page.locator(".obmp-share-modal").boundingBox(), 24);
      // people tab with agent rows under people
      await page.click(".obmp-share-modal .obmp-tabs [data-tab=people]");
      await page.waitForTimeout(200);
      await shot(ob, `p3-share-people-agents-${theme}`, await page.locator(".obmp-share-modal").boundingBox(), 24);
      await page.keyboard.press("Escape");
      // 2. pill and popover
      await page.click(".obmp-agent-pill");
      await page.waitForSelector(".obmp-agent-popover .obmp-agent-row");
      const pop = (await page.locator(".obmp-agent-popover").boundingBox())!;
      const sb = (await page.locator(".status-bar").boundingBox())!;
      const x = Math.min(pop.x, sb.x + sb.width - 560);
      await shot(ob, `p3-pill-popover-${theme}`, { x, y: pop.y, width: sb.x + sb.width - x, height: sb.y + sb.height - pop.y }, 12);
      await page.keyboard.press("Escape");
      await expect(page.locator(".obmp-agent-popover")).toHaveCount(0);
      // 3. proposal review beside the dashed agent caret (presence re-sent: agent carets fade when idle)
      await parkClaude();
      // red before the folder-share presence path fix: agent (and people) carets never drew in a shared folder
      await page.waitForSelector(".workspace-leaf.mod-active .obmp-caret.obmp-agent", { state: "attached", timeout: 10_000 });
      await page.click(MARK);
      await page.waitForSelector(".obmp-review");
      await shot(ob, `p3-proposal-caret-${theme}`, await page.locator(".workspace-leaf.mod-active").boundingBox(), 0);
      await page.keyboard.press("Escape");
      // 4. shield chip and bidi pill
      await openFile(page, "Team/Field notes.md");
      await page.waitForSelector(".workspace-leaf.mod-active .obmp-shield-chip", { timeout: 10_000 });
      await expect(page.locator(".workspace-leaf.mod-active .obmp-bidi").first()).toBeVisible();
      await shot(ob, `p3-shield-bidi-${theme}`, await page.locator(".workspace-leaf.mod-active .cm-sizer").boundingBox(), 16);
    }
  } finally {
    for (const p of peers) await p.close().catch(() => undefined);
    await relay.close();
  }
});

ptest("@guest stills: Web Guest People and Agents popover, light and dark, desktop and 390 px", async ({ browser }) => {
  const gport = await freePort();
  const relay = await startRelay(`http://127.0.0.1:${gport}`);
  const guest = await startGuestServer(relay.httpUrl, gport);
  const host = new NodePeer({ name: "Abhay", relay: relay.wsUrl, initials: "AM" });
  const peers: NodePeer[] = [host];
  try {
    const h = await host.engine.createShare("Plan.md", "note");
    const ed = await host.bindText(h, h.files()[0] ?? "Plan.md");
    ed.edit(0, 0, NOTE);
    await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
    const ahs: any[] = [];
    for (const [name, slug, mode] of [["Claude", "claude", "editor"], ["Codex", "codex", "propose"]] as const) {
      const key = await h.makeAgentKey({ name, slug, role: 3, expiresInS: 86400, mode });
      const ag = new NodePeer({ name, relay: relay.wsUrl, agent: name });
      peers.push(ag);
      const ah = await ag.engine.mountShare(key.key, "");
      await ag.waitFor(() => ag.lastStatus(ah.roomIdB64u)?.state === "live", 15_000, `${name} live`);
      ahs.push(ah);
    }
    const link = (await h.makeLink(1)).replace("https://mp-share.abhaymettu.com", guest.origin);
    for (const scheme of ["light", "dark"] as const) {
      for (const [tag, width, height] of [["desktop", 1180, 760], ["390", 390, 844]] as const) {
        const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width, height }, deviceScaleFactor: 2 });
        const page = await ctx.newPage();
        await page.goto(link);
        const name = page.locator("input").first();
        if (await name.isVisible({ timeout: 3_000 }).catch(() => false)) {
          await name.fill("Ben Ortiz");
          await page.keyboard.press("Enter");
        }
        await page.locator(".cm-content").filter({ hasText: "Launch plan" }).waitFor({ timeout: 20_000 });
        ed.presence(40);
        for (const [i, ah] of ahs.entries()) await ah.presence(ah.files()[0] ?? "Plan.md", i ? { anchor: 300, head: 300 } : { anchor: 96, head: 118 });
        await page.waitForTimeout(1_500);
        await page.screenshot({ path: join(OUT, `p3-guest-${tag}-${scheme}.png`), animations: "disabled" });
        await page.click(".g-peers");
        await page.locator(".g-pop .g-row").first().waitFor();
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(OUT, `p3-guest-popover-${tag}-${scheme}.png`), animations: "disabled" });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `${tag} ${scheme}: no horizontal page scroll`).toBeLessThanOrEqual(0);
        await ctx.close();
      }
    }
  } finally {
    for (const p of peers) await p.close().catch(() => undefined);
    await guest.close();
    await relay.close();
  }
});
