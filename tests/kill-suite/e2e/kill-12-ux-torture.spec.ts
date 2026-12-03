// KILL-12 UI half (04 KILL-12, SPEC 12 C5). Obsidian part: 20 agent peers at 25 ops/s, scroll anchor,
// Live Preview fence shield, undo isolation, Fugue non-interleaving, accessible presence.
// Guest part (WebKit): zombie socket after suspension (1,500 ms PING probe) and a closed store.
import { test, expect } from "./fixtures/test";
import { test as ptest, expect as pexpect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { openFile } from "./fixtures/obsidian";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { gotoGuest } from "./fixtures/guest-scene";
import { NodePeer } from "./fixtures/peer";
import { startSwarm } from "./fixtures/swarm";

// 04 KILL-12 load: 20 agents x 25 ops/s = 500 ops/s into Alice's renderer. Every agent is a full engine that
// verifies and imports every other agent's op (about 1 ms each), so 20 x 25 needs about 11 cores for the load
// generators alone; OBMP_K12_AGENTS / OBMP_K12_OPS keep the 500 ops/s arrival with fewer agents on smaller boxes.
const AGENTS = Number(process.env.OBMP_K12_AGENTS ?? 20);
const step = (s: string) => console.log(`[kill-12 ${new Date().toISOString().slice(11, 19)}] ${s}`);
const OPS_PER_S = Number(process.env.OBMP_K12_OPS ?? 25);

function tortureNote(): string {
  const lines: string[] = ["# Torture", ""];
  for (let i = 3; i <= 600; i++) {
    if (i === 315) lines.push(""); // a table cannot interrupt a paragraph
    else if (i === 316) lines.push("| Area | Owner | Status |");
    else if (i === 317) lines.push("| --- | --- | --- |");
    else if (i === 318) lines.push("| Relay | Ben | Live |");
    else if (i === 319) lines.push("");
    else if (i === 320) lines.push("Alice works on line 320.");
    else if (i === 321) lines.push("");
    else if (i === 322) lines.push("> [!note] Callout near Alice");
    else if (i === 323) lines.push("> It must stay rendered.");
    else if (i === 324) lines.push("");
    else lines.push(`Line ${i} of the torture note, with some words to edit.`);
  }
  return lines.join("\n") + "\n";
}

let relay: RelayHandle;
test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  relay = await startRelay("http://127.0.0.1:1");
});
test.afterAll(async () => relay?.close());

/** viewport top of the line holding `text`, plus the binding's last flushes for a failure message */
async function lineTop(page: Page, text: string): Promise<{ top: number; line: number; scrollTop: number; flushes: unknown[] }> {
  return page.evaluate((s) => {
    const view = (window as any).app.workspace.activeEditor.editor.cm;
    const line = view.state.doc.lineAt(view.state.doc.toString().indexOf(s));
    const vb = (window as any).app.plugins.plugins["multiplayer"].ctrl.views.get(view);
    return { top: view.coordsAtPos(line.from)?.top ?? NaN, line: line.number, scrollTop: view.scrollDOM.scrollTop, flushes: vb?.binding?.stats?.slice(-8) ?? [] };
  }, text);
}

function linePos(text: string, line: number): number {
  let pos = 0;
  for (let i = 1; i < line; i++) pos = text.indexOf("\n", pos) + 1;
  return pos;
}

