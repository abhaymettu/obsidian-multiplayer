// Proposal gutter mark in Live Preview (film bug 1): on a note with properties, a callout and a table, a Propose
// agent's suggestion shows its gutter mark while the editor stays in Live Preview, wherever the first changed line
// sits (a property, a callout line, a table row, after the table). Live Preview draws those blocks as widgets that
// cover several lines; a mark anchored on a covered line must still show, on the widget's gutter row, and open
// its inline review where it can be seen.
import { test, expect } from "./fixtures/test";
import type { Page } from "@playwright/test";
import { openFile } from "./fixtures/obsidian";
import { startRelay } from "./fixtures/relay";
import { NodePeer } from "./fixtures/peer";

const PL = "multiplayer";
const NOTE = [
  "---",
  "status: draft",
  "owner: Alice",
  "---",
  "# Plan",
  "",
  "Ship the beta.",
  "",
  "> [!note] Launch",
  "> Relay smoke test first.",
  "> Then the guest page.",
  "",
  "| Step | Owner |",
  "| --- | --- |",
  "| Relay | Ben |",
  "| Guest | Cy |",
  "",
].join("\n");

/** visible proposal marks (not the width spacer) in the active editor, plus the mode the editor is in */
async function marks(page: Page): Promise<{ lp: boolean; visible: number; all: number }> {
  return page.evaluate(() => {
    const view = document.querySelector(".workspace-leaf.mod-active .markdown-source-view");
    const lp = !!view?.classList.contains("is-live-preview");
    const all = [...document.querySelectorAll<HTMLElement>('.workspace-leaf.mod-active .obmp-proposal-mark:not([data-pid=""])')];
    const visible = all.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden";
    });
    return { lp, visible: visible.length, all: all.length };
  });
}

test("@obsidian Live Preview: a proposal's gutter mark shows on a note with properties, a callout and a table", async ({ obsidian }) => {
  const relay = await startRelay("http://127.0.0.1:1");
  const peers: NodePeer[] = [];
  try {
    const ob = await obsidian({ name: "lp-proposal-mark", files: { "Team/Plan.md": NOTE }, pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] } });
    const { page } = ob;
    await ob.setViewport(1180, 900, 1);
    await openFile(page, "Team/Plan.md");
    const room: string = await page.evaluate(async (id) => {
      const app = (window as any).app;
      const { handle } = await app.plugins.plugins[id].ctrl.shareFile(app.vault.getAbstractFileByPath("Team"));
      return handle.roomIdB64u as string;
    }, PL);
    await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.roomState(r) === "live", [room, PL] as const, { timeout: 30_000 });
    const key: string = await page.evaluate(
      async ([r, id]) => (await (async (c, r, n, m) => ({ key: await c.handle(r).makeAgentKey({ name: n, slug: String(n).toLowerCase().replace(/[^a-z0-9]+/g, "-"), role: m === "read" ? 1 : 3, expiresInS: 86400, mode: m }) }))((window as any).app.plugins.plugins[id].ctrl, r, "Codex", "propose")).key.key as string,
      [room, PL] as const,
    );
    const agent = new NodePeer({ name: "codex", relay: relay.wsUrl, agent: "Codex" });
    peers.push(agent);
    const h: any = await agent.engine.mountShare(key, "");
    await agent.waitFor(() => h.state === "live" && h.files().includes("Plan.md"), 30_000, "agent live");
    // caret on a plain paragraph, away from every widget, so Live Preview renders them all
    await page.evaluate(() => {
      const ed = (window as any).app.workspace.activeEditor.editor;
      ed.setCursor({ line: 6, ch: 0 });
    });

    const cases: Array<[string, (t: string) => string]> = [
      ["property", (t) => t.replace("status: draft", "status: review")],
      ["callout line", (t) => t.replace("> Then the guest page.", "> Then the guest page, then the docs.")],
      ["table row", (t) => t.replace("| Guest | Cy |", "| Guest | Dee |")],
      ["after the table", (t) => t.replace(/\n*$/, "\n\nRisk: the beta date slips if the relay smoke test fails.\n")],
    ];
    const seen: Record<string, { lp: boolean; visible: number; all: number; review: boolean }> = {};
    for (const [label, f] of cases) {
      const v = await h.read("Plan.md");
      await h.agentEdit("Plan.md", v.version, { newText: f(v.text) }, "propose");
      await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.proposalsFor(r, "Plan.md").length === 1, [room, PL] as const, { timeout: 15_000 });
      const end = Date.now() + 5_000;
      let m = await marks(page);
      while (m.visible === 0 && Date.now() < end) {
        await page.waitForTimeout(100);
        m = await marks(page);
      }
      // the mark opens the inline review in Live Preview too; Reject there clears it before the next case
      let review = false;
      if (m.visible) {
        await page.click('.workspace-leaf.mod-active .obmp-proposal-mark:not([data-pid=""])');
        const rej = page.locator(".workspace-leaf.mod-active .obmp-review button:not(.mod-cta)");
        review = await rej.waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false);
        if (review) await rej.click();
      }
      seen[label] = { ...m, review };
      await page.evaluate(async ([r, id]) => {
        const ctrl = (window as any).app.plugins.plugins[id].ctrl;
        for (const p of ctrl.proposalsFor(r, "Plan.md")) await ctrl.handle(r).rejectProposal("Plan.md", p.pidHex);
        ctrl.notifyProposals();
      }, [room, PL] as const);
      await page.waitForFunction(([r, id]) => (window as any).app.plugins.plugins[id].ctrl.proposalsFor(r, "Plan.md").length === 0, [room, PL] as const, { timeout: 15_000 });
      await page.waitForTimeout(400);
    }
    console.log(`[lp-proposal-mark] ${JSON.stringify(seen)}`);
    for (const [label] of cases) {
      expect(seen[label]!.lp, `${label}: editor in Live Preview`).toBe(true);
      expect(seen[label]!.visible, `${label}: one visible proposal mark`).toBe(1);
      expect(seen[label]!.review, `${label}: the mark opens a visible inline review`).toBe(true);
    }
  } finally {
    for (const p of peers) await p.close().catch(() => undefined);
    await relay.close();
  }
});
