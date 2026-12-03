// The v0.1 demo, as the acceptance runner (`test:obsidian`): Obsidian desktop with the plugin and a
// Chromium Web Guest co-edit one note through the real relay (local obre1-relay, or the deployed one
// with OBRE1_RELAY_URL). Both see each other's text within 1 s and each other's caret badge; the
// note on disk equals the guest's text after FLUSH_MAX. Screenshots of both go to artifacts/live.
import { test, expect } from "./fixtures/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS, openFile } from "./fixtures/obsidian";
import { startRelay, freePort } from "./fixtures/relay";
import { startGuestServer } from "./fixtures/guest-server";
import { SHARE_ORIGIN, gotoGuest } from "./fixtures/guest-scene";

const FLUSH_MAX = 5000;
const OUT = join(ARTIFACTS, "live");
mkdirSync(OUT, { recursive: true });

const NOTE = "# Demo\n\nOne note, two people, live.\n";

// Opt-in latency sampler (OBMP_LATENCY_N=200): N short edits each way after the demo. Sender and receiver stamp
// Date.now() in their own page (one host clock): the sender just before the edit, the receiver from a
// MutationObserver on its .cm-content when the token renders. Writes artifacts/live/latency.json.
const LAT_N = Number(process.env.OBMP_LATENCY_N ?? 0);
type Pg = import("@playwright/test").Page;
const watch = (sel: string) => {
  const w = window as any;
  w.__lat = { want: "", at: 0 };
  const el = (sel === "obsidian" ? w.app.workspace.activeEditor.editor.cm.contentDOM : document.querySelector(".cm-content")) as HTMLElement;
  new MutationObserver(() => { const l = w.__lat; if (l.want && !l.at && el.textContent!.includes(l.want)) l.at = Date.now(); })
    .observe(el, { childList: true, subtree: true, characterData: true });
};
const arm = (tok: string) => { (window as any).__lat = { ...(window as any).__lat, want: tok, at: 0 }; };
const q = (xs: number[], p: number) => { const a = [...xs].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.ceil(p * a.length) - 1)]; };
async function sampleLatency(op: Pg, gp: Pg) {
  test.setTimeout(180_000 + LAT_N * 2 * 2_000);
  await op.evaluate(watch, "obsidian");
  await gp.evaluate(watch, "guest");
  const g2o: number[] = [], o2g: number[] = [];
  for (let i = 0; i < LAT_N; i++) {
    const tg = ` g${i.toString(36)}q`;
    await op.evaluate(arm, tg);
    await gp.locator(".cm-content").focus();
    const s1 = await gp.evaluate((t) => { const n = Date.now(); document.execCommand("insertText", false, t); return n; }, tg);
    await op.waitForFunction(() => (window as any).__lat.at > 0, null, { timeout: 5_000, polling: 5 });
    g2o.push((await op.evaluate(() => (window as any).__lat.at as number)) - s1);
    const to = ` o${i.toString(36)}q`;
    await gp.evaluate(arm, to);
    const s2 = await op.evaluate((t) => { const ed = (window as any).app.workspace.activeEditor.editor; const n = Date.now(); ed.replaceRange(t, ed.offsetToPos(ed.getValue().length)); return n; }, to);
    await gp.waitForFunction(() => (window as any).__lat.at > 0, null, { timeout: 5_000, polling: 5 });
    o2g.push((await gp.evaluate(() => (window as any).__lat.at as number)) - s2);
  }
  const sum = (xs: number[]) => ({ n: xs.length, median: q(xs, 0.5), p90: q(xs, 0.9), p99: q(xs, 0.99), max: Math.max(...xs), min: Math.min(...xs) });
  const out = { guestToObsidian: sum(g2o), obsidianToGuest: sum(o2g), samples: { g2o, o2g } };
  writeFileSync(join(OUT, "latency.json"), JSON.stringify(out, null, 1));
  console.log(`latency n=${LAT_N} guest->obsidian ${JSON.stringify(out.guestToObsidian)} obsidian->guest ${JSON.stringify(out.obsidianToGuest)}`);
}

