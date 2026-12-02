// SPEC 5.11 B22, E-A9 B14 (design-gate on ea43c53: C18, C33, C34, C36, C39, U1, U2, U3). confirmed_vv must agree on
// every honest device whether a note is open there or not. Before: a note nobody had opened on Bob queued an incoming
// edit unchecked and counted it as confirmed at once; a damaged edit or one reusing edit ids was dropped only when the
// note opened, while Alice, who had it open, never counted it. Bob then disputed Alice's honest checkpoint.
// After: the room's header read verifies the body checksum (a damaged edit is quarantined on every device before it
// counts), and before a checkpoint is checked or written every unopened note's queued edits pass the reused-id check
// (dropped ones leave confirmed_vv). A device whose confirmed_vv is approximate writes no checkpoint.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import * as C from "../../../packages/core/src/crypto/index.js";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type VV = Array<bigint | number>;
type Room = { head: { seq: bigint }; o: { compactSeqs?: number }; stats: { attests: number; disputes: number }; confirmed: Map<string, VV>; commitCheckpoint(): Promise<boolean>; submit(p: Uint8Array): Promise<unknown>; confirmedApprox: boolean };
type Inner = { room: Room; docIdFor(path: string, create: boolean): Uint8Array; docs: { isHot(id: Uint8Array): boolean; peer: bigint } };
const inner = (s: unknown) => s as Inner;
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const flat = (m: Map<string, VV>, k: string) => JSON.stringify((m.get(k) ?? []).map(String));
const upd = (peer: bigint, text: string) => { const d = new LoroDoc(); d.setPeerId(peer); d.getText("body").insert(0, text); d.commit(); const u = d.export({ mode: "update" }); d.free(); return u; };

async function world(seed: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const alice = makePeer(relay, clock, seed, { name: "alice" });
  const bob = makePeer(relay, clock, seed + 1, { name: "bob" });
  const mal = makePeer(relay, clock, seed + 2, { name: "mal" });
  const sa = await alice.engine.createShare("notes", "folder"); await clock.advance(200);
  const link = await sa.makeLink(3);
  const sb = await bob.engine.mountShare(link, "b"); await clock.advance(500);
  const sm = await mal.engine.mountShare(await sa.makeLink(3), "m"); await clock.advance(500);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/a.md", ea);
  for (let i = 0; i < 3; i++) { type(ea, ba, `a${i} `); await clock.advance(50); }
  await clock.advance(1000);
  const did = inner(sa).docIdFor("notes/a.md", false), k = Buffer.from(did).toString("hex");
  const ra = inner(sa).room, rb = inner(sb).room; ra.o.compactSeqs = 1e9; rb.o.compactSeqs = 1e9; inner(sm).room.o.compactSeqs = 1e9;
  return { clock, sa, sb, sm, did, k, ra, rb, ba, ea };
}

describe("confirmed_vv agrees whether a note is open or not", () => {
  for (const bad of ["damaged", "reused"] as const) it(`a ${bad} edit to a note open on Alice, unopened on Bob: Bob attests, 0 disputes`, async () => {
    const w = await world(bad === "damaged" ? 1301 : 1311);
    expect(inner(w.sa).docs.isHot(w.did)).toBe(true);
    expect(inner(w.sb).docs.isHot(w.did)).toBe(false);
    const mp = inner(w.sm).docs.peer, mroom = inner(w.sm).room;
    if (bad === "damaged") { const u = upd(mp, "damaged!"); u[16] ^= 0xff; await mroom.submit(C.opPlain(w.did, 1, u)); }
    else { await mroom.submit(C.opPlain(w.did, 1, upd(mp, "abc"))); await w.clock.advance(300); await mroom.submit(C.opPlain(w.did, 1, upd(mp, "other text"))); }
    await w.clock.advance(1500);
    expect(inner(w.sb).docs.isHot(w.did)).toBe(false);
    const a0 = w.ra.stats.attests, b0 = w.rb.stats.attests, d0 = w.rb.stats.disputes;
    w.ra.o.compactSeqs = 1; expect(await w.ra.commitCheckpoint()).toBe(true); w.ra.o.compactSeqs = 1e9;
    await w.clock.advance(3000);
    expect(w.rb.stats.disputes - d0).toBe(0);
    expect(w.rb.stats.attests - b0).toBe(1);
    expect(flat(w.rb.confirmed, w.k)).toBe(flat(w.ra.confirmed, w.k));
    void a0;
  });

  it("negative control: an honest edit from Mal on the unopened note: Bob attests, 0 disputes, maps agree", async () => {
    const w = await world(1321);
    await inner(w.sm).room.submit(C.opPlain(w.did, 1, upd(inner(w.sm).docs.peer, "fine")));
    await w.clock.advance(1500);
    const b0 = w.rb.stats.attests, d0 = w.rb.stats.disputes;
    w.ra.o.compactSeqs = 1; expect(await w.ra.commitCheckpoint()).toBe(true); w.ra.o.compactSeqs = 1e9;
    await w.clock.advance(3000);
    expect(w.rb.stats.disputes - d0).toBe(0);
    expect(w.rb.stats.attests - b0).toBe(1);
    expect(flat(w.rb.confirmed, w.k)).toBe(flat(w.ra.confirmed, w.k));
  });

  it("U3: a device whose confirmed_vv is approximate writes no checkpoint", async () => {
    const w = await world(1331);
    w.ra.confirmedApprox = true; w.ra.o.compactSeqs = 1;
    expect(await w.ra.commitCheckpoint()).toBe(false);
  });
});