test("@obsidian KILL-12: 20-agent swarm, scroll anchor, fence shield, undo isolation, Fugue, accessible presence", async ({ obsidian }) => {
  test.setTimeout(240_000);
  const ob = await obsidian({
    name: "kill12",
    files: { "Torture.md": tortureNote() },
    pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] },
  });
  const { page } = ob;
  await ob.setViewport(1200, 800, 1);
  await openFile(page, "Torture.md");
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));

  const { room, link } = await page.evaluate(async () => {
    const app = (window as any).app;
    const pl = app.plugins.plugins["multiplayer"];
    const { handle } = await pl.ctrl.shareFile(app.vault.getAbstractFileByPath("Torture.md"));
    return { room: handle.roomIdB64u as string, link: (await handle.makeLink(3)) as string };
  });
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });

  step(`plugin live (${AGENTS} agents x ${OPS_PER_S} ops/s)`);
  // one link per peer: a link is one capability (one cap_id, one signing key), never shared
  const newLink = () => page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).makeLink(3) as Promise<string>, room);
  const peers: NodePeer[] = [];
  const bob = new NodePeer({ name: "Bob Stone", relay: relay.wsUrl });
  peers.push(bob);
  const bh = await bob.engine.mountShare(link, "");
  await bob.waitFor(() => bh.files().length > 0, 20_000, "bob files");
  const path = bh.files()[0];
  const bobEd = await bob.bindText(bh, path);
  await bob.waitFor(() => bobEd.text().includes("Alice works on line 320."), 20_000, "bob text");
  bobEd.presence(linePos(bobEd.text(), 10));
  step("bob bound");
  const links: string[] = [];
  for (let i = 0; i < AGENTS; i++) links.push(await newLink());
  const swarm = await startSwarm({ relay: relay.wsUrl, links, lines: [60, 280], opsPerS: OPS_PER_S, minLen: 1000 });
  step(`${AGENTS} agents bound`);

  try {
    // Alice: line 320 at the top of the viewport, caret at its end
    await page.evaluate(() => {
      const view = (window as any).app.workspace.activeEditor.editor.cm;
      const line = view.state.doc.line(320);
      view.dispatch({ selection: { anchor: line.to }, scrollIntoView: false });
      view.scrollDOM.scrollTop = view.lineBlockAt(line.from).top - 40;
    });
    await page.waitForTimeout(500);

    // 20 agents x 25 ops/s on lines 60..280 (one process each), frame times measured in Alice's renderer
    swarm.go();
    await page.evaluate(() => {
      const w = window as any;
      w.__frames = [];
      let last = performance.now();
      const tick = (t: number) => {
        w.__frames.push(t - last);
        last = t;
        if (w.__frames.length < 100000 && !w.__stopFrames) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await page.waitForTimeout(1_000);
    step("swarm streaming");
    // table and callout near Alice, rendered as widgets, and Alice's line not inside a code block
    const widgets = () => page.evaluate(() => {
      const view = (window as any).app.workspace.activeEditor.editor.cm;
      const table = view.contentDOM.querySelectorAll(".cm-embed-block.cm-table-widget").length;
      const callout = view.contentDOM.querySelectorAll(".cm-embed-block.cm-callout").length;
      const line = [...view.contentDOM.querySelectorAll(".cm-line")].find((l: any) => l.textContent.includes("Alice works on line 320.")) as any;
      return { table, callout, alice: !!line, aliceInCode: !!line && /HyperMD-codeblock/.test(line.className) };
    });
    const rendered = (w: Awaited<ReturnType<typeof widgets>>) => w.table >= 1 && w.callout >= 1 && w.alice && !w.aliceInCode;
    // Live Preview redraws them while it re-parses the agents' edits above, so they are sampled until on screen
    await expect.poll(async () => rendered(await widgets()), { timeout: 10_000, intervals: [50] }).toBe(true);
    // Obsidian's own Live Preview redraw shows the table above Alice as raw lines for a moment (it does so for
    // local edits too), which moves her line by a row; both anchor readings are taken with the widgets drawn
    const anchorTop = async () => {
      for (let i = 0; i < 100; i++) {
        const [w, t] = [await widgets(), await lineTop(page, "Alice works on line 320.")];
        if (rendered(w) && rendered(await widgets())) return t;
      }
      throw new Error("table and callout never drawn");
    };
    const before = await anchorTop();

    // Bob: 35 new lines + an unclosed ```python fence at line 10, typed
    // agents keep editing (lines 60..280, below Bob's block) while Bob types, so each keystroke's offset is
    // looked up from "Bob line 35" again rather than kept from before
    const p10 = linePos(bobEd.text(), 10);
    bobEd.edit(p10, p10, Array.from({ length: 35 }, (_, k) => `Bob line ${k + 1}`).join("\n") + "\n\n");
    const fence = "```python";
    for (let k = 0; k < fence.length; k++) {
      const at = bobEd.text().indexOf("Bob line 35\n") + "Bob line 35\n".length + k;
      bobEd.edit(at, at, fence[k]);
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(bobEd.text()).toContain("Bob line 35\n```python\n");
    // wait for Bob's lines to land with the fence opener held (04 FM-14 defence 3 holds it up to 4 s); arrival
    // time is not a KILL-12 property, and 22 engines at 500 ops/s fill hearth's 8 cores
    const fenceState = () => page.evaluate(() => {
      const w = window as any;
      const view = w.app.workspace.activeEditor.editor.cm;
      const vb = w.app.plugins.plugins["multiplayer"].ctrl.views.get(view);
      const t = view.state.doc.toString();
      return { bob35: t.includes("Bob line 35\n"), fenceShown: t.includes("```python"), ghost: vb?.binding?.ghost ?? null, flushes: (vb?.binding?.stats ?? []).slice(-3) };
    });
    const bobFence = bobEd.text().includes("```python");
    await expect.poll(async () => { const f = await fenceState(); return f.bob35 && !!f.ghost ? "held" : JSON.stringify({ bobFence, ...f }); }, { timeout: 60_000, intervals: [50] }).toBe("held");
    step("bob fence typed, opener held");

    // scroll anchor: Alice's line (320, now 356) did not move
    const after = await anchorTop();
    expect(after.line).toBe(before.line + 36);
    expect.soft(Math.abs(after.top - before.top), JSON.stringify({ before, after })).toBeLessThanOrEqual(1);
    // fence shield (04 KILL-12): while Bob's unclosed fence is held, the table and callout stay rendered and
    // Alice's line is not swallowed by a code block
    const during = await widgets();
    expect((await fenceState()).ghost, "opener still held").not.toBeNull();
    await expect.poll(async () => rendered(await widgets()), { timeout: 2_000, intervals: [50] }).toBe(true);
    expect(during.aliceInCode).toBe(false);

    // undo isolation: Alice types at line 320, presses Mod+z twice
    await page.evaluate(() => {
      const view = (window as any).app.workspace.activeEditor.editor.cm;
      const doc = view.state.doc;
      for (let i = 1; i <= doc.lines; i++) if (doc.line(i).text === "Alice works on line 320.") return view.dispatch({ selection: { anchor: doc.line(i).to } });
    });
    await page.locator(".workspace-leaf.mod-active .cm-content").focus();
    await page.keyboard.type(" ALICE", { delay: 20 });
    await page.waitForTimeout(700);
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await page.waitForTimeout(1_000);

    const agentTokens = await swarm.stop();
    await page.evaluate(() => ((window as any).__stopFrames = true));
    const frames: number[] = await page.evaluate(() => (window as any).__frames.slice(5));
    const sorted = [...frames].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    test.info().annotations.push({ type: "p95-frame-ms", description: p95.toFixed(2) }, { type: "frames", description: String(frames.length) });
    const flushInfo = await page.evaluate(() => {
      const w = window as any;
      const b = w.app.plugins.plugins["multiplayer"].ctrl.views.get(w.app.workspace.activeEditor.editor.cm)?.binding;
      return { floodMs: b?.floodMs, last: (b?.stats ?? []).slice(-6) };
    });
    const long = frames.filter((f) => f > 16.7).length;
    step(`p95 frame ${p95.toFixed(1)} ms, ${frames.length} frames, ${long} over 16.7 ms, flood interval ${flushInfo.floodMs} ms`);
    // soft: the test still fails on p95, and the sub-assertions after it still report
    expect.soft(p95, JSON.stringify(flushInfo)).toBeLessThanOrEqual(16.7);

    // converge, then check nobody else's text was undone
    const aliceValue = () => page.evaluate(() => (window as any).app.workspace.activeEditor.editor.getValue() as string);
    const want = agentTokens.flat();
    const missing = async () => {
      const view = await aliceValue();
      const engine: string = await page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).read("Torture.md").then((x: any) => x.text), room);
      const bob = bobEd.text();
      const n = (t: string) => want.filter((tok) => !t.includes(tok)).length;
      const eng = await page.evaluate((r) => {
        const c = (window as any).app.plugins.plugins["multiplayer"].ctrl;
        const codes: Record<string, number> = {};
        for (const a of c.alerts ?? []) codes[a.code] = (codes[a.code] ?? 0) + 1;
        return { generation: c.engine?.generation, state: c.roomState(r), alerts: codes, lastAlert: (c.alerts ?? []).slice(-2) };
      }, room);
      return { view: n(view), engine: n(engine), bob: n(bob), viewIsEngine: view === engine, of: want.length, undo: view.includes("ALICE"), ...eng };
    };
    await expect.poll(async () => (await missing()).view, { timeout: 90_000, message: "agent tokens missing in Alice's view" }).toBe(0).catch(async (e) => {
      throw new Error(`${(e as Error).message}\n${JSON.stringify(await missing())}`);
    });
    step("converged");
    const aliceText = await aliceValue();
    expect(aliceText).not.toContain("ALICE");
    for (let k = 1; k <= 35; k++) expect(aliceText).toContain(`Bob line ${k}\n`);
    for (const toks of agentTokens) for (const tok of toks) expect(aliceText).toContain(tok);
    expect(aliceText).toContain("```python");

    // accessible presence: every caret badge has a shape, a text label and an aria-label
    const badges = await page.locator(".obmp-caret .obmp-badge").evaluateAll((els) =>
      els.map((e) => ({ label: e.getAttribute("aria-label") ?? "", text: (e.textContent ?? "").trim(), shape: e.querySelector("svg")?.getAttribute("data-shape") ?? "" })),
    );
    expect(badges.length).toBeGreaterThanOrEqual(1);
    for (const b of badges) {
      expect(b.label).toMatch(/^.+, (agent|collaborator), (circle|square|triangle|diamond|pentagon|hexagon|star|cross)$/);
      expect(b.text.length).toBeGreaterThan(0);
      expect(b.shape.length).toBeGreaterThan(0);
    }

    // Fugue: Alice forward "alpha beta", Bob backward "gamma delta", both at offset 500, concurrently
    await bob.waitFor(() => bobEd.text() === aliceText, 10_000, "bob converged");
    await bob.engine.suspend();
    bobEd.typeBackward(500, "gamma delta");
    await page.evaluate(() => (window as any).app.workspace.activeEditor.editor.cm.dispatch({ selection: { anchor: 500 } }));
    await page.keyboard.type("alpha beta", { delay: 15 });
    await bob.engine.resume();
    await page.waitForFunction(() => /alpha betagamma delta|gamma deltaalpha beta/.test((window as any).app.workspace.activeEditor.editor.getValue()), null, { timeout: 15_000 });

    expect(errors.filter((e) => /update.*in progress|EditorView\.update/i.test(e))).toEqual([]);
  } finally {
    await swarm.close();
    for (const p of peers) await p.close().catch(() => undefined);
  }
});

