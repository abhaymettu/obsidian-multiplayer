// SPEC 5.11 B22 (ADR-15), E-A9 B14: keyed_state_digest hashes confirmed_vv over exactly the entries with
// seq <= covers_seq, and an honest attester never disputes an honest checkpoint. design-gate on a12185f:
// U1  the author read covers_seq and the fingerprint before draining its import buffer (live batching, KILL-12):
//     entries counted in covers_seq were missing from the digest, so honest attesters disputed (burst-ws on CI).
// R1  confirmedAt(seq) stopped at the first undo-log entry <= seq; an own ack confirms ahead of buffered remote
//     entries, so the log is not in seq order and later raises stayed in the rebuilt map.
// U3  the persisted map was the live one, possibly past the applied point it is saved with; after a restart
//     confirmedAt could not take those entries back out.
// U4  a transient download failure (HTTP 500) was a DISPUTE; only a bundle that fails its checks is one.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";
import type { RelayLike } from "../harness/transport.js";

type VV = Array<bigint | number>;
type Room = {
  head: { seq: bigint }; coversSeq: bigint; commitCheckpoint(): Promise<boolean>; o: { compactSeqs?: number; hooks: { flush?: () => void } };
  stats: { attests: number; disputes: number }; confirmedAt(seq: bigint): Map<string, VV>; confirmed: Map<string, VV>;
};
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const room = (s: unknown) => (s as { room: Room }).room;
const flat = (m: Map<string, VV>) => JSON.stringify([...m].sort().map(([d, v]) => [d, v.map(String)]));

async function trio(seed: number, relayOf?: (r: MemRelay) => RelayLike) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const alice = makePeer(relay, clock, seed, { name: "alice" });
  const bob = makePeer((relayOf ? relayOf(relay) : relay) as MemRelay, clock, seed + 1, { name: "bob" });
  const sa = await alice.engine.createShare("notes/r.md", "note"); await clock.advance(100);
  const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/r.md"); await clock.advance(500);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/r.md", ea);
  const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/r.md", eb);
  for (let i = 0; i < 4; i++) { type(ea, ba, `a${i} `); type(eb, bb, `b${i} `); await clock.advance(50); }
  await clock.advance(1000);
  const ra = room(sa), rb = room(sb); ra.o.compactSeqs = 1e9; rb.o.compactSeqs = 1e9;
  return { clock, relay, alice, bob, sa, sb, ea, ba, eb, bb, ra, rb };
}

