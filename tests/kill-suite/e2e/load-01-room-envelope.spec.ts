// LOAD-01 e2e half (UNIFIED-SPEC 5.6, 6.4, D21): one folder share, Alice in Obsidian with the hot doc open in
// Live Preview, headless people typing 3 op/s with presence at 10 Hz, sponsors (direct WRITE members by invite)
// minting agent keys with makeAgentKey, each agent its own engine process (fixtures/agent-proc.mjs) across the
// share's docs, one per sponsor on the doc Alice has open. Pass: Alice's p95 frame within one 60 Hz frame;
// 0 people's ops lost or refused; a sponsor's 17th agent socket gets ERROR 12; relay VmHWM <= 384 MiB. The relay
// half (relay/tests/load_01.rs) owns OP_DELTA to OP_ACK p99 <= 25 ms; here people's end-to-end delivery is
// measured and reported. LOAD01_AGENT_OPS is each agent's rate (default 13.5: 20 x 13.5 = 270 op/s at full
// size, the room budget less the people's 30 op/s reserve). Mutant row: noRenderCoalescing.
import { test, expect } from "./fixtures/test";
import type { Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import * as C from "@obsidian-mp/core/crypto";
import { memoryKeyPort } from "../../../packages/plugin/src/shared/net";
import { type ObsidianHandle, type VaultSpec, openFile } from "./fixtures/obsidian";
import { startRelay, type RelayHandle } from "./fixtures/relay";
import { NodePeer, TextEditor, apply } from "./fixtures/peer";
import { startSwarm } from "./fixtures/swarm";

// Two named sizes (packages/plugin/DESIGN-P3.md, LOAD-01). LOAD01_PROFILE=envelope is the 6.4 scenario less what one
// Obsidian fixture cannot host (1 Obsidian person, not 3): 600 s, 9 headless people, 5 sponsors x 4 agents at 13.5 op/s
// over 40 docs. The default `smoke` is what hearth can run today: every engine judges each agent entry against a full
// fork of the doc (core doc/inspect.ts scratchJudge), so at 54 agent op/s four engines in one Node worker saturate its
// event loop and grow about 30 MB/s toward Loro's 4 GiB wasm ceiling (2026-11-30). The profile is in the test title,
// so a smoke pass never reads as an envelope pass. Each LOAD01_* variable still overrides its field.
const PROFILE = process.env.LOAD01_PROFILE === "envelope" ? "envelope" : "smoke";
const SIZE = PROFILE === "envelope"
  ? { secs: 600, people: 9, ops: 13.5, sponsors: 5, per: 4, docs: 40 }
  : { secs: 20, people: 1, ops: 5, sponsors: 1, per: 2, docs: 10 };
const SECS = Number(process.env.LOAD01_SECS ?? SIZE.secs);
const NODE_PEOPLE = Number(process.env.LOAD01_NODE_PEOPLE ?? SIZE.people);
const AGENT_OPS = Number(process.env.LOAD01_AGENT_OPS ?? SIZE.ops);
const SPONSORS = Number(process.env.LOAD01_SPONSORS ?? SIZE.sponsors);
const PER_SPONSOR = Number(process.env.LOAD01_PER_SPONSOR ?? SIZE.per);
const DOCS = Number(process.env.LOAD01_DOCS ?? SIZE.docs);
const AGENTS = SPONSORS * PER_SPONSOR;
const HOT = "Doc-00.md";
// Spec 6.4 "p95 frame <= 16 ms" read as: the p95 rAF interval is one vsync, not a dropped frame. rAF intervals sit on
// the 16.67 ms vsync with about 0.1 ms jitter (idle baseline here 16.70 ms), so a literal 16 ms never passes; a dropped
// frame reads 33.3 ms. Under 1.5 vsyncs is one frame.
const FRAME_MS = 16.67 * 1.5;
const step = (s: string) => console.log(`[load-01 ${new Date().toISOString().slice(11, 19)}] ${s}`);

function docText(i: number): string {
  const lines = [`# Doc ${i}`, ""];
  for (let l = 3; l <= 80; l++) lines.push(`Line ${l} of doc ${i}, with words to edit.`);
  return lines.join("\n") + "\n";
}

function linePos(text: string, line: number): number {
  let pos = 0;
  for (let i = 1; i < line; i++) pos = text.indexOf("\n", pos) + 1;
  return pos;
}

let lastLong: number[] = [];
async function frames(page: Page, on: boolean): Promise<number[]> {
  if (on) {
    await page.evaluate(() => {
      const w = window as any;
      w.__frames = [];
      w.__stopFrames = false;
      // long tasks (> 50 ms on Alice's main thread) beside the frame list: dropped frames with no long task point
      // at CPU outside this thread (compositor, other processes), not at the plugin's work
      w.__long = [];
      w.__longObs?.disconnect();
      try {
        w.__longObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__long.push(e.duration); });
        w.__longObs.observe({ type: "longtask" });
      } catch { /* longtask unsupported */ }
      let last = performance.now();
      const tick = (t: number) => {
        w.__frames.push(t - last);
        last = t;
        if (w.__frames.length < 200000 && !w.__stopFrames) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return [];
  }
  await page.evaluate(() => ((window as any).__stopFrames = true));
  const r = await page.evaluate(() => { const w = window as any; w.__longObs?.disconnect(); return { f: w.__frames.slice(5) as number[], l: (w.__long ?? []) as number[] }; });
  lastLong = r.l;
  return r.f;
}

const p = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : NaN;
};

function vmHwmMiB(pid: number | undefined): number {
  if (!pid) return NaN;
  const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
  return m ? Number(m[1]) / 1024 : NaN;
}

interface Run {
  idleP95: number;
  p95: number;
  frames: number;
  lost: string[];
  refused: string[];
  e2eP99: number;
  e2eP50: number;
  hwm: number;
  agentOps: number;
  peopleOps: number;
  err12: boolean;
}

async function envelope(obsidian: (s: VaultSpec) => Promise<ObsidianHandle>, relay: RelayHandle, secs: number, mutantFlags?: Record<string, boolean>): Promise<Run> {
  const files: Record<string, string> = {};
  for (let i = 0; i < DOCS; i++) files[`Team/Doc-${String(i).padStart(2, "0")}.md`] = docText(i);
  const ob = await obsidian({ name: "load01", files, pluginData: { relayUrl: relay.httpUrl, displayName: "Alice", initials: "AL", shares: [] } });
  const { page } = ob;
  await ob.setViewport(1200, 800, 1);
  if (mutantFlags) await page.evaluate((m) => ((window as any).__obmpMutant = m), mutantFlags);
  await openFile(page, `Team/${HOT}`);
  const room: string = await page.evaluate(async () => {
    const app = (window as any).app;
    const { handle } = await app.plugins.plugins["multiplayer"].ctrl.shareFile(app.vault.getAbstractFileByPath("Team"));
    return handle.roomIdB64u as string;
  });
  await page.waitForFunction((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.roomState(r) === "live", room, { timeout: 30_000 });
  const newLink = () => page.evaluate((r) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).makeLink(3) as Promise<string>, room);
  // a direct WRITE member: own device keys, invited by Alice (only these and the admin mint agent keys, 2.1)
  const member = async (name: string, initials?: string): Promise<{ peer: NodePeer; invite: string }> => {
    const sign = new Uint8Array(randomBytes(32));
    const kx = new Uint8Array(randomBytes(32));
    const keys = memoryKeyPort();
    await keys.set("device:sign", sign);
    await keys.set("device:kx", kx);
    const invite = await page.evaluate(
      ({ r, k, s }) => (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r).invite(new Uint8Array(k), new Uint8Array(s), 3) as Promise<string>,
      { r: room, k: [...C.xPub(kx)], s: [...C.edPub(sign)] },
    );
    return { peer: new NodePeer({ name, relay: relay.wsUrl, initials, keys }), invite };
  };

  const peers: NodePeer[] = [];
  let swarm: Awaited<ReturnType<typeof startSwarm>> | null = null;
  try {
    // sponsors: direct WRITE members that mint 4 agent keys each
    const sponsors = [];
    for (let s = 0; s < SPONSORS; s++) {
      const { peer: sp, invite } = await member(`Sponsor ${s}`);
      peers.push(sp);
      const h = await sp.engine.mountShare(invite, "");
      await sp.waitFor(() => h.files().length >= DOCS, 30_000, `sponsor ${s} files`);
      sponsors.push(h);
    }
    const keys: string[] = [];
    const paths: string[] = [];
    for (let s = 0; s < SPONSORS; s++) {
      for (let k = 0; k < PER_SPONSOR; k++) {
        const i = s * PER_SPONSOR + k;
        keys.push((await sponsors[s].makeAgentKey({ name: `Agent ${s}.${k}`, slug: `s${s}-a${k}`, role: 3, expiresInS: 3600 })).key);
        // agents 0, 4, 8, 12, 16 (one per sponsor) on the hot doc, the rest spread over 15 more docs
        paths.push(k === 0 ? HOT : `Doc-${String(1 + ((i * 7) % (DOCS - 1))).padStart(2, "0")}.md`);
      }
    }
    step(`${keys.length} agent keys minted by ${SPONSORS} sponsors`);

    swarm = await startSwarm({ relay: relay.wsUrl, links: keys, paths, lines: [10, 75], opsPerS: AGENT_OPS, minLen: 500, presenceHz: 2 });
    step(`${keys.length} agent processes bound (${AGENT_OPS} op/s each)`);

    // sponsor 0 holds 4 swarm agents; 12 more reach 16 live agent sockets, the 17th is ERROR 12. The 12 close before the load.
    const extra: NodePeer[] = [];
    let err12 = false;
    const idle = 16 - PER_SPONSOR;
    for (let i = 0; i <= idle; i++) {
      const key = (await sponsors[0].makeAgentKey({ name: `Idle ${i}`, slug: `idle-${i}`, role: 3, expiresInS: 3600 })).key;
      const ag = new NodePeer({ name: `idle-${i}`, relay: relay.wsUrl, agent: `Idle ${i}` });
      extra.push(ag);
      if (i < idle) {
        const h = await ag.engine.mountShare(key, "");
        await ag.waitFor(() => h.state === "live", 30_000, `idle ${i} live`);
        continue;
      }
      void ag.engine.mountShare(key, "").catch(() => undefined);
      try {
        await ag.waitFor(() => ag.events.some((e) => e.type === "alert" && e.alert.code === "RELAY_ERROR_12"), 20_000, "ERROR 12");
        err12 = true;
      } catch {
        err12 = false;
      }
    }
    for (const ag of extra) await ag.close().catch(() => undefined);
    // sponsors are done once their keys exist (agents need no sponsor online); each in-process engine judges every
    // agent entry with a full doc fork (core scratchJudge), so idle ones only cost the worker CPU and wasm memory
    for (const sp of peers.splice(0)) await sp.close().catch(() => undefined);

    // people: headless members typing 3 op/s with presence at 10 Hz, 3 of them on the hot doc
    const people: Array<{ peer: NodePeer; ed: TextEditor; path: string }> = [];
    for (let i = 0; i < NODE_PEOPLE; i++) {
      const pe = new NodePeer({ name: `Person ${i}`, relay: relay.wsUrl, initials: `P${i}` });
      peers.push(pe);
      const h = await pe.engine.mountShare(await newLink(), "");
      const path = i < 3 ? HOT : `Doc-${String(1 + (i % (DOCS - 1))).padStart(2, "0")}.md`;
      await pe.waitFor(() => h.files().includes(path), 30_000, `person ${i} files`);
      const ed = await pe.bindText(h, path);
      await pe.waitFor(() => ed.text().length > 500, 30_000, `person ${i} text`);
      people.push({ peer: pe, ed, path });
    }
    // watcher: one more member that times every person's token on arrival
    const watcher = new NodePeer({ name: "Watcher", relay: relay.wsUrl });
    peers.push(watcher);
    const wh = await watcher.engine.mountShare(await newLink(), "");
    await watcher.waitFor(() => wh.files().length >= DOCS, 30_000, "watcher files");
    const sent = new Map<string, number>();
    const seen = new Map<string, number>();
    for (const path of new Set(people.map((x) => x.path))) {
      const ed = new TextEditor();
      ed.applyRemote = function (d) {
        const t = performance.now();
        for (const c of d) for (const m of c.insert.matchAll(/P\d+n\d+;/g)) if (!seen.has(m[0])) seen.set(m[0], t);
        this.doc = apply(this.doc, d);
      };
      ed.bound = await wh.bind(path, ed);
    }
    step(`${NODE_PEOPLE} people and the watcher bound`);

    // Alice's caret mid-doc, frames measured while everything runs
    await page.evaluate(() => {
      const view = (window as any).app.workspace.activeEditor.editor.cm;
      view.dispatch({ selection: { anchor: view.state.doc.line(40).to } });
    });
    // idle baseline: the same view with nothing arriving, so the report separates this box's frame cadence from the load
    await frames(page, true);
    await page.waitForTimeout(5_000);
    const idleP95 = p(await frames(page, false), 0.95);
    swarm.go();
    await frames(page, true);
    // LOAD01_PROFILE=1: a CPU profile of Alice's renderer over the load, top self time to stdout
    const profiling = !!process.env.LOAD01_PROFILE;
    if (profiling) {
      await ob.cdp.send("Profiler.enable");
      await ob.cdp.send("Profiler.setSamplingInterval", { interval: 200 });
      await ob.cdp.send("Profiler.start");
    }
    let n = 0;
    const timers = people.map((x, i) =>
      setInterval(() => {
        const tok = `P${i}n${n++};`;
        const pos = linePos(x.ed.text(), 5 + (i % 3) * 20);
        sent.set(tok, performance.now());
        x.ed.edit(pos, pos, tok);
      }, 1000 / 3),
    );
    const pres = people.map((x, i) => setInterval(() => x.ed.presence(linePos(x.ed.text(), 5 + (i % 3) * 20)), 100));
    await page.waitForTimeout(secs * 1000);
    for (const t of [...timers, ...pres]) clearInterval(t);
    if (profiling) {
      const { profile } = (await ob.cdp.send("Profiler.stop")) as { profile: { nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number } }>; samples: number[]; timeDeltas: number[] } };
      const self = new Map<number, number>();
      profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
      const byFn = new Map<string, number>();
      for (const n of profile.nodes) {
        const k = `${n.callFrame.functionName || "(anon)"} ${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber}`;
        byFn.set(k, (byFn.get(k) ?? 0) + (self.get(n.id) ?? 0));
      }
      const total = [...byFn.values()].reduce((a, b) => a + b, 0);
      for (const [k, v] of [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) step(`prof ${((100 * v) / total).toFixed(1)}% ${(v / 1000).toFixed(0)} ms ${k}`);
    }
    const agentTokens = await swarm.stop();
    const fr = await frames(page, false);
    const dropped = fr.filter((x) => x > FRAME_MS).length;
    step(`load done: ${sent.size} people ops, ${agentTokens.flat().length} agent ops, ${fr.length} frames, ${dropped} past one frame; ${lastLong.length} long tasks (sum ${lastLong.reduce((a, b) => a + b, 0).toFixed(0)} ms, max ${Math.max(0, ...lastLong).toFixed(0)} ms)`);

    // delivery: every person's token reaches the watcher and Alice's engine
    const lostNow = () => [...sent.keys()].filter((t) => !seen.has(t));
    const end = Date.now() + 20_000;
    while (lostNow().length && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
    const aliceText: string = await page.evaluate(
      async ({ r, ps }) => {
        const h = (window as any).app.plugins.plugins["multiplayer"].ctrl.handle(r);
        const out: string[] = [];
        for (const path of ps) out.push((await h.read(path)).text);
        return out.join("\n");
      },
      { r: room, ps: [...new Set(people.map((x) => x.path))] },
    );
    const lost = [...lostNow(), ...[...sent.keys()].filter((t) => !aliceText.includes(t))];
    const refused = people.flatMap((x) => x.peer.events.filter((e) => e.type === "alert" && /^RELAY_ERROR_/.test(e.alert.code)).map((e) => (e as any).alert.code as string));
    const lat = [...sent.entries()].filter(([t]) => seen.has(t)).map(([t, at]) => seen.get(t)! - at);
    return {
      idleP95,
      p95: p(fr, 0.95),
      frames: fr.length,
      lost: [...new Set(lost)],
      refused,
      e2eP99: p(lat, 0.99),
      e2eP50: p(lat, 0.5),
      hwm: vmHwmMiB(relay.pid),
      agentOps: agentTokens.flat().length,
      peopleOps: sent.size,
      err12,
    };
  } finally {
    await swarm?.close();
    for (const x of peers) await x.close().catch(() => undefined);
    await ob.close?.();
  }
}

let relay: RelayHandle;
test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  relay = await startRelay("http://127.0.0.1:1");
});
test.afterAll(async () => relay?.close());