test("@obsidian live two-peer: Obsidian and the Web Guest co-edit one note through the relay", async ({ obsidian, browser }) => {
  test.setTimeout(180_000);
  const gport = await freePort();
  const relay = await startRelay(`http://127.0.0.1:${gport}`);
  const guest = await startGuestServer(relay.httpUrl, gport);
  try {
    const ob = await obsidian({
      name: "live",
      files: { "Demo.md": NOTE },
      pluginData: { relayUrl: relay.httpUrl, displayName: "Abhay Mettu", initials: "AM", shares: [] },
    });
    const op = ob.page;
    await ob.setViewport(1100, 720, 1);
    await openFile(op, "Demo.md");
    const { room, link } = await op.evaluate(async () => {
      const app = (window as any).app;
      const pl = app.plugins.plugins["multiplayer"];
      const { handle } = await pl.ctrl.shareFile(app.vault.getAbstractFileByPath("Demo.md"));
      return { room: handle.roomIdB64u as string, link: (await handle.makeLink(3)) as string };
    });
    await op.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });

    const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    const gp = await ctx.newPage();
    await gotoGuest(gp, link.replace(SHARE_ORIGIN, guest.origin).replace("#", "?obmp-test#"));
    await expect(gp.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
    await expect(gp.locator(".cm-content")).toContainText("One note, two people, live.");

    // guest joins as a writer: the first edit asks for a name
    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    await gp.keyboard.type("G");
    const dlg = gp.getByRole("dialog", { name: "Your name" });
    await expect(dlg).toBeVisible();
    await dlg.getByRole("textbox").fill("Ben Ortiz");
    await dlg.getByRole("button", { name: "Join" }).click();
    await expect(dlg).toBeHidden();

    // guest to Obsidian within 1 s
    await gp.locator(".cm-content").click();
    await gp.keyboard.press("ControlOrMeta+End");
    const fromGuest = "Hello from the guest.";
    const t0 = Date.now();
    await gp.keyboard.insertText(fromGuest);
    await op.waitForFunction((s) => (window as any).app.workspace.activeEditor.editor.getValue().includes(s), fromGuest, { timeout: 5_000, polling: 10 });
    const guestToObsidian = Date.now() - t0;

    // Obsidian to guest within 1 s
    const fromObsidian = "\nHello from Obsidian.";
    const t1 = Date.now();
    await op.evaluate((s) => {
      const ed = (window as any).app.workspace.activeEditor.editor;
      ed.replaceRange(s, ed.offsetToPos(ed.getValue().length));
      ed.setCursor(ed.offsetToPos(ed.getValue().length));
    }, fromObsidian);
    await expect(gp.locator(".cm-content")).toContainText("Hello from Obsidian.", { timeout: 5_000 });
    const obsidianToGuest = Date.now() - t1;
    console.log(`latency guest->obsidian ${guestToObsidian} ms, obsidian->guest ${obsidianToGuest} ms`);
    expect(guestToObsidian).toBeLessThanOrEqual(1000);
    expect(obsidianToGuest).toBeLessThanOrEqual(1000);

    // each sees the other's caret badge, labelled with name or initials and role
    await expect(op.locator(".obmp-caret .obmp-badge", { hasText: "BO" })).toHaveCount(1, { timeout: 10_000 });
    expect(await op.locator(".obmp-caret .obmp-badge").first().getAttribute("aria-label")).toMatch(/^Ben Ortiz, collaborator, /);
    await expect(gp.locator(".obmp-caret .obmp-badge", { hasText: "AM" })).toHaveCount(1, { timeout: 10_000 });

    // disk equals the guest's text within FLUSH_MAX of the last edit (plus 1 s of slack for the write)
    const guestText = await gp.evaluate(() => (window as any).__obmpTest.text() as string);
    await expect.poll(() => readFileSync(join(ob.vault, "Demo.md"), "utf8"), { timeout: FLUSH_MAX + 1000, intervals: [100] }).toBe(guestText);

    await op.screenshot({ path: join(OUT, "obsidian.png"), animations: "disabled" });
    await gp.screenshot({ path: join(OUT, "guest.png"), animations: "disabled" });
    if (LAT_N > 0) await sampleLatency(op, gp);
    await ctx.close();
  } finally {
    await guest.close();
    await relay.close();
  }
});
