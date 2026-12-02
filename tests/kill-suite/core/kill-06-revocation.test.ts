// KILL-06 (04 section 3, SPEC 12 FM-08 row; SPEC 5.3, 5.10, ADR-08, ADR-09): revoked collaborator read cutoff,
// back-dating and read-only guest write rejection. Alice (ADMIN), Bob and Mallory (WRITE links), a READ guest.
// SPEC 12 additions: "403 WS_CAPABILITY_DENIED" is ERROR 1; NEG-07 foreign leaf under a valid ADMIN cert; Mallory's
// self-issued cert; a back-dated epoch-0 op after the rotate gets ERROR 8 at the relay and, injected straight into
// Bob, is rejected by the ADR-08 server_seq rule; a cap_id with no resolvable chain gives ERR_UNAUTHORIZED_WRITER.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { FakeClock, MemRelay, MemTransport, makePeer, MemEditor } from "../harness/index.js";

type Room = {
  o: { roomId: Uint8Array; keyring: Map<number, Uint8Array>; me: { capId: Uint8Array; seed: Uint8Array; chain: Uint8Array[] }; hedger: C.Hedger };
  head: { seq: bigint; hash: Uint8Array }; curEpoch: number; state: string; entryHashes: Map<string, bigint>;
  keys(e: number): C.EpochKeys | null; send(t: number, b: Uint8Array, e?: number): number;
  onEntry(e: W.SequencedEntry): Promise<void>; addCap(chain: Uint8Array[]): unknown;
};
const roomOf = (s: unknown) => (s as { room: Room }).room;
const rnd = (n: number, fill: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (fill * 31 + i * 7) & 255; return b; };
const unhex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

