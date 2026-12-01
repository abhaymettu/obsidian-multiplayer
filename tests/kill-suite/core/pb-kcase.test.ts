// PB build gate (UNIFIED-SPEC 2.5.1, 7 P1 "First: PB K-case"): the engine Worker reads every remote entry's span peers
// and commit messages in a scratch import of the accepted state, before the entry commits. Live path (one entry) and
// catch-up path (one batch per doc) both. No fallback branch: if this is red, PB is redesigned before P1 continues.
import { describe, expect, it } from "vitest";
import { createWorkerEngine, memWorker, serveEngine } from "@obsidian-mp/core/worker";
import { FakeClock, MemEditor, MemKeys, MemRelay, MemStore, MemTransport, SeededRng, makePeer } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

type Seen = { docIdHex: string; capIdB64u?: string; spans: Array<{ peer: bigint; from: number; to: number }>; changes: Array<{ peer: bigint; counter: number; len: number; message?: string }> | null; headHad: boolean };

function workerPeer(relay: MemRelay, clock: FakeClock, seed: number, seen: Seen[]) {
  const spawn = () => memWorker((ep) => serveEngine(ep, { random: new SeededRng(seed * 31 + 1), internals: { onScratch: (r) => seen.push({ docIdHex: r.docIdHex, capIdB64u: r.capIdB64u, spans: r.scratch.spans, changes: r.scratch.changes, headHad: r.headHad }) } }));
  return createWorkerEngine({ spawn, transport: new MemTransport(relay), keys: new MemKeys(), store: new MemStore(), clock, random: new SeededRng(seed), platform: "node", relayUrl: "ws://relay", deviceName: `Peer ${seed}` });
}
const type = (ed: MemEditor, b: BoundDoc, at: number, s: string) => { ed.doc = ed.doc.slice(0, at) + s + ed.doc.slice(at); b.local([{ from: at, to: at, insert: s }]); };
const IDX = "0".repeat(32);

describe("PB K-case: scratch import reads span peers and commit messages before commit (2.5.1 build gate)", () => {
  it("live entries: peers and messages read from the fork while the accepted doc does not hold them yet", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 71);
    const sa = await a.engine.createShare("n/x.md", "note"); await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/x.md", ea);
    type(ea, ba, 0, "hello"); await clock.advance(500);
    const seen: Seen[] = [];
    const b = workerPeer(relay, clock, 72, seen);
    const sb = await b.mountShare(await sa.makeLink(3), "m/x.md"); await clock.advance(1000);
    const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/x.md", eb); await clock.advance(200);
    expect(eb.text()).toBe("hello");
    seen.length = 0;

    // a bound (stable peer) edit: one span, no message
    type(ea, ba, 5, " world"); await clock.advance(300);
    const docHex = seen.find((s) => s.docIdHex !== IDX)?.docIdHex;
    expect(docHex).toBeDefined();
    const live1 = seen.filter((s) => s.docIdHex === docHex);
    expect(live1.length).toBeGreaterThan(0);
    for (const s of live1) {
      expect(s.headHad).toBe(false);                  // read before the accepted doc held the change
      expect(s.changes).not.toBeNull();
      expect(s.spans.length).toBe(1);
      expect(s.changes!.reduce((n, c) => n + c.len, 0)).toBe(s.spans[0]!.to - s.spans[0]!.from);
      expect(s.changes!.every((c) => c.message === undefined)).toBe(true);
    }
    const stable = live1[0]!.spans[0]!.peer;
    expect(eb.text()).toBe("hello world");            // committed after the reading

    // an agent edit on a different peer with a commit message
    seen.length = 0;
    const r = await sa.read("n/x.md");
    await sa.agentEdit("n/x.md", r.version, { splices: [{ pos: 0, del: 0, insert: ">" }] }, "direct"); await clock.advance(300);
    const live2 = seen.filter((s) => s.docIdHex === docHex);
    const msgs = live2.flatMap((s) => s.changes ?? []).filter((c) => c.peer !== stable);
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs.every((c) => c.message === JSON.stringify({ kind: "agent", mode: "direct" }))).toBe(true);
    expect(live2.every((s) => !s.headHad)).toBe(true);
    expect(eb.text()).toBe(">hello world");
  });

  it("catch-up batch: each entry read in sequence order against the accepted state plus the entries before it", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 73);
    const sa = await a.engine.createShare("f", "folder"); await clock.advance(100);
    for (let i = 0; i < 4; i++) { await sa.agentEdit(`n${i}.md`, [], { newText: `note ${i}` }, "direct"); await clock.advance(100); }
    const seen: Seen[] = [];
    const b = workerPeer(relay, clock, 74, seen);
    await b.mountShare(await sa.makeLink(3), "g"); await clock.advance(1500);
    const idx = seen.filter((s) => s.docIdHex === IDX);
    expect(idx.length).toBeGreaterThan(1);           // the index entries of the catch-up, one reading each
    expect(idx.every((s) => s.changes !== null && !s.headHad)).toBe(true);
    for (const s of idx) expect(s.changes!.reduce((n, c) => n + c.len, 0)).toBe(s.spans.reduce((n, sp) => n + sp.to - sp.from, 0));
  });
});
