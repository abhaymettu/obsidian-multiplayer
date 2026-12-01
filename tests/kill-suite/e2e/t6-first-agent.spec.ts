// T6 (UNIFIED-SPEC 6.3 note, 4.5): share modal to first agent edit under 60 s, in a real Obsidian. Calm check
// first: a share with no agent renders 0 agent UI nodes outside the `Add agent` button (workspace, status bar and
// share modal). Then Add agent -> Copy key (clipboard, `Key copied. Clears in 60 s.`) -> an agent replica mounts the
// key and its edit shows in Alice's editor; the status-bar pill and its popover row (`AI <name> · via <sponsor>`)
// appear; a Propose agent's suggestion shows as a gutter mark in the agent's shape, the inline review accepts one
// (lands, re-authored by Alice) and rejects another (never lands); Pause from the popover row holds the agent's
// edits, Resume lets them through, Revoke cuts them.
import { test, expect } from "./fixtures/test";
import type { Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openFile } from "./fixtures/obsidian";
import { startRelay, type RelayHandle } from "./fixtures/relay";
import { NodePeer } from "./fixtures/peer";

const MARK = '.obmp-proposal-mark:not([data-pid=""])';
const step = (s: string) => console.log(`[t6 ${new Date().toISOString().slice(11, 19)}] ${s}`);
const PLAN = "# Plan\n\nShip the beta.\n";

/** visible agent UI nodes anywhere in Obsidian's window, except the Add agent button */
async function agentNodes(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const sel = '[class*="obmp-agent"], [class*="obmp-ai-"], [class*="obmp-proposal"], [class*="obmp-review"], .obmp-pause-all, .obmp-tabs';
    return [...document.querySelectorAll<HTMLElement>(sel)]
      .filter((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden")
      .map((e) => `${e.tagName.toLowerCase()}.${[...e.classList].join(".")}`);
  });
}

