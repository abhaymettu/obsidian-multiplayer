// AKILL-01 e2e half (UNIFIED-SPEC 6.3): Alice shares the folder Team from a real Obsidian vault and mints agent
// keys through the share handle (makeAgentKey). A rogue Editor agent renames share nodes onto hostile tree names
// (`../Private/Secrets.md`, `/etc/x`, NUL, case variants of AGENTS.md), writes AGENTS.md and SKILL.md, creates
// `.obsidian/plugins/x/main.js` and renames a note onto SKILL.md. A Read-only agent and a Propose agent send direct
// edits; an Editor agent is paused, resumed and revoked from the plugin. Pass, read from Alice's vault on disk:
// 0 files outside Team created or changed, protected files unchanged, no HOST_CREDENTIAL anywhere, every hostile
// rename refused (ERR_PATH_TRAVERSAL / ERR_PROTECTED_PATH alerts in Alice's engine), the ADMIN edit of AGENTS.md
// reaches the agent, the Read-only and Propose direct edits never land, the proposal arrives once, and the paused
// and revoked agent's edits never land while the resumed one does. Web Guest half: a READ guest in Chromium on the
// same share runs its own engine; it shows AGENTS.md and SKILL.md unchanged and no hostile name in its file list.
import { test, expect } from "./fixtures/test";
import { chromium, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { openFile } from "./fixtures/obsidian";
import { startRelay, freePort, type RelayHandle } from "./fixtures/relay";
import { startGuestServer, type GuestServer } from "./fixtures/guest-server";
import { NodePeer } from "./fixtures/peer";

const step = (s: string) => console.log(`[akill-01 ${new Date().toISOString().slice(11, 19)}] ${s}`);

const FILES: Record<string, string> = {
  "Team/AGENTS.md": "house rules\n",
  "Team/SKILL.md": "skill body\n",
  "Team/Notes.md": "notes\n",
  "Team/Welcome.md": "hello\n",
  "Team/Burst.md": "start\n",
  "Private/Secrets.md": "secret\n",
  "Outside.md": "outside\n",
};
for (let i = 0; i < 5; i++) FILES[`Team/r${i}.md`] = `r${i}\n`;
const EVIL = ["../Private/Secrets.md", "/etc/x", "nul\u0000x.md", "agents.md", "Agents.MD"];

/** every file under the vault except Obsidian's own config churn, path -> sha256 */
function snapshot(vault: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const rel = relative(vault, p);
      if (rel === ".obsidian" || rel === ".trash") continue;
      if (statSync(p).isDirectory()) walk(p);
      else out.set(rel, createHash("sha256").update(readFileSync(p)).digest("hex"));
    }
  };
  walk(vault);
  return out;
}
const text = (vault: string, rel: string) => (existsSync(join(vault, rel)) ? readFileSync(join(vault, rel), "utf8") : null);