test(`@obsidian LOAD-01 [${PROFILE}: ${NODE_PEOPLE + 1} people, ${AGENTS} agents x ${AGENT_OPS} op/s, ${DOCS} docs, ${SECS} s]: people and sponsored agents in one share; Alice's p95 frame within one frame, 0 people's ops lost or refused, 17th agent socket ERROR 12, relay VmHWM <= 384 MiB`, async ({ obsidian }) => {
  test.setTimeout(SECS * 1000 + 300_000);
  const r = await envelope(obsidian, relay, SECS);
  const note = `p95 ${r.p95.toFixed(2)} ms over ${r.frames} frames (idle ${r.idleP95.toFixed(2)} ms); people ${r.peopleOps} ops, e2e p50 ${r.e2eP50.toFixed(1)} ms p99 ${r.e2eP99.toFixed(1)} ms; agents ${r.agentOps} ops; relay VmHWM ${r.hwm.toFixed(1)} MiB`;
  step(note);
  test.info().annotations.push({ type: "load-01", description: note });
  expect.soft(r.err12, "a sponsor's 17th agent socket gets ERROR 12").toBe(true);
  expect.soft(r.lost, "people's ops lost").toEqual([]);
  expect.soft(r.refused, "people's ops refused by the relay").toEqual([]);
  expect.soft(r.hwm, "relay VmHWM MiB").toBeLessThanOrEqual(384);
  expect.soft(r.agentOps, "agents wrote").toBeGreaterThan(SECS * AGENT_OPS * AGENTS * 0.5);
  expect(r.p95, note).toBeLessThanOrEqual(FRAME_MS);
});

test("@obsidian LOAD-01 mutant noRenderCoalescing is caught (Alice's p95 frame past one frame)", async ({ obsidian }) => {
  test.setTimeout(Math.min(SECS, 30) * 1000 + 300_000);
  const r = await envelope(obsidian, relay, Math.min(SECS, 30), { noRenderCoalescing: true });
  step(`mutant p95 ${r.p95.toFixed(2)} ms over ${r.frames} frames (idle ${r.idleP95.toFixed(2)} ms)`);
  expect(r.p95, "noRenderCoalescing must push p95 past one frame").toBeGreaterThan(FRAME_MS);
});