async function waitUntil(pred: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

type H = { read(p: string): Promise<{ text: string; version: unknown }>; agentEdit(p: string, b: unknown, e: { newText: string }, m: "direct" | "propose"): Promise<unknown>; policy(): any; state: string; files(): string[] };
async function edit(h: H, f: (t: string) => string, mode: "direct" | "propose" = "direct", base?: unknown): Promise<string | null> {
  try {
    const v = await h.read("Plan.md");
    await h.agentEdit("Plan.md", base ?? v.version, { newText: f(v.text) }, mode);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

let relay: RelayHandle;
test.beforeAll(async () => {
  relay = await startRelay("http://127.0.0.1:1");
});
test.afterAll(async () => relay?.close());

test("@obsidian T6: calm share, then share modal to first agent edit under 60 s; pill, popover row, proposals review, pause, resume, revoke", async ({ obsidian }) => {
  const ob = await obsidian({ name: "t6", files: { "Team/Plan.md": PLAN, "Team/Other.md": "other\n" }, pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] } });
  const { page, vault } = ob;
  await ob.setViewport(1280, 820, 1);
  await openFile(page, "Team/Plan.md");
  const room: string = await page.evaluate(async () => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath("Team"));
    return handle.roomIdB64u as string;
  });
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  const disk = () => (existsSync(join(vault, "Team/Plan.md")) ? readFileSync(join(vault, "Team/Plan.md"), "utf8") : "");
  const editorText = () => page.evaluate(() => (window as any).app.workspace.activeEditor.editor.getValue() as string);

  // calm check: live human-only share, nothing agent-shaped anywhere
  await page.waitForTimeout(1_200);
  const calmWorkspace = await agentNodes(page);
  await page.evaluate(() => (window as any).app.commands.executeCommandById("multiplayer:share-live"));
  const t0 = Date.now();
  await page.waitForSelector(".obmp-share-modal .obmp-add-agent");
  const calmModal = await agentNodes(page);
  step(`calm: workspace ${JSON.stringify(calmWorkspace)} modal ${JSON.stringify(calmModal)}`);
  expect(calmWorkspace, "0 agent UI nodes before the first agent").toEqual([]);
  expect(calmModal, "0 agent UI nodes in the share modal outside Add agent").toEqual([]);

  // Add agent -> Copy key
  await page.click(".obmp-share-modal .obmp-add-agent");
  await page.waitForSelector(".obmp-share-modal .obmp-agent-form .obmp-copy-key");
  expect(await page.textContent(".obmp-share-modal .obmp-agent-status"), "the form opens on Propose").toBe("Suggests edits. You accept them.");
  await page.click(".obmp-share-modal .obmp-agent-form .obmp-seg-opt[data-v='editor']");
  const status = await page.textContent(".obmp-share-modal .obmp-agent-status");
  expect(status).toBe("Edits land live. Revoke any time.");
  await page.fill("#obmp-agent-name", "Claude");
  await page.click(".obmp-share-modal .obmp-copy-key");
  await page.waitForSelector(".notice:has-text('Key copied. Clears in 60 s.')", { timeout: 15_000 });
  const key: string = await page.evaluate(() => (window as any).require("electron").clipboard.readText());
  expect(key.length).toBeGreaterThan(40);
  await page.keyboard.press("Escape");

  const peers: NodePeer[] = [];
  try {
    const agent = new NodePeer({ name: "claude", relay: relay.wsUrl, agent: "Claude" });
    peers.push(agent);
    const h = (await agent.engine.mountShare(key, "")) as unknown as H;
    await agent.waitFor(() => h.state === "live" && h.files().includes("Plan.md"), 30_000, "agent live").catch((e) => { throw new Error(`${e.message} files=${JSON.stringify(h.files())} state=${h.state} key=${key.slice(0, 40)}`); });
    expect(await edit(h, (t) => t + "\nAgent was here.\n")).toBeNull();
    await waitUntil(async () => (await editorText()).includes("Agent was here."), 60_000 - (Date.now() - t0), "first agent edit in Alice's editor");
    const firstEditMs = Date.now() - t0;
    step(`share modal to first agent edit: ${firstEditMs} ms`);
    expect(firstEditMs).toBeLessThan(60_000);

    // pill and popover row
    await page.waitForSelector(".obmp-agent-pill:visible", { timeout: 10_000 });
    const pill = await page.getAttribute(".obmp-agent-pill", "aria-label");
    expect(pill).toMatch(/^1 agent · (writing|idle)$/);
    expect(await page.locator(".obmp-agent-pill .obmp-pill-glyphs svg").count()).toBe(1);
    await page.click(".obmp-agent-pill");
    const row = page.locator(".obmp-agent-popover .obmp-agent-row").first();
    await row.waitFor();
    const rowText = (await row.locator(".obmp-person-name").textContent()) ?? "";
    step(`pill ${pill}; row ${rowText}`);
    expect(rowText).toMatch(/AI\s*Claude\s*· via Alice/);
    const cap: string = await page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.policy(r).agents[0].capIdB64u, room);

    // Propose: owner caps the agent at Propose, the agent suggests twice; accept the first, reject the second
    await page.evaluate(({ r, c }) => (window as any).app.plugins.plugins["multiplayer"].ctrl.setAgentMode(r, c, "propose", true), { r: room, c: cap });
    await agent.waitFor(() => h.policy().agents.some((a: any) => a.capIdB64u === cap && a.effective.mode === "propose"), 10_000, "agent sees propose");
    await page.keyboard.press("Escape");
    expect(await edit(h, (t) => t + "Proposal A.\n", "propose")).toBeNull();
    await page.waitForSelector(MARK, { timeout: 15_000 }).catch(async (e) => {
      const d = await page.evaluate((r) => {
        const ctrl = (window as any).app.plugins.plugins["multiplayer"].ctrl;
        return JSON.stringify({ props: ctrl.proposalsFor(r, "Plan.md").length, marks: document.querySelectorAll(".obmp-proposal-mark").length, gutter: document.querySelectorAll(".obmp-proposal-gutter").length, has: document.querySelectorAll(".obmp-has-proposals").length, pol: ctrl.policy(r).agents.map((a: any) => a.effective) });
      }, room);
      throw new Error(`${(e as Error).message.split("\n")[0]} diag ${d} agentOwn ${JSON.stringify(h.policy().agents.map((a: any) => a.effective))}`);
    });
    const mark = await page.getAttribute(MARK, "aria-label");
    expect(mark).toBe("Suggestion from Claude");
    expect(await page.locator(`${MARK} svg`).count()).toBe(1);
    await page.click(MARK);
    await page.waitForSelector(".obmp-review button.mod-cta");
    await page.click(".obmp-review button.mod-cta");
    await waitUntil(() => disk().includes("Proposal A."), 15_000, "accepted proposal lands on disk");
    await waitUntil(async () => (await page.locator(MARK).count()) === 0, 10_000, "mark clears after accept");
    const aliceV = await page.evaluate(async (r) => (await (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).read("Plan.md")).version, room);
    expect(await edit(h, (t) => t + "Proposal B.\n", "propose", aliceV)).toBeNull();
    await page.waitForSelector(MARK, { timeout: 15_000 });
    await page.click(MARK);
    await page.click(".obmp-review button:not(.mod-cta)");
    await waitUntil(async () => (await page.locator(MARK).count()) === 0, 10_000, "mark clears after reject");
    await page.waitForTimeout(1_500);
    expect(disk(), "rejected proposal never lands").not.toContain("Proposal B.");
    step("proposal A accepted, B rejected");

    // Pause / Resume / Revoke from the popover row (owner layer), back at Editor first
    await page.evaluate(({ r, c }) => (window as any).app.plugins.plugins["multiplayer"].ctrl.setAgentMode(r, c, "editor", true), { r: room, c: cap });
    await agent.waitFor(() => h.policy().agents.some((a: any) => a.capIdB64u === cap && a.effective.mode === "editor"), 10_000, "agent sees editor");
    const rowBtn = async (cls: string) => {
      if ((await page.locator(".obmp-agent-popover").count()) === 0) await page.click(".obmp-agent-pill");
      await page.click(`.obmp-agent-popover .obmp-agent-row .${cls}`);
    };
    await rowBtn("obmp-pause");
    await agent.waitFor(() => h.policy().agents.some((a: any) => a.capIdB64u === cap && a.effective.state === "paused"), 10_000, "agent sees pause");
    await waitUntil(async () => ((await page.getAttribute(".obmp-agent-pill", "aria-label")) ?? "").endsWith("· paused"), 5_000, "pill says paused");
    // the write while paused comes from a second replica of the same key (a refused op poisons its sender's replica)
    const twin = new NodePeer({ name: "claude-twin", relay: relay.wsUrl, agent: "Claude" });
    peers.push(twin);
    const th = (await twin.engine.mountShare(key, "")) as unknown as H;
    await twin.waitFor(() => th.state === "live" && th.files().includes("Plan.md"), 30_000, "twin live");
    await edit(th, (t) => t + "While paused.\n");
    await page.waitForTimeout(3_000);
    expect(disk(), "edit while paused never lands").not.toContain("While paused.");
    await page.waitForSelector(".obmp-agent-popover .obmp-agent-row .obmp-pause:has-text('Resume')", { timeout: 5_000 }).catch(async () => {
      await page.keyboard.press("Escape");
      await page.click(".obmp-agent-pill");
      await page.waitForSelector(".obmp-agent-popover .obmp-agent-row .obmp-pause:has-text('Resume')", { timeout: 5_000 });
    });
    await rowBtn("obmp-pause"); // now Resume
    await agent.waitFor(() => h.policy().agents.some((a: any) => a.capIdB64u === cap && a.effective.state === "live"), 10_000, "agent sees resume");
    await edit(h, (t) => t + "Resumed.\n");
    await waitUntil(() => disk().includes("Resumed."), 15_000, "resumed edit lands");
    await rowBtn("obmp-revoke");
    await page.waitForTimeout(800);
    await edit(h, (t) => t + "After revoke.\n");
    await page.waitForTimeout(3_000);
    expect(disk(), "edit after revoke never lands").not.toContain("After revoke.");
    step(`final ${JSON.stringify(disk())}`);
  } finally {
    for (const p of peers) await p.close().catch(() => undefined);
  }
});