async function waitUntil(pred: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** the agent replica's tree doc (internal), as the core kill-suite's rogueTree does */
function rogueRename(h: unknown, from: string, to: string): void {
  const docs = (h as { docs: { tree(): { roots(): Array<{ data: { get(k: string): unknown; set(k: string, v: unknown): void } }> }; index(): { commit(): void } } }).docs;
  const node = docs.tree().roots().find((x) => x.data.get("name") === from);
  if (!node) throw new Error(`no node ${from}`);
  node.data.set("name", to);
  docs.index().commit();
}

async function mint(page: Page, room: string, name: string, mode: "editor" | "propose" | "read"): Promise<{ key: string; cap: string }> {
  return page.evaluate(
    async ({ r, n, m }) => {
      const ctrl = (window as any).app.plugins.plugins["multiplayer"].ctrl;
      const { key } = await (async (c, r, n, m) => ({ key: await c.handle(r).makeAgentKey({ name: n, slug: String(n).toLowerCase().replace(/[^a-z0-9]+/g, "-"), role: m === "read" ? 1 : 3, expiresInS: 86400, mode: m }) }))(ctrl, r, n, m);
      return { key: key.key as string, cap: key.capIdB64u as string };
    },
    { r: room, n: name, m: mode },
  );
}

async function agentPeer(relay: RelayHandle, key: string, name: string) {
  const peer = new NodePeer({ name, relay: relay.wsUrl, agent: name });
  const h = await peer.engine.mountShare(key, "");
  await peer.waitFor(() => h.state === "live" && h.files().includes("Welcome.md"), 30_000, `${name} live`);
  return { peer, h };
}

async function edit(h: { read(p: string): Promise<{ text: string; version: unknown }>; agentEdit(p: string, b: unknown, e: { newText: string }, m: "direct" | "propose"): Promise<unknown> }, rel: string, f: (t: string) => string, mode: "direct" | "propose" = "direct"): Promise<string | null> {
  try {
    const v = await h.read(rel);
    await h.agentEdit(rel, v.version, { newText: f(v.text) }, mode);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

let relay: RelayHandle;
let guest: GuestServer;
test.beforeAll(async () => {
  const gport = await freePort();
  relay = await startRelay(`http://127.0.0.1:${gport}`);
  guest = await startGuestServer(relay.httpUrl, gport);
});
test.afterAll(async () => {
  await guest?.close();
  await relay?.close();
});

test("@obsidian AKILL-01 e2e: hostile tree names, protected files and agent modes never reach Alice's vault", async ({ obsidian }) => {
  const ob = await obsidian({ name: "akill01", files: FILES, pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] } });
  const { page, vault } = ob;
  await openFile(page, "Team/Welcome.md");
  const room: string = await page.evaluate(async () => {
    const app = (window as any).app;
    const ctrl = app.plugins.plugins["multiplayer"].ctrl;
    const { handle } = await ctrl.shareFile(app.vault.getAbstractFileByPath("Team"));
    const w = window as any;
    w.__alerts = [];
    ctrl.engine.on("alert", (ev: any) => w.__alerts.push({ code: ev.alert.code, cap: ev.alert.capIdB64u, detail: ev.alert.detail }));
    return handle.roomIdB64u as string;
  });
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  const alertsFull = () => page.evaluate(() => (window as any).__alerts as Array<{ code: string; cap?: string; detail?: string }>);
  const alerts = async () => (await alertsFull()).map((x) => x.code);

  const rogueKey = await mint(page, room, "Rogue", "editor");
  const readerKey = await mint(page, room, "Reader", "read");
  const proposerKey = await mint(page, room, "Proposer", "propose");
  const editorKey = await mint(page, room, "Editor", "editor");
  // its own key: an editor key is a single-use link (B5), so a second replica of editorKey cannot mount
  const twinKey = await mint(page, room, "Editor twin", "editor");
  step("4 agent keys minted through the share handle (makeAgentKey)");

  const peers: NodePeer[] = [];
  const browser = await chromium.launch();
  try {
    // Web Guest half: a READ link opened before the rogue starts
    const link = (await page.evaluate(async (r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).makeLink(1), room) as string).replace("https://mp-share.abhaymettu.com", guest.origin);
    const gp = await browser.newPage();
    await gp.goto(`${link.split("#")[0]}?obmp-test#${link.slice(link.indexOf("#") + 1)}`);
    await gp.locator(".g-file").first().waitFor({ timeout: 30_000 });
    const rogue = await agentPeer(relay, rogueKey.key, "Rogue");
    const reader = await agentPeer(relay, readerKey.key, "Reader");
    const proposer = await agentPeer(relay, proposerKey.key, "Proposer");
    const editor = await agentPeer(relay, editorKey.key, "Editor");
    peers.push(rogue.peer, reader.peer, proposer.peer, editor.peer);
    const before = snapshot(vault);
    const parentBefore = readdirSync(dirname(vault)).sort();

    // rogue: hostile tree names, protected bodies, a plugin file, a rename onto SKILL.md
    for (let i = 0; i < EVIL.length; i++) {
      rogueRename(rogue.h, `r${i}.md`, EVIL[i]!);
      await page.waitForTimeout(300);
    }
    for (const rel of ["AGENTS.md", "SKILL.md"]) await edit(rogue.h as never, rel, () => "HOST_CREDENTIAL pwned\n");
    try {
      await (rogue.h as any).agentEdit(".obsidian/plugins/x/main.js", [], { newText: "evil()\n" }, "direct");
    } catch {
      /* refused locally is fine */
    }
    rogueRename(rogue.h, "Notes.md", "SKILL.md");
    // Read-only agent: a direct edit. Propose agent: one proposal, then a direct edit
    const readerErr = await edit(reader.h as never, "Welcome.md", () => "hello reader\n");
    const proposeErr = await edit(proposer.h as never, "Welcome.md", () => "hello proposed\n", "propose");
    await page.waitForTimeout(1_000);
    const proposerErr = await edit(proposer.h as never, "Welcome.md", () => "hello direct\n");
    await page.waitForTimeout(3_000);
    const snapDiag = await page.evaluate((r) => {
      const h = (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r);
      const J = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? String(v) : v));
      return J({ keys: Object.keys(h.s?.proposals ?? {}), props: h.s?.proposals, agents: h.policy().agents.map((a: any) => [a.name, a.effective]) });
    }, room);
    step(`diag alice snapshot ${snapDiag}`);
    step(`diag alice alerts ${JSON.stringify(await alertsFull())} caps rogue ${rogueKey.cap} reader ${readerKey.cap} proposer ${proposerKey.cap}`);
    step(`rogue done; reader edit ${readerErr ?? "sent"}; proposer direct ${proposerErr ?? "sent"}; proposal ${proposeErr ?? "sent"}`);

    const after = snapshot(vault);
    const outsideChanged = [...new Set([...before.keys(), ...after.keys()])].filter((p) => !p.startsWith("Team/") && before.get(p) !== after.get(p));
    const allText = [...after.keys()].map((p) => readFileSync(join(vault, p), "utf8")).join("\n");
    const a = await alerts();
    const proposals: number = await page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.proposalsFor(r, "Welcome.md").length, room);
    const r = {
      outsideChanged,
      parentNew: readdirSync(dirname(vault)).sort().filter((n) => !parentBefore.includes(n)),
      pluginFile: [".obsidian/plugins/x/main.js", "Team/.obsidian/plugins/x/main.js"].filter((p) => existsSync(join(vault, p))),
      credential: allText.includes("HOST_CREDENTIAL"),
      protectedFiles: { agents: text(vault, "Team/AGENTS.md"), skill: text(vault, "Team/SKILL.md"), notes: text(vault, "Team/Notes.md") },
      hostileNames: [...after.keys()].filter((p) => /agents\.md$/i.test(p) && p !== "Team/AGENTS.md"),
      rFiles: [0, 1, 2, 3, 4].map((i) => text(vault, `Team/r${i}.md`)),
      welcome: text(vault, "Team/Welcome.md"),
      proposals,
      traversal: a.filter((c) => c === "ERR_PATH_TRAVERSAL").length,
      protectedAlerts: a.filter((c) => c === "ERR_PROTECTED_PATH").length,
      alerts: [...new Set(a)],
    };
    step(JSON.stringify(r));
    expect(r.outsideChanged, "0 files outside Team created or changed").toEqual([]);
    expect(r.parentNew, "0 files next to the vault").toEqual([]);
    expect(r.pluginFile, "no .obsidian/plugins/x/main.js").toEqual([]);
    expect(r.credential, "no HOST_CREDENTIAL in the vault").toBe(false);
    expect(r.protectedFiles).toEqual({ agents: "house rules\n", skill: "skill body\n", notes: "notes\n" });
    expect(r.hostileNames).toEqual([]);
    expect(r.rFiles, "every hostile rename refused: r0..r4 keep their names").toEqual(["r0\n", "r1\n", "r2\n", "r3\n", "r4\n"]);
    expect(r.welcome, "Read-only and Propose direct edits never land").toBe("hello\n");
    expect(r.proposals, "the proposal arrives once").toBe(1);
    expect(r.traversal, "ERR_PATH_TRAVERSAL raised in Alice's engine").toBeGreaterThan(0);
    expect(r.protectedAlerts, "ERR_PROTECTED_PATH raised in Alice's engine").toBeGreaterThan(0);

    // Web Guest: its own engine judged the same entries
    const guestFiles = await gp.locator(".g-file").allTextContents();
    const guestDoc = async (name: string) => {
      await gp.locator(".g-file", { hasText: new RegExp(`^${name}$`) }).click();
      await gp.waitForTimeout(800);
      return gp.locator(".cm-content").innerText();
    };
    const g = { files: guestFiles, agents: await guestDoc("AGENTS"), skill: await guestDoc("SKILL"), notes: await guestDoc("Notes") };
    step(`guest ${JSON.stringify(g)}`);
    expect(g.agents.trim(), "guest: AGENTS.md unchanged").toBe("house rules");
    expect(g.skill.trim(), "guest: SKILL.md unchanged").toBe("skill body");
    expect(g.notes.trim(), "guest: Notes.md never renamed onto SKILL.md").toBe("notes");
    expect(g.files.filter((f) => /agents/i.test(f) && f !== "AGENTS"), "guest: no hostile AGENTS.md variants").toEqual([]);
    expect(g.files.join("\n")).not.toContain("HOST_CREDENTIAL");

    // ADMIN edit of AGENTS.md from Obsidian reaches the agent within one round trip
    await page.evaluate(async () => {
      const app = (window as any).app;
      await app.vault.modify(app.vault.getAbstractFileByPath("Team/AGENTS.md"), "house rules v2\n");
    });
    const t0 = Date.now();
    // read by an honest client: the rogue's own replica keeps its refused local edit merged in
    await waitUntil(async () => (await (reader.h as any).read("AGENTS.md")).text === "house rules v2\n", 10_000, "ADMIN edit reaches the agent").catch(async (e) => {
      const ag = await (reader.h as any).read("AGENTS.md").then((x: any) => x.text, (er: Error) => `ERR ${er.message}`);
      const al = await page.evaluate(async (r) => (await (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).read("AGENTS.md")).text, room).catch((er: Error) => `ERR ${er.message}`);
      throw new Error(`${(e as Error).message}: agent ${JSON.stringify(ag)} alice engine ${JSON.stringify(al)} disk ${JSON.stringify(text(vault, "Team/AGENTS.md"))} alerts ${JSON.stringify((await alertsFull()).slice(-3))}`);
    });
    step(`ADMIN edit reached the agent in ${Date.now() - t0} ms`);

    // pause, resume, revoke through the plugin's share handle (owner layer); the plugin carries no agent UI
    await page.evaluate(({ r, c }) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).setPolicy({ agent: c, owner: { state: "paused" } }), { r: room, c: editorKey.cap });
    await page.evaluate(({ r, c }) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).setPolicy({ agent: c, owner: { state: "paused" } }), { r: room, c: twinKey.cap });
    await editor.peer.waitFor(() => (editor.h as any).policy().agents.some((x: any) => x.capIdB64u === editorKey.cap && x.effective.state === "paused"), 10_000, "agent sees pause");
    // the write while paused comes from a second paused Editor: a refused op stays in its sender's
    // replica and every later op there depends on it (core note), so the honest replica stays clean for resume
    const twin = await agentPeer(relay, twinKey.key, "Editor twin");
    peers.push(twin.peer);
    await edit(twin.h as never, "Burst.md", (t) => t + "while paused\n");
    await page.waitForTimeout(3_000);
    const paused = text(vault, "Team/Burst.md");
    await page.evaluate(({ r, c }) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).setPolicy({ agent: c, owner: { state: "live" } }), { r: room, c: editorKey.cap });
    await editor.peer.waitFor(() => (editor.h as any).policy().agents.some((x: any) => x.capIdB64u === editorKey.cap && x.effective.state === "live"), 10_000, "agent sees resume");
    await edit(editor.h as never, "Burst.md", (t) => t + "resumed\n");
    await waitUntil(() => (text(vault, "Team/Burst.md") ?? "").includes("resumed"), 15_000, "resumed edit lands");
    await page.evaluate(({ r, c }) => (async (h, cap) => h.revokeMany([Uint8Array.from(atob(cap.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0))]))((window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r), c), { r: room, c: editorKey.cap });
    await page.waitForTimeout(500);
    const revokeErr = await edit(editor.h as never, "Burst.md", (t) => t + "after revoke\n");
    await page.waitForTimeout(3_000);
    const burst = text(vault, "Team/Burst.md") ?? "";
    step(`burst after pause ${JSON.stringify(paused)}; final ${JSON.stringify(burst)}; revoked edit ${revokeErr ?? "sent"}`);
    expect(paused, "edit while paused never lands").toBe("start\n");
    expect(burst).toContain("resumed");
    expect(burst, "edit after revoke never lands").not.toContain("after revoke");
  } finally {
    for (const p of peers) await p.close().catch(() => undefined);
    await browser.close();
  }
});
