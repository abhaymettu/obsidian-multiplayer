// 1,000-op burst from one host (driver 19:58, BUILD-3 E2E): the WRITE receiver converges, the host stays inside the
// relay's 60 OP/s bucket without RATE_LIMITED, and a dropped fanout (even the last one) is recovered.
import { describe, expect, it } from "vitest";
import * as W from "@obsidian-mp/core/wire";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

async function pair(seedA: number, seedB: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, seedA), b = makePeer(relay, clock, seedB);
  const sa = await a.engine.createShare("notes/burst.md", "note");
  await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16));
  const ba = await sa.bind("notes/burst.md", ea);
  ba.local([{ from: 0, to: 0, insert: "Start." }]); ea.doc = "Start.";
  await clock.advance(100);
  const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/burst.md");
  await clock.advance(300);
  const eb = new MemEditor(new Uint8Array(16));
  await sb.bind("shared/burst.md", eb);
  const errors: number[] = [];
  const fwd = relay.outFilter;
  relay.outFilter = (c, r, f) => { const fr = W.decodeFrame(f); if (fr.type === W.FT.ERROR) errors.push(W.decodeError(fr.body).code); return fwd(c, r, f); };
  return { clock, relay, a, b, sa, sb, ea, eb, ba, errors };
}
const type = (ba: { local(d: Array<{ from: number; to: number; insert: string }>): void }, ea: MemEditor, i: number) => {
  const at = ea.doc.length, ch = String.fromCharCode(97 + (i % 26));
  ba.local([{ from: at, to: at, insert: ch }]); ea.doc += ch;
};

describe("1,000-op burst from one host", () => {
  it("tight burst (paste, agent): receiver converges within 3 s, queued ops coalesce, 0 relay errors", async () => {
    const { clock, relay, a, b, sa, ea, eb, ba, errors } = await pair(61, 62);
    const log0 = relay.room(sa.roomIdB64u)!.log.length;
    for (let i = 0; i < 1000; i++) type(ba, ea, i);
    await clock.advance(3000);
    expect(eb.text()).toBe(ea.text());
    expect(eb.text().length).toBe(1006);
    expect(relay.room(sa.roomIdB64u)!.log.length - log0).toBeLessThan(100);
    expect(errors).toEqual([]);
    expect(a.alerts()).toEqual([]); expect(b.alerts()).toEqual([]);
  });

  it("paced over the bucket (100 edits/s for 10 s) with 40 ms inbound latency: no RATE_LIMITED, receiver within 1 s of the last edit", async () => {
    const { clock, a, b, ea, eb, ba, errors } = await pair(63, 64);
    b.transport.inLag = (go) => { clock.setTimeout(go, 40); };
    for (let i = 0; i < 1000; i++) { type(ba, ea, i); await clock.advance(10); }
    await clock.advance(1000);
    expect(eb.text()).toBe(ea.text());
    expect(errors).toEqual([]);
    expect(a.alerts()).toEqual([]); expect(b.alerts()).toEqual([]);
  });

  it("every 20th fanout to the receiver dropped, the last one too: gaps refilled with one SYNC_REQ per gap, tail refilled on the writer's presence", async () => {
    const { clock, relay, b, ea, eb, ba } = await pair(65, 66);
    let fan = 0, dropping = true, syncReqs = 0;
    const fwd = relay.outFilter;
    relay.outFilter = (c, r, f) => { const fr = W.decodeFrame(f); if (dropping && fr.type === W.FT.OP_FANOUT && ++fan % 20 === 0) return []; return fwd(c, r, f); };
    relay.inTap = (_c, m) => { const fr = W.decodeFrame(m); if (fr.type === W.FT.SYNC_REQ) syncReqs++; };
    for (let i = 0; i < 400; i++) { type(ba, ea, i); await clock.advance(20); }
    await clock.advance(500);
    // the final fanout: dropped, so nothing behind it shows the gap
    fan = 19; type(ba, ea, 400); await clock.advance(500);
    dropping = false;
    expect(eb.text()).not.toBe(ea.text());
    ba.presence({ anchor: ea.doc.length, head: ea.doc.length });
    await clock.advance(500);
    expect(eb.text()).toBe(ea.text());
    expect(syncReqs).toBeLessThanOrEqual(25);
    expect(b.alerts()).toEqual([]);
  });
});