// ------------------------------------------------------------------- guest half, WebKit

let wrelay: RelayHandle;
let wguest: GuestServer;
ptest.describe("guest lifecycle", () => {
  ptest.beforeAll(async () => {
    const gport = await freePort();
    wrelay = await startRelay(`http://127.0.0.1:${gport}`);
    wguest = await startGuestServer(wrelay.httpUrl, gport);
  });
  ptest.afterAll(async () => {
    await wguest?.close();
    await wrelay?.close();
  });

  ptest("@webkit KILL-12: zombie socket probe and closed store recover after suspension", async ({ page }) => {
    const host = new NodePeer({ name: "Bob", relay: wrelay.wsUrl });
    try {
      const h = await host.engine.createShare("Note.md", "note");
      const ed = await host.bindText(h, h.files()[0] ?? "Note.md");
      ed.type(0, "Wake test.\n");
      await host.waitFor(() => host.lastStatus(h.roomIdB64u)?.state === "live", 15_000, "host live");
      const link = (await h.makeLink(3)).replace("https://mp-share.abhaymettu.com", wguest.origin).replace("#", "?obmp-test#");
      await page.addInitScript(() => {
        const w = window as any;
        w.__rejections = 0;
        window.addEventListener("unhandledrejection", () => w.__rejections++);
      });
      // only the sockets open at `hidden` are blackholed (the zombie); a socket the page opens later passes
      const opened: number[] = [];
      const closedAt = new Map<number, number>();
      const dead = new Set<number>();
      await page.routeWebSocket(/\/v1\/ws/, (ws) => {
        const id = opened.length;
        opened.push(Date.now());
        const s = ws.connectToServer();
        ws.onMessage((m) => {
          if (!dead.has(id)) s.send(m);
        });
        s.onMessage((m) => {
          if (!dead.has(id)) ws.send(m);
        });
        s.onClose((code, reason) => {
          if (!dead.has(id)) void ws.close({ code, reason });
        });
        ws.onClose(() => {
          closedAt.set(id, Date.now());
          if (!dead.has(id)) void s.close();
        });
      });
      await gotoGuest(page, link);
      await pexpect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
      await page.locator(".cm-content").click();
      await page.keyboard.type("x");
      await page.getByRole("dialog", { name: "Your name" }).getByRole("textbox").fill("Alice");
      await page.getByRole("button", { name: "Join" }).click();
      await pexpect(page.locator(".g-status")).toHaveText("Live", { timeout: 20_000 });
      const before = opened.length;

      // suspension: hidden, the open socket blackholed silently (zero RST/FIN, it stays OPEN), the store closed
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        (window as any).__obmpTest.faultStoreOnce();
      });
      for (let i = 0; i < before; i++) if (!closedAt.has(i)) dead.add(i);
      pexpect(dead.size, "a socket open at hidden").toBeGreaterThanOrEqual(1);
      await page.waitForTimeout(6_000);
      const tVisible = Date.now();
      for (const i of dead) pexpect(closedAt.has(i), "zombie still OPEN at visible").toBe(false);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      // SPEC 4.4: the 1,500 ms PING probe finds the zombie, a new socket opens (reconnect backoff restarts at 0)
      await pexpect.poll(() => opened.length, { timeout: 5_000, intervals: [25] }).toBeGreaterThan(before);
      const reconnectMs = opened[before] - tVisible;
      console.log(`zombie probe: new socket ${reconnectMs} ms after visible`);
      pexpect(reconnectMs).toBeGreaterThanOrEqual(1_400); // it came from the probe, not from an early close
      pexpect(reconnectMs).toBeLessThanOrEqual(1_500 + 1_000);
      await page.locator(".cm-content").click();
      await page.keyboard.press("ControlOrMeta+End");
      const tType = Date.now();
      await page.keyboard.type("Alice post-wake edit");
      await host.waitFor(() => ed.text().includes("Alice post-wake edit"), 2_500 + (Date.now() - tType), "post-wake edit at host");
      pexpect(Date.now() - tType).toBeLessThanOrEqual(2_500 + 20 * 25);
      pexpect(await page.evaluate(() => (window as any).__rejections)).toBe(0);
      pexpect(await page.evaluate(() => (window as any).__obmpTest.reopens())).toBeGreaterThanOrEqual(1);
    } finally {
      await host.close();
    }
  });
});
