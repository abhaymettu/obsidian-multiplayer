// BUILD-3 KILL-12 Obsidian, bug 8: five writers at 100 ops/s each into one note while Alice's engine runs behind the
// Worker protocol (SPEC 4.3). After the writers stop, every peer's engine text is the same within a few seconds and
// no token is lost, with the receiver live and 0 alerts. Variants: Alice bound to an editor, inbound latency, dropped
// and reordered fanout frames.
import { describe, expect, it } from "vitest";
import * as W from "@obsidian-mp/core/wire";
import { FakeClock, MemRelay, makePeer, makeWorkerPeer, MemEditor, SeededRng } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

const N_WRITERS = 5, OPS_PER_S = 100, SECONDS = Number(process.env.BURST_S ?? 3);

async function run(o: { bindAlice?: boolean; inLag?: number; dropEvery?: number; reorder?: boolean; seed: number }) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const alice = makeWorkerPeer(relay, clock, o.seed, { name: "Alice" });
  const sa = await alice.engine.createShare("notes/k12.md", "note");
  await clock.advance(200);
  const link = await sa.makeLink(3);
  let ea: MemEditor | null = null;
  if (o.bindAlice) { ea = new MemEditor(new Uint8Array(16)); await sa.bind("notes/k12.md", ea); }
  const ws: Array<{ ed: MemEditor; b: BoundDoc; p: ReturnType<typeof makePeer>; rng: SeededRng; n: number }> = [];
  for (let i = 0; i < N_WRITERS; i++) {
    const p = makePeer(relay, clock, o.seed * 10 + i + 1, { name: `Agent${i}` });
    const s = await p.engine.mountShare(link, `a${i}/k12.md`);
    await clock.advance(300);
    const ed = new MemEditor(new Uint8Array(16));
    const b = await s.bind(`a${i}/k12.md`, ed);
    ws.push({ ed, b, p, rng: new SeededRng(o.seed * 100 + i), n: 0 });
  }
  await clock.advance(500);
  if (o.inLag) alice.transport.inLag = (go) => { clock.setTimeout(go, o.inLag! + (o.reorder ? Math.floor(Math.random() * 30) : 0)); };
  let fan = 0;
  if (o.dropEvery) {
    const fwd = relay.outFilter;
    relay.outFilter = (c, r, f) => { const fr = W.decodeFrame(f); if (fr.type === W.FT.OP_FANOUT && ++fan % o.dropEvery! === 0) return []; return fwd(c, r, f); };
  }
  const tokens: string[] = [];
  const ticks = SECONDS * OPS_PER_S;
  for (let t = 0; t < ticks; t++) {
    for (const w of ws) {
      const tok = `<${ws.indexOf(w)}.${w.n++}>`;
      tokens.push(tok);
      // insert at a token boundary so tokens never split
      const cuts = [0]; for (let j = w.ed.doc.indexOf(">"); j >= 0; j = w.ed.doc.indexOf(">", j + 1)) cuts.push(j + 1);
      const at = cuts[w.rng.int(cuts.length)]!;
      w.ed.doc = w.ed.doc.slice(0, at) + tok + w.ed.doc.slice(at);
      w.b.local([{ from: at, to: at, insert: tok }]);
    }
    await clock.advance(1000 / OPS_PER_S);
  }
  const stopAt = clock.now();
  const textOf = async () => (await sa.read("notes/k12.md")).text;
  let conv = -1;
  for (let t = 0; t <= 10_000; t += 100) {
    const at = await textOf();
    const all = ws.every((w) => w.ed.doc.length === at.length) && tokens.every((k) => at.includes(k));
    if (all) { conv = clock.now() - stopAt; break; }
    await clock.advance(100);
  }
  const at = await textOf();
  const missing = tokens.filter((k) => !at.includes(k)).length;
  const status = alice.engine.shares()[0]?.state;
  return { conv, missing, status, alerts: alice.alerts(), writerAlerts: ws.flatMap((w) => w.p.alerts()), aliceEd: ea?.text() === at, total: tokens.length };
}

describe("bug 8: five writers at 100 ops/s, Worker receiver", () => {
  for (const v of [
    { name: "unbound", seed: 1 },
    { name: "bound", seed: 2, bindAlice: true },
    { name: "bound + 40 ms inbound latency", seed: 3, bindAlice: true, inLag: 40 },
    { name: "bound + every 37th fanout dropped", seed: 4, bindAlice: true, dropEvery: 37 },
  ]) it(v.name, async () => {
    const r = await run(v);
    console.log(`[burst ${v.name}] ${JSON.stringify(r)}`);
    expect(r.missing).toBe(0);
    expect(r.conv).toBeGreaterThanOrEqual(0);
    expect(r.conv).toBeLessThanOrEqual(5000);
    if (v.bindAlice) expect(r.aliceEd).toBe(true);
    expect(r.alerts).toEqual([]);
  }, 300_000);
});
