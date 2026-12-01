// R9 / plain 10 (BUILD-1 design-gate 04:03, worker/host.ts bind, worker/client.ts recycle).
// R9: a rebind after a Worker recycle awaited the engine's first SYNC_DONE. Recycled while offline, the bind never
// finished: every edit typed in the bound editor queued in memory (pendingBinds), never reached Loro or the store,
// and was lost if the app closed before the relay came back. Pass: offline, the rebind runs on the stored state, a
// typed edit is in the Worker's doc within 2 s, and it reaches the other side once back online.
// plain 10: recycle() had no lock and the "recycle" handler did not check the generation. Guard: three recycles at
// once start exactly one new Worker and the editor stays bound.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, makeWorkerPeer, MemEditor } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

const type = (ed: MemEditor, b: BoundDoc, from: number, to: number, insert: string) => {
  const tr = [{ from, to, insert }]; ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(to); b.local(tr);
};
type Ctl = { recycle(): Promise<void>; generation: number };

async function setup(seed: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, seed);
  const b = makeWorkerPeer(relay, clock, seed + 1, { name: "Bea" });
  const sa = await a.engine.createShare("n/x.md", "note"); await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/x.md", ea);
  type(ea, ba, 0, 0, "hello world"); await clock.advance(500);
  const sb = await b.engine.mountShare(await sa.makeLink(3), "m/x.md"); await clock.advance(1000);
  const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("m/x.md", eb); await clock.advance(300);
  expect(eb.text()).toBe("hello world");
  return { clock, relay, a, b, sa, sb, ea, ba, eb, bb, ctl: b.engine as unknown as Ctl };
}

describe("Worker recycle (R9, plain 10)", () => {
  it("R9: recycled while offline, the editor rebinds on the stored state and its edits commit", async () => {
    const { clock, b, sb, ea, eb, bb, ctl } = await setup(71);
    b.transport.offline = true; for (const s of [...b.transport.sockets]) s.close(1006);
    await clock.advance(500);
    const r = ctl.recycle(); await clock.advance(500); await r;
    type(eb, bb, eb.doc.length, eb.doc.length, " offline"); await clock.advance(2000);
    expect((await sb.read("m/x.md")).text).toBe("hello world offline");
    b.transport.offline = false; await b.engine.resume(); await clock.advance(30000);
    expect(ea.text()).toBe("hello world offline");
  });
  it("plain 10: three recycles at once start one new Worker; the editor stays bound", async () => {
    const { clock, ea, ba, eb, ctl } = await setup(81);
    const g0 = ctl.generation;
    const all = Promise.all([ctl.recycle(), ctl.recycle(), ctl.recycle()]); await clock.advance(500); await all;
    expect(ctl.generation).toBe(g0 + 1);
    type(ea, ba, 0, 0, "1 "); await clock.advance(500);
    expect(eb.text()).toBe("1 hello world");
  });
});