describe("checkpoint digest races", () => {
  it("U1: the author's import buffer holds Bob's entries when it commits: Bob attests, 0 disputes", async () => {
    const w = await trio(1201);
    const flush = w.ra.o.hooks.flush; w.ra.o.hooks.flush = () => undefined;     // Alice's live batch stays buffered
    for (let i = 0; i < 3; i++) { type(w.eb, w.bb, `late${i} `); await w.clock.advance(50); }
    await w.clock.advance(500);
    expect(w.ra.head.seq).toBe(w.rb.head.seq);
    w.ra.o.compactSeqs = 1; expect(await w.ra.commitCheckpoint()).toBe(true); w.ra.o.compactSeqs = 1e9;
    w.ra.o.hooks.flush = flush;
    await w.clock.advance(2000);
    expect(w.rb.stats.disputes).toBe(0);
    expect(w.rb.stats.attests).toBe(1);
    expect(w.alice.alerts()).toEqual([]);
  });

  it("R1: an undo log out of seq order rebuilds the map at any seq", async () => {
    const w = await trio(1211);
    const r = w.rb as unknown as Room & { advanceConfirmed(d: Uint8Array, vv: Map<string, number>, seq: bigint): void; confLog: unknown[]; coversSeq: bigint };
    const D = new Uint8Array(16).fill(0xd1), E = new Uint8Array(16).fill(0xe1);
    r.confirmed.clear(); r.confLog = []; r.coversSeq = 0n;
    r.advanceConfirmed(D, new Map([["5", 4]]), 6n);
    r.advanceConfirmed(D, new Map([["9", 3]]), 8n);      // own ack, ahead of the buffered remote entry below
    r.advanceConfirmed(D, new Map([["5", 6]]), 7n);
    r.advanceConfirmed(E, new Map([["5", 2]]), 9n);      // a run grouped by doc: E's later entry before D's
    r.advanceConfirmed(D, new Map([["7", 1]]), 5n);
    const at = (s: bigint) => flat(r.confirmedAt(s));
    const k = (b: Uint8Array) => Buffer.from(b).toString("hex");
    expect(at(7n)).toBe(flat(new Map<string, VV>([[k(D), [5n, 6, 7n, 1]]])));
    expect(at(6n)).toBe(flat(new Map<string, VV>([[k(D), [5n, 4, 7n, 1]]])));
    expect(at(5n)).toBe(flat(new Map<string, VV>([[k(D), [7n, 1]]])));
    expect(at(9n)).toBe(flat(r.confirmed));
  });

  it("U3: the persisted map is confirmed_vv at the applied point it is saved with", async () => {
    const w = await trio(1231);
    const r = w.rb as unknown as Room & { saveApplied(p: { seq: bigint; hash: Uint8Array }): Promise<void>; chainAt: Map<bigint, Uint8Array>; roomB64u: string };
    const k = r.head.seq;
    for (let i = 0; i < 3; i++) { type(w.ea, w.ba, `more${i} `); await w.clock.advance(50); }
    await w.clock.advance(500);
    expect(r.head.seq > k).toBe(true);
    await r.saveApplied({ seq: k, hash: r.chainAt.get(k)! });
    const raw = (await (w.bob.store as unknown as { get(s: string, k: string): Promise<Uint8Array | null> }).get("applied", r.roomB64u))!;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let o = 8 + 32 + 1; const n = dv.getUint32(o); o += 4;
    const m = new Map<string, VV>();
    for (let i = 0; i < n; i++) {
      const d = Buffer.from(raw.subarray(o, o + 16)).toString("hex"); o += 16; const c = dv.getUint32(o); o += 4; const vv: VV = [];
      for (let j = 0; j < c; j++) { vv.push(dv.getBigUint64(o), dv.getUint32(o + 8)); o += 12; }
      m.set(d, vv);
    }
    expect(flat(m)).toBe(flat(r.confirmedAt(k)));
    expect(flat(m)).not.toBe(flat(r.confirmed));            // the live map is past k: it is not what was saved
  });

  it("R3: a cold doc's queued update dropped at hydration leaves confirmed_vv", async () => {
    const w = await trio(1241);
    const r = w.rb as unknown as Room & { advanceConfirmed(d: Uint8Array, vv: Map<string, number>, seq: bigint): void; unconfirm(d: Uint8Array, oh: string): void; confLog: unknown[]; coversSeq: bigint; entryHashes: Map<string, bigint>; confirmedApprox: boolean };
    const D = new Uint8Array(16).fill(0xd3), k = Buffer.from(D).toString("hex"), OH = "ab".repeat(32);
    r.confirmed.clear(); r.confLog = []; r.coversSeq = 0n;
    r.advanceConfirmed(D, new Map([["5", 4]]), 6n);
    r.advanceConfirmed(D, new Map([["5", 9], ["8", 2]]), 7n); r.entryHashes.set(OH, 7n);   // the bad one
    r.advanceConfirmed(D, new Map([["6", 1]]), 8n);
    r.unconfirm(D, OH);
    expect(flat(r.confirmed)).toBe(flat(new Map<string, VV>([[k, [5n, 4, 6n, 1]]])));
    expect(flat(r.confirmedAt(7n))).toBe(flat(new Map<string, VV>([[k, [5n, 4]]])));
    expect(r.confirmedApprox).toBe(false);
  });

  // design-gate C23/U2 on 93fbc8c: unconfirm left the next entry's prev (the dropped counter) as the key's base, so
  // confirmedAt resurrected it; and a doc emptied by unconfirm stayed in confirmed as [] (n_docs in the fingerprint)
  it("C23: unconfirm of a key's first entry does not resurrect it; an emptied doc leaves confirmed", async () => {
    const w = await trio(1251);
    const r = w.rb as unknown as Room & { advanceConfirmed(d: Uint8Array, vv: Map<string, number>, seq: bigint): void; unconfirm(d: Uint8Array, oh: string): void; confLog: unknown[]; entryHashes: Map<string, bigint>; fingerprintAt(seq?: bigint): Uint8Array };
    const D = new Uint8Array(16).fill(0xd4), E = new Uint8Array(16).fill(0xd5), k = Buffer.from(D).toString("hex"), OH = "cd".repeat(32), OE = "ce".repeat(32);
    r.confirmed.clear(); r.confLog = []; r.coversSeq = 0n;
    r.advanceConfirmed(D, new Map([["5", 9]]), 7n); r.entryHashes.set(OH, 7n);   // the bad one, first for (D, 5)
    r.advanceConfirmed(D, new Map([["5", 12]]), 8n);
    r.advanceConfirmed(E, new Map([["6", 3]]), 9n); r.entryHashes.set(OE, 9n);   // E's only entry, bad too
    const before = Buffer.from(r.fingerprintAt()).toString("hex");
    r.unconfirm(D, OH); r.unconfirm(E, OE);
    expect(flat(r.confirmed)).toBe(flat(new Map<string, VV>([[k, [5n, 12]]])));
    expect(flat(r.confirmedAt(7n))).toBe(flat(new Map<string, VV>()));
    expect(flat(r.confirmedAt(8n))).toBe(flat(new Map<string, VV>([[k, [5n, 12]]])));
    // the live map and confirmedAt(head) hash alike: no empty doc counted
    expect(Buffer.from(r.fingerprintAt()).toString("hex")).toBe(Buffer.from(r.fingerprintAt(9n)).toString("hex"));
    expect(Buffer.from(r.fingerprintAt()).toString("hex")).not.toBe(before);
    r.advanceConfirmed(E, new Map(), 10n);                   // an empty end version adds no doc
    expect(r.confirmed.has(Buffer.from(E).toString("hex"))).toBe(false);
  });

  it("U4: Bob's checkpoint download fails with HTTP 500: no verdict, never a dispute", async () => {
    let fail = false;
    const w = await trio(1221, (relay) => ({
      connect: (r) => relay.connect(r),
      http: async (req) => (fail && req.method === "GET" && /\/checkpoints\//.test(req.url) ? { status: 500, headers: {}, body: new Uint8Array(0) } : relay.http(req)),
    }));
    fail = true;
    w.ra.o.compactSeqs = 1; expect(await w.ra.commitCheckpoint()).toBe(true); w.ra.o.compactSeqs = 1e9;
    await w.clock.advance(2000);
    expect(w.rb.stats.disputes).toBe(0);
  });
});