describe("KILL-06 revocation, back-dating, read-only guest", () => {
  it("guest write denied, Mallory cut off with no new key, back-dated and delegated writes rejected, state untouched", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 601), bob = makePeer(relay, clock, 602), mal = makePeer(relay, clock, 603), guest = makePeer(relay, clock, 604);
    const sa = await alice.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
    for (let i = 1; i <= 10; i++) { ba.local([{ from: ea.doc.length, to: ea.doc.length, insert: `line ${i}\n` }]); ea.doc += `line ${i}\n`; await clock.advance(20); }
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "shared/plan.md");
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/plan.md");
    const sg = await guest.engine.mountShare(await sa.makeLink(1), "g/plan.md");
    await clock.advance(300);
    for (const s of [sb, sm, sg]) expect(s.state).toBe("live");
    const eb = new MemEditor(new Uint8Array(16)); await sb.bind("shared/plan.md", eb);
    // Mallory is an Editor before the revoke: her chain reaches every peer with her op (5.19)
    const em = new MemEditor(new Uint8Array(16)); const bm = await sm.bind("m/plan.md", em);
    bm.local([{ from: em.doc.length, to: em.doc.length, insert: "mallory was here\n" }]); em.doc += "mallory was here\n";
    await clock.advance(100);
    expect(eb.text()).toBe(ea.text()); expect(ea.text().endsWith("mallory was here\n")).toBe(true);

    const ra = roomOf(sa), rb = roomOf(sb), rm = roomOf(sm), rg = roomOf(sg);
    const roomId = ra.o.roomId, rk = relay.room(sa.roomIdB64u)!;
    const noteDocId = (sb as unknown as { rec: { noteDocId: Uint8Array } }).rec.noteDocId;
    const malCap = rm.o.me.capId, malSeed = rm.o.me.seed, malPub = C.edPub(malSeed);
    const errorsFor = (from: number) => relay.stats.errors.slice(from).map((e) => e.code);
    const wipeUpdate = () => { const d = new LoroDoc(); d.import((sb as unknown as { docs: { get(id: Uint8Array): LoroDoc } }).docs.get(noteDocId).export({ mode: "snapshot" })); const v = d.oplogVersion(); const t = d.getText("body"); t.delete(0, t.length); d.commit(); const u = d.export({ mode: "update", from: v }); d.free(); return u; };
    const forge = (keys: C.EpochKeys, seed: Uint8Array, capId: Uint8Array, parents: Uint8Array[] = []) =>
      C.buildOp({ ftype: W.FT.OP_DELTA, roomId, keys, authorSeed: seed, capId, lastSeq: 0n, chain16: new Uint8Array(16), parents, opId: rnd(16, parents.length + capId[0]!), plain: C.opPlain(noteDocId, 1, wipeUpdate()), hedger: new C.Hedger(rnd(32, 9), { fill: (b: Uint8Array) => b.set(rnd(b.length, 5)) }) }).body;
    const injectIntoBob = async (body: Uint8Array, epoch: number) => {
      const seq = rb.head.seq + 1n;
      await rb.onEntry({ seq, prevChainHash: rb.head.hash, chainHash: C.chainHash(rb.head.hash, seq, epoch, W.FT.OP_DELTA, body), tsMs: BigInt(clock.now()), entryType: W.FT.OP_DELTA, epoch, entry: body });
    };
    const rawAuth = async (chain: Uint8Array[], seed: Uint8Array) => {
      const t = new MemTransport(relay); const s = await t.open(`ws://relay/v1/ws?room=${sa.roomIdB64u}`);
      const got: W.Frame[] = []; s.onMessage((f) => {
        const fr = W.decodeFrame(f); got.push(fr);
        if (fr.type === W.FT.AUTH_CHALLENGE) { const ch = W.decodeAuthChallenge(fr.body); s.send(W.encodeFrame(W.FT.AUTH_RESPONSE, ch.curEpoch, W.encodeAuthResponse({ certs: chain, proofSig: C.authProof(seed, roomId, ch.nonce, ch.curEpoch), lastEpoch: 0, lastSeq: 0n, lastHash: new Uint8Array(32) }))); }
      });
      await clock.advance(20);
      return { authed: got.some((f) => f.type === W.FT.AUTH_OK), errors: got.filter((f) => f.type === W.FT.ERROR).map((f) => W.decodeError(f.body).code), open: s.open };
    };

    // --- 1. read-only guest forges a DeleteEverything op under K_e with a self-generated key ---
    const guestSelf = rnd(32, 77);
    const gBody = forge(rg.keys(rg.curEpoch)!, guestSelf, rg.o.me.capId);
    let mark = relay.stats.errors.length; const logLen = rk.log.length; const persisted = relay.stats.persistedBytes;
    rg.send(W.FT.OP_DELTA, gBody);
    await clock.advance(20);
    expect(errorsFor(mark)).toEqual([1]);                         // WS_CAPABILITY_DENIED
    expect(rk.log.length).toBe(logLen); expect(relay.stats.persistedBytes).toBe(persisted);
    expect(eb.text()).toBe(ea.text());

    // --- 2. Alice revokes Mallory at H_10: EPOCH_ROTATE, Mallory's socket severed <= 100 ms ---
    const e0 = rk.curEpoch;
    const malSock = mal.transport.sockets.at(-1)!;
    const t0 = clock.now();
    await sa.revoke(malCap);
    expect(rk.curEpoch).toBe(e0 + 1);
    expect(malSock.open).toBe(false);
    expect(clock.now() - t0).toBeLessThanOrEqual(100);
    await clock.advance(50);
    expect(mal.alerts()).toContain("REVOKED");
    expect(sm.state).toBe("detached");
    const rotateSeq = rk.headSeq;

    // forward confidentiality: Alice writes H_11 in epoch e0+1; no key Mallory holds opens it
    ba.local([{ from: 0, to: 0, insert: "SECRET after revoke\n" }]); ea.doc = `SECRET after revoke\n${ea.doc}`;
    await clock.advance(100);
    expect(eb.text()).toBe(ea.text());
    expect(rm.o.keyring.has(e0 + 1)).toBe(false);
    const h11 = rk.log.filter((r) => r.seq > rotateSeq && r.entryType === W.FT.OP_DELTA);
    expect(h11.length).toBeGreaterThan(0);
    let opened = 0, tries = 0;
    for (const row of h11) for (const [, k] of rm.o.keyring) for (const e of [row.epoch, e0, e0 + 1]) {
      tries++; try { C.openOp(row.entry, row.entryType, roomId, C.epochKeys(k, roomId, e), C.edPub(ra.o.me.seed)); opened++; } catch { /* AEAD or commit fails */ }
    }
    expect(tries).toBeGreaterThan(0); expect(opened).toBe(0);
    expect(rm.o.keyring.size).toBeGreaterThan(0);

    // --- 3(b). Mallory reconnects with her revoked chain: refused and closed ---
    const rb1 = await rawAuth(rm.o.me.chain, malSeed);
    expect(rb1.authed).toBe(false); expect(rb1.errors).toEqual([7]); expect(rb1.open).toBe(false);

    // --- 3(c). back-dated epoch-e0 op signed by Mallory, causal parent H_5, through a live socket: ERROR 8 ---
    const h5 = [...rb.entryHashes].find(([, s]) => s === 5n)![0];
    const backdated = forge(rb.keys(e0)!, malSeed, malCap, [unhex(h5)]);
    mark = relay.stats.errors.length;
    rb.send(W.FT.OP_DELTA, backdated, e0);
    await clock.advance(20);
    expect(errorsFor(mark)).toEqual([8]);
    expect(rk.log.some((r) => r.capId && C.sha256(r.entry).every((x, i) => x === C.sha256(backdated)[i]))).toBe(false);

    // --- 3(d). Mallory's self-issued delegation Mallory -> MalloryAlt; NEG-07 foreign leaf under a valid ADMIN cert ---
    const altSeed = rnd(32, 41);
    const altCert = C.signCert(malSeed, { roomId, capId: rnd(16, 42), subjectPub: C.edPub(altSeed), subjectKxPub: C.xPub(rnd(32, 43)), role: 3, minEpoch: 0, expiresAt: 0n, flags: 0, issuerPub: malPub });
    const adminPub = W.decodeCapCert(ra.o.me.chain[0]!).issuerPub;
    expect(() => C.verifyChain([altCert, ...rm.o.me.chain], { roomId, adminPub })).toThrow();
    const rd = await rawAuth([altCert, ...rm.o.me.chain], altSeed);
    expect(rd.authed).toBe(false); expect(rd.open).toBe(false); expect([2, 7]).toContain(rd.errors[0]);
    const xSeed = rnd(32, 51), ySeed = rnd(32, 52);
    const admCert = C.signCert(ra.o.me.seed, { roomId, capId: rnd(16, 53), subjectPub: C.edPub(xSeed), subjectKxPub: C.xPub(rnd(32, 54)), role: 4, minEpoch: 0, expiresAt: 0n, flags: 0, issuerPub: adminPub });
    const foreignLeaf = C.signCert(ySeed, { roomId, capId: rnd(16, 55), subjectPub: C.edPub(ySeed), subjectKxPub: C.xPub(rnd(32, 56)), role: 3, minEpoch: 0, expiresAt: 0n, flags: 0, issuerPub: C.edPub(ySeed) });
    expect(() => C.verifyChain([foreignLeaf, admCert], { roomId, adminPub })).toThrow(/delegation/);
    const r7 = await rawAuth([foreignLeaf, admCert], ySeed);
    expect(r7.authed).toBe(false); expect(r7.errors).toEqual([2]); expect(r7.open).toBe(false);
    const altBob = rb.addCap([altCert, ...rm.o.me.chain]);
    expect(altBob).toBeNull();

    // --- client verifier: every forged write injected straight into Bob is rejected ---
    const before = bob.alerts().filter((x) => x === "ERR_UNAUTHORIZED_WRITER").length;
    const textBefore = eb.text();
    await injectIntoBob(gBody, e0);                                                        // guest (READ)
    await injectIntoBob(forge(rb.keys(e0 + 1)!, malSeed, malCap), e0 + 1);                 // (b) fresh op by revoked Mallory
    await injectIntoBob(backdated, e0);                                                    // (c) back-dated, after the rotate seq
    await injectIntoBob(forge(rb.keys(e0 + 1)!, altSeed, rnd(16, 42)), e0 + 1);            // (d) MalloryAlt cap
    await injectIntoBob(forge(rb.keys(e0 + 1)!, rnd(32, 61), rnd(16, 62)), e0 + 1);        // cap_id with no resolvable chain
    const unauth = bob.alerts().filter((x) => x === "ERR_UNAUTHORIZED_WRITER").length - before;
    expect(unauth).toBe(5);
    const details = (bob.events.filter((e) => e.type === "alert") as Array<{ alert: { code: string; detail: string } }>).map((e) => e.alert.detail).join("\n");
    expect(details).toMatch(/revoked at seq/);                                             // ADR-08 server_seq cutoff
    expect(details).toMatch(/no resolvable chain/);
    expect(eb.text()).toBe(textBefore);
    expect(eb.text()).toBe(ea.text());
    expect((await sb.read("shared/plan.md")).text).toBe(ea.text());
    expect(ea.text()).toBe("SECRET after revoke\n" + Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join("") + "mallory was here\n");
    expect(alice.alerts()).toEqual([]);
  });
});
