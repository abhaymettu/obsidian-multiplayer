// SPEC 4.3: the engine behind the Worker protocol (in-thread Worker, fake clock).
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, makeWorkerPeer, MemEditor, SeededRng } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

const type = (ed: MemEditor, b: BoundDoc, from: number, to: number, insert: string) => {
  const tr = [{ from, to, insert }]; ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(to); b.local(tr);
};

async function setup() {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, 61);
  const b = makeWorkerPeer(relay, clock, 62, { name: "Bea" });
  const sa = await a.engine.createShare("n/x.md", "note"); await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/x.md", ea);
  type(ea, ba, 0, 0, "hello world"); await clock.advance(500);
  expect(b.ctl.spawned()).toBe(0);                 // nothing starts before a share needs it (4.3 item 1, design C28)
  const sb = await b.engine.mountShare(await sa.makeLink(3), "m/x.md"); await clock.advance(1000);
  const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("m/x.md", eb); await clock.advance(100);
  return { clock, relay, a, b, sa, sb, ea, ba, eb, bb };
}

describe("engine Worker (4.3)", () => {
  it("binds, syncs both ways and serves the sync getters from the Worker", async () => {
    const { clock, b, sa, sb, ea, ba, eb, bb } = await setup();
    expect(b.ctl.spawned()).toBe(1);
    expect(eb.text()).toBe("hello world");
    type(eb, bb, 5, 5, ","); await clock.advance(300);
    expect(ea.text()).toBe("hello, world");
    type(ea, ba, 12, 12, "!"); await clock.advance(300);
    expect(eb.text()).toBe("hello, world!");
    expect(sb.state).toBe("live"); expect(sb.role).toBe(3);
    expect(sb.files()).toEqual(["x.md"]);
    expect(sb.safetyFingerprint()).toBe(sa.safetyFingerprint());
    // the words change per op, so the seq they were read at crosses the worker with them (PKT-2 SAS seq)
    expect(sb.safetySeq()).toBe(sa.safetySeq()); expect(BigInt(sa.safetySeq())).toBeGreaterThan(0n);
    expect(b.engine.shares().map((s) => s.roomIdB64u)).toEqual([sa.roomIdB64u]);
    expect(b.alerts()).toEqual([]);
  });

  it("undo through the Worker reaches the editor", async () => {
    const { clock, ea, eb, bb } = await setup();
    type(eb, bb, 11, 11, " again"); await clock.advance(1000);
    expect(ea.text()).toBe("hello world again");
    expect(bb.undo()).toBe(true); await clock.advance(300);
    expect(eb.text()).toBe("hello world");
    expect(ea.text()).toBe("hello world");
  });

  it.each((process.env.OBMP_CROSS_SEEDS ?? "5,6,7").split(",").map(Number))("edits that cross remote batches in flight: editor, doc and the other side agree (600 random interleavings, seed %i)", async (seed) => {
    const { clock, a, sa, sb, ea, ba, eb, bb } = await setup();
    const rng = new SeededRng(seed); const r = (n: number) => { const b = new Uint8Array(4); rng.fill(b); return new DataView(b.buffer).getUint32(0) % n; };
    const words = ["a", "bb", "ccc", "é", "\u{1F600}", " "];
    for (let i = 0; i < 600; i++) {
      const [ed, bd] = r(2) ? [ea, ba] : [eb, bb];
      const len = ed.doc.length;
      let from = r(len + 1); if (from > 0 && from < len && /[\uDC00-\uDFFF]/.test(ed.doc[from]!)) from--;
      let to = r(3) === 0 ? Math.min(len, from + r(4)) : from; if (to < len && to > 0 && /[\uDC00-\uDFFF]/.test(ed.doc[to]!)) to++;
      type(ed, bd, from, to, r(4) === 0 ? "" : words[r(words.length)]!);
      // stop at a random microtask depth, so remote batches are in flight when the next edit is typed
      const k = r(6);
      if (k === 0) await clock.advance(0); else if (k === 1) await clock.advance(20); else for (let j = r(40); j > 0; j--) await Promise.resolve();
    }
    await clock.advance(3000);
    const ta = (await sa.read("n/x.md")).text, tb = (await sb.read("m/x.md")).text;
    expect(tb).toBe(ta);
    expect(ea.text()).toBe(ta);
    expect(eb.text()).toBe(tb);
    expect(a.alerts()).toEqual([]);
  });

  it("decode watchdog: a first hang past 300 ms is a retry: the Worker respawns, the op imports, no alert", async () => {
    const { clock, b, sb, ea, ba, eb } = await setup();
    b.ctl.hangNext = 1;
    type(ea, ba, 0, 0, "SLOW "); await clock.advance(50);
    expect(b.ctl.spawned()).toBe(1);
    await clock.advance(2000);
    expect(b.ctl.spawned()).toBe(2);
    expect(eb.text()).toBe("SLOW hello world");
    expect((await sb.read("m/x.md")).text).toBe("SLOW hello world");
    expect(await b.store.get("quarantine", sb.roomIdB64u)).toBeNull();
    expect(b.alerts()).toEqual([]);
  });

  it("decode watchdog: an op that hangs past 300 ms in two Worker generations is quarantined, the Worker respawns", async () => {
    const { clock, b, sb, ea, ba, eb, bb } = await setup();
    b.ctl.hangNext = 2;
    type(ea, ba, 0, 0, "POISON "); await clock.advance(50);
    expect(b.ctl.spawned()).toBe(1);
    await clock.advance(2000);
    expect(b.ctl.spawned()).toBe(3);
    const al = b.events.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string; capIdB64u?: string } }).alert);
    expect(al.map((x) => x.code)).toEqual(["ERR_DECODE_QUARANTINED"]);
    expect(al[0]!.capIdB64u).toBeTruthy();
    expect((await b.store.get("quarantine", sb.roomIdB64u))!.length).toBe(32);
    await clock.advance(2000);
    // the quarantined op is never re-applied (ops that causally follow it stay pending in Loro); the respawned
    // Worker syncs, and the rebound editor keeps working in both directions
    expect((await sb.read("m/x.md")).text).toBe("hello world");
    expect(eb.text()).toBe("hello world");
    expect(sb.state).toBe("live");
    type(eb, bb, 11, 11, "!"); await clock.advance(500);
    expect(ea.text()).toBe("POISON hello world!");
    expect(eb.text()).toBe((await sb.read("m/x.md")).text);
    expect(b.alerts()).toEqual(["ERR_DECODE_QUARANTINED"]);
  });

  it("restart: a new Worker engine restores the share on resume(); recycle keeps the editor bound", async () => {
    const { clock, relay, b, sb, ea, ba, eb, bb } = await setup();
    const r0 = (b.engine as unknown as { generation: number }).generation;
    await (b.engine as unknown as { recycle(): Promise<void> }).recycle(); await clock.advance(500);
    expect((b.engine as unknown as { generation: number }).generation).toBe(r0 + 1);
    type(ea, ba, 0, 0, "1 "); await clock.advance(500);
    expect(eb.text()).toBe("1 hello world");
    type(eb, bb, eb.doc.length, eb.doc.length, " 2"); await clock.advance(500);
    expect(ea.text()).toBe("1 hello world 2");
    await b.engine.dispose();
    const b2 = makeWorkerPeer(relay, clock, 63, { keys: b.keys, store: b.store, name: "Bea" });
    await b2.engine.resume(); await clock.advance(500);
    expect(b2.engine.shares().map((s) => s.roomIdB64u)).toEqual([sb.roomIdB64u]);
    expect((await b2.engine.shares()[0]!.read("m/x.md")).text).toBe("1 hello world 2");
  });
});
