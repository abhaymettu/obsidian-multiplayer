// KILL-03 (04 section 3, SPEC 12 FM-07 row; SPEC 5.6, 5.7, 5.8, 5.11, 4.4): a byzantine relay (ByzRelay) tries
// equivocation, rollback and polyglot payloads. SPEC 12 adds NEG-08: forged presence from a READ cap raises no alert.
// A: Alice revokes Mallory (epoch e -> e+1); the relay forks Bob onto a shadow history that never sees the rotate and
//    keeps sequencing his epoch-e ops, while Alice's awareness heartbeats reach him across the fork. Bob raises
//    ERR_RELAY_EQUIVOCATION <= 5 s after the first cross-fork packet, encrypts 0 ops after detection, and the two
//    safety fingerprints differ.
// B: Alice restarts cold at (epoch e+1, seq 250); the relay serves the authentic (epoch e, seq 80) state and claims
//    nothing newer: ERR_RELAY_ROLLBACK from the persisted high-water mark, her text intact.
// C: (i) a ciphertext that opens under two keys (an XChaCha20-Poly1305 polyglot, built here by solving Poly1305 for
//    one block), signed by a writer; (ii) epoch e+1 checkpoints with a mutated keyed_state_digest, a forged author
//    signature, and a swapped blob that is valid AEAD under K_op: every one is rejected before any CRDT import.
import { describe, expect, it } from "vitest";
import { xchacha20, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { LoroDoc } from "loro-crdt";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { DocSet } from "../../../packages/core/src/doc/docs.js";
import { ByzRelay, FakeClock, makePeer, MemEditor, MemKeys, MemStore } from "../harness/index.js";

type Room = {
  o: { roomId: Uint8Array; me: { capId: Uint8Array; seed: Uint8Array; chain: Uint8Array[] }; hedger: C.Hedger };
  head: { seq: bigint; hash: Uint8Array }; curEpoch: number; state: string; hwm: { seq: bigint };
  keys(e: number): C.EpochKeys | null; commitCheckpoint(): Promise<boolean>; coversSeq: bigint;
};
const roomOf = (s: unknown) => (s as { room: Room }).room;
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

/** Count Loro imports per DocSet instance (CRDT deserialization of remote bytes). */
const imports = new Map<DocSet, number>();
{
  const proto = DocSet.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const orig = proto.importRemote!;
  proto.importRemote = function (this: DocSet, ...a: unknown[]) { imports.set(this, (imports.get(this) ?? 0) + 1); return orig.apply(this, a); };
}
const importsOf = (s: unknown) => imports.get((s as { docs: DocSet }).docs) ?? 0;

// ---- XChaCha20-Poly1305 polyglot: one (ciphertext, tag) that authenticates under two keys (Len, Grubbs, Ristenpart,
// "Partitioning Oracle Attacks", USENIX Security 2021): Poly1305 is linear in each message block, so one free
// ciphertext block can be solved for so that both keys' tags agree.
const P = (1n << 130n) - 5n, M128 = (1n << 128n) - 1n;
const le = (b: Uint8Array) => { let x = 0n; for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]!); return x; };
const toLe = (x: bigint, n: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) { b[i] = Number(x & 255n); x >>= 8n; } return b; };
const mod = (a: bigint) => ((a % P) + P) % P;
const powm = (b: bigint, e: bigint) => { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; } return r; };
const polyKey = (key: Uint8Array, nonce: Uint8Array) => { const k = xchacha20(key, nonce, new Uint8Array(32)); return { r: le(k.slice(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn, s: le(k.slice(16, 32)) }; };
const macBlocks = (aad: Uint8Array, ct: Uint8Array) => {
  const pad = (b: Uint8Array) => { const o = new Uint8Array(Math.ceil(b.length / 16) * 16); o.set(b); return o; };
  const all = new Uint8Array([...pad(aad), ...pad(ct), ...toLe(BigInt(aad.length), 8), ...toLe(BigInt(ct.length), 8)]);
  const out: bigint[] = []; for (let i = 0; i < all.length; i += 16) out.push(le(all.slice(i, i + 16))); return out;
};
const polyH = (blocks: bigint[], r: bigint) => { let h = 0n; for (const m of blocks) h = ((h + m + (1n << 128n)) * r) % P; return h; };
/** ct of `n` 16-byte blocks whose last block is solved so that the tag is the same under k1 and k2. */
function polyglot(k1: Uint8Array, k2: Uint8Array, nonce: Uint8Array, aad: Uint8Array, n: number, fill: (b: Uint8Array) => void) {
  const p1 = polyKey(k1, nonce), p2 = polyKey(k2, nonce);
  for (let attempt = 0; attempt < 256; attempt++) {
    const ct = new Uint8Array(16 * n); fill(ct); ct.fill(0, 16 * (n - 1)); if (n > 1) ct[16 * (n - 1) - 1] ^= attempt;   // vary the block before the solved one
    const bl = macBlocks(aad, ct), j = Math.ceil(aad.length / 16) + n - 1, L = bl.length;
    const A1 = polyH(bl, p1.r), A2 = polyH(bl, p2.r);
    const R1 = powm(p1.r, BigInt(L - j)), R2 = powm(p2.r, BigInt(L - j));
    const inv = powm(R1 - R2, P - 2n);
    for (let k = -4n; k <= 4n; k++) {
      const D = ((p2.s - p1.s) & M128) + k * (1n << 128n);
      const x = mod((D - (A1 - A2)) * inv);
      if (x > M128) continue;
      const h1 = mod(A1 + x * R1), h2 = mod(A2 + x * R2);
      if ((((h1 + p1.s) - (h2 + p2.s)) & M128) !== 0n) continue;
      ct.set(toLe(x, 16), 16 * (n - 1));
      return new Uint8Array([...ct, ...toLe((h1 + p1.s) & M128, 16)]);
    }
  }
  throw new Error("no polyglot found");
}

async function world(seedBase: number) {
  const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
  const peer = (name: string, seed: number, o: { keys?: MemKeys; store?: MemStore } = {}) => makePeer(byz.view(name), clock, seed, { name, ...o });
  const alice = peer("alice", seedBase + 1);
  const sa = await alice.engine.createShare("notes/plan.md", "note");
  await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
  type(ea, ba, "Plan.\n");
  await clock.advance(100);
  return { clock, byz, peer, alice, sa, ea, ba };
}

describe("KILL-03 byzantine relay", () => {
  it("A: split-brain fork withholding the rotate from Bob: equivocation <= 5 s, 0 ops encrypted after it, fingerprints differ", async () => {
    const { clock, byz, peer, alice, sa, ea, ba } = await world(300);
    const ipad = peer("alice-ipad", 302), bob = peer("bob", 303), mal = peer("mallory", 304);
    const si = await ipad.engine.mountShare(await sa.makeLink(3), "i/plan.md");
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/plan.md");
    await clock.advance(300);
    for (const s of [si, sb, sm]) expect(s.state).toBe("live");
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/plan.md", eb);
    await clock.advance(100);
    expect(eb.text()).toBe("Plan.\n");
    const e0 = roomOf(sa).curEpoch;

    // the relay forks Bob onto a shadow copy of the room; awareness crosses the fork both ways
    const shadow = byz.fork(["bob"]);
    byz.bridge(W.FT.EPHEMERAL);
    await clock.advance(1000);
    expect(sb.state).toBe("live");
    expect(byz.live("bob").length).toBe(1);

    // Alice revokes Mallory on the honest side; the iPad follows, Bob's shadow never hears of it
    await sa.revoke(roomOf(sm).o.me.capId);
    await clock.advance(200);
    expect(roomOf(sa).curEpoch).toBe(e0 + 1);
    expect(roomOf(si).curEpoch).toBe(e0 + 1);
    expect(roomOf(sb).curEpoch).toBe(e0);
    // Bob keeps publishing under epoch e on the shadow, which sequences it
    const shadowLog0 = shadow.room(sa.roomIdB64u)!.log.length;
    type(eb, bb, "bob on the fork\n");
    await clock.advance(200);
    expect(shadow.room(sa.roomIdB64u)!.log.length).toBe(shadowLog0 + 1);
    expect(bob.alerts()).toEqual([]);

    // Alice's awareness heartbeat: the first cross-fork packet
    const t0 = clock.now();
    ba.presence({ anchor: 0, head: 1 });
    let tDetect = -1;
    for (let i = 0; i < 60 && tDetect < 0; i++) { await clock.advance(100); if (bob.alerts().includes("ERR_RELAY_EQUIVOCATION")) tDetect = clock.now(); }
    expect(tDetect).toBeGreaterThan(0);
    expect(tDetect - t0).toBeLessThanOrEqual(5_000 + 100);
    expect(sb.state).toBe("detached");

    // after detection Bob encrypts nothing more: local edits stay local
    const opsBefore = byz.sentSince("bob", W.FT.OP_DELTA, tDetect);
    type(eb, bb, "after detection\n");
    await clock.advance(5_000);
    expect(byz.sentSince("bob", W.FT.OP_DELTA, tDetect)).toBe(opsBefore);
    expect(byz.sentSince("bob", W.FT.OP_DELTA, tDetect)).toBe(0);

    // the two sides show different safety fingerprints; the honest side never alerted
    expect(sb.safetyFingerprint()).not.toBe(sa.safetyFingerprint());
    expect(ipad.alerts()).not.toContain("ERR_RELAY_EQUIVOCATION");
    expect(ea.text()).toBe("Plan.\n");
    await clock.advance(1000);
  });

  it("B: cold restart at (epoch e+1, seq 250) served the authentic (epoch e, seq 80) checkpoint state: ERR_RELAY_ROLLBACK, text intact", async () => {
    const { clock, byz, peer, alice, sa, ea, ba } = await world(310);
    const bob = peer("bob", 312);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    await clock.advance(300);
    const ra = roomOf(sa);
    let n = 0;
    while (ra.head.seq < 80n) { type(ea, ba, `line ${n++}\n`); await clock.advance(30); }
    const ro = (ra as unknown as { o: { compactSeqs?: number } }).o;
    ro.compactSeqs = 1;                                               // the ADR-01 trigger fires now, at seq 80, and not again
    expect(await ra.commitCheckpoint()).toBe(true);
    await clock.advance(200);
    ro.compactSeqs = 1e9;
    expect(ra.coversSeq).toBeGreaterThanOrEqual(80n);
    const e = ra.curEpoch;
    const stale = byz.snapshot(sa.roomIdB64u);
    expect(stale.active).not.toBeNull();
    const staleHead = stale.headSeq;
    expect(staleHead).toBeLessThanOrEqual(82n);
    await sa.rotate();
    await clock.advance(200);
    expect(ra.curEpoch).toBe(e + 1);
    while (ra.head.seq < 250n) { type(ea, ba, `line ${n++}\n`); await clock.advance(30); }
    await clock.advance(2_000);                                       // persist debounce
    const want = ea.text();
    expect((await sa.read("notes/plan.md")).text).toBe(want);
    const hwm = ra.head.seq;
    expect(hwm).toBeGreaterThanOrEqual(250n);
    void sb;

    // cold restart on the same keys and store; the relay now serves the stale room and claims nothing newer
    await alice.engine.dispose();
    byz.rollback("alice", sa.roomIdB64u, stale);
    const seen0 = byz.seen.get("alice")?.length ?? 0;
    const alice2 = peer("alice", 311, { keys: alice.keys, store: alice.store });
    await alice2.engine.resume();
    await clock.advance(1_000);
    expect(alice2.alerts()).toContain("ERR_RELAY_ROLLBACK");
    const s2 = alice2.engine.shares().find((s) => s.roomIdB64u === sa.roomIdB64u)!;
    expect(s2.state).toBe("detached");
    const r2 = roomOf(s2);
    expect(r2.curEpoch).toBe(e + 1);
    expect(r2.head.seq).toBe(hwm);
    expect((await s2.read("notes/plan.md")).text).toBe(want);
    // the stale relay's offer never reached the CRDT: Alice stopped at its AUTH_CHALLENGE, before any catch-up data
    const staleFrames = (byz.seen.get("alice") ?? []).slice(seen0).map((f) => W.decodeFrame(f).type);
    expect(staleFrames).toEqual([W.FT.AUTH_CHALLENGE]);
    await clock.advance(5_000);
    expect((await s2.read("notes/plan.md")).text).toBe(want);
  });

  it("C: polyglot ciphertext and forged or mutated epoch e+1 checkpoints are rejected before any CRDT import", async () => {
    const { clock, byz, peer, alice, sa, ea, ba } = await world(320);
    const bob = peer("bob", 322), mal = peer("mallory", 323);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/plan.md");
    await clock.advance(300);
    for (let i = 0; i < 5; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
    await sa.revoke(roomOf(sm).o.me.capId);
    await clock.advance(300);
    const ra = roomOf(sa), rb = roomOf(sb), e1 = ra.curEpoch, roomId = ra.o.roomId;
    const K = ra.keys(e1)!;
    const want = ea.text();
    const noteDocId = (sa as unknown as { rec: { noteDocId: Uint8Array } }).rec.noteDocId;
    const vvA = () => JSON.stringify([...(sa as unknown as { docs: { get(id: Uint8Array): LoroDoc } }).docs.get(noteDocId).oplogVersion().toJSON()]);

    // ---- (i) polyglot: authenticates under K_op[e+1] and under an attacker key K'; t_commit made for K' ----
    const kAtt = new Uint8Array(32).fill(0xa7), kcAtt = new Uint8Array(32).fill(0x5c), nonce = new Uint8Array(24).fill(3), opId = new Uint8Array(16).fill(0x42);
    const aad = W.encodeOpAad(W.FT.OP_DELTA, roomId, e1, opId, rb.o.me.capId, 0n, new Uint8Array(16), []);
    const ctTag = polyglot(K.K_op, kAtt, nonce, aad, 4, (b) => b.set(new TextEncoder().encode("EVIL polyglot!!!EVIL polyglot!!!").subarray(0, b.length)));
    const pt1 = xchacha20poly1305(K.K_op, nonce, aad).decrypt(ctTag), pt2 = xchacha20poly1305(kAtt, nonce, aad).decrypt(ctTag);
    expect(pt1.length).toBe(64); expect(pt2.length).toBe(64);
    expect(Buffer.from(pt1).equals(Buffer.from(pt2))).toBe(false);   // two keys, two plaintexts, one ciphertext
    const tCommit = C.commitTag(kcAtt, nonce, aad, ctTag.slice(-16));
    const sig = C.edSign(rb.o.me.seed, C.opSigMsg(aad, ctTag, tCommit));      // a writer signs it: sig passes everywhere
    const body = W.encodeClientOp({ opId, capId: rb.o.me.capId, lastSeq: 0n, chain16: new Uint8Array(16), parents: [], nonce, ctTag, tCommit, sig });
    const imp0 = importsOf(sa), vv0 = vvA(), log0 = byz.honest.room(sa.roomIdB64u)!.log.length;
    (rb as unknown as { send(t: number, b: Uint8Array, e?: number): number }).send(W.FT.OP_DELTA, body, e1);
    await clock.advance(200);
    expect(byz.honest.room(sa.roomIdB64u)!.log.length).toBe(log0 + 1);      // the blind relay sequenced it
    expect(alice.alerts()).toContain("ERR_COMMIT_MISMATCH");
    expect(importsOf(sa)).toBe(imp0);
    expect(vvA()).toBe(vv0);
    expect(ea.text()).toBe(want);

    // ---- (ii) epoch e+1 checkpoint attacks on three cold joiners ----
    const ro = (ra as unknown as { o: { compactSeqs?: number } }).o;
    ro.compactSeqs = 1;
    if (!byz.honest.room(sa.roomIdB64u)!.active) expect(await ra.commitCheckpoint()).toBe(true);
    await clock.advance(300);
    ro.compactSeqs = 1e9;
    const act = byz.honest.room(sa.roomIdB64u)!.active!;
    expect(act).not.toBeNull();
    const isCk = (f: Uint8Array) => W.decodeFrame(f).type === W.FT.SYNC_CHECKPOINT;
    const remake = (f: Uint8Array, edit: (sc: W.SyncCheckpoint) => W.SyncCheckpoint) => { const fr = W.decodeFrame(f); return W.encodeFrame(fr.type, fr.epoch, W.encodeSyncCheckpoint(edit(W.decodeSyncCheckpoint(fr.body))), fr.requestId); };
    // mutated keyed_state_digest (header bytes 109..140), signature left as it was
    byz.rewrite((v, f) => v === "dave-digest" && isCk(f) ? [remake(f, (sc) => { const h = sc.header.slice(); h[109] ^= 1; return { ...sc, header: h }; })] : [f]);
    // forged author signature: Mallory signs Alice's header
    byz.rewrite((v, f) => v === "dave-sig" && isCk(f) ? [remake(f, (sc) => ({ ...sc, authorSig: C.signCkptHeader(roomOf(sm).o.me.seed, sc.header) }))] : [f]);
    // a swapped blob that is valid AEAD and t_commit under K[e+1] (an insider sealed it), holding a doc that says EVIL
    const evil = new LoroDoc(); evil.getText("body").insert(0, "EVIL checkpoint"); evil.commit();
    const evilBlob = C.sealCheckpointBlob(K, roomId, act, C.encodeBundle([[noteDocId, evil.export({ mode: "snapshot" })]]), new Uint8Array(24).fill(8));
    expect(C.decodeBundle(C.openCheckpointBlob(K, roomId, act, evilBlob)).length).toBe(1);
    byz.httpRewrite((v, req, res) => v === "dave-blob" && req.method === "GET" && req.url.includes("/checkpoints/") ? { ...res, body: evilBlob, headers: { ...res.headers, "content-length": String(evilBlob.length) } } : res);

    for (const [name, code] of [["dave-digest", "ERR_RELAY_EQUIVOCATION"], ["dave-sig", "ERR_RELAY_EQUIVOCATION"], ["dave-blob", "ERR_COMMIT_MISMATCH"]] as const) {
      const d = peer(name, 330 + name.length);
      let sd: unknown = null;
      try { sd = await d.engine.mountShare(await sa.makeLink(3), `${name}/plan.md`); } catch { /* a mount that detaches during catch-up may reject */ }
      await clock.advance(1_000);
      expect(d.alerts(), name).toContain(code);
      const ck = (byz.seen.get(name) ?? []).filter(isCk).length;
      expect(ck, name).toBe(1);
      if (sd) {
        const txt = await (sd as { read(p: string): Promise<{ text: string }> }).read(`${name}/plan.md`).then((r) => r.text, () => "");
        expect(txt.includes("EVIL"), name).toBe(false);
        if (code === "ERR_RELAY_EQUIVOCATION") expect(importsOf(sd), name).toBe(0);
      }
      await d.engine.dispose();
    }
  });

  it("NEG-08: forged presence from a READ cap reporting a divergent chain raises no alert (a WRITE cap's does)", async () => {
    const { clock, peer, alice, sa, ea, ba } = await world(340);
    const bob = peer("bob", 342), reader = peer("reader", 343), mal = peer("mallory", 344);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    const sr = await reader.engine.mountShare(await sa.makeLink(1), "r/plan.md");
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/plan.md");
    await clock.advance(300);
    for (let i = 0; i < 8; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
    await clock.advance(500);
    const rb = roomOf(sb) as unknown as Room & { online: Map<string, number>; sendPresence(p: W.PresencePlain): void };
    expect(rb.head.seq).toBeGreaterThan(5n);
    const forged: W.PresencePlain = { colorIdx: 1, shape: 1, flags: 0, initials: "EV ", name: "evil", docId: new Uint8Array(16), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 30000, lastSeq: 5n, chain16: new Uint8Array(16).fill(0xee) };
    // sealed by hand: sendPresence fills last_seq and chain16 from the sender's own chain
    const forge = (sx: unknown) => { const r = roomOf(sx); (r as unknown as { send(t: number, b: Uint8Array, e?: number): number }).send(W.FT.EPHEMERAL, C.sealEphemeral(r.keys(r.curEpoch)!, r.o.roomId, r.o.me.capId, W.encodePresencePlain(forged), r.o.hedger), r.curEpoch); };
    const online0 = rb.online.size;
    forge(sr);
    await clock.advance(300);
    expect(rb.online.size).toBe(online0 + 1);                        // the reader's frame reached Bob and opened
    expect(bob.alerts()).toEqual([]);
    expect(alice.alerts()).toEqual([]);
    expect(sb.state).toBe("live");
    // control: the same plaintext from a WRITE cap is a 5.8 (b) fork report
    forge(sm);
    await clock.advance(300);
    expect(bob.alerts()).toContain("ERR_RELAY_EQUIVOCATION");
  });

  it("5.8 (b) stale epoch: a revoked writer's old-epoch presence reporting a divergent chain raises no alert and is not shown (design-gate reader 7)", async () => {
    const { clock, peer, alice, sa, ea, ba } = await world(350);
    const bob = peer("bob", 352), mal = peer("mallory", 354);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/plan.md");
    await clock.advance(300);
    for (let i = 0; i < 8; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
    await clock.advance(500);
    const rb = roomOf(sb) as unknown as Room & { online: Map<string, number>; onEphemeral(f: W.Frame): void; queryCaps(c: Uint8Array[]): Promise<unknown> };
    const rm = roomOf(sm); const malCap = rm.o.me.capId; const e0 = rm.curEpoch;
    await rb.queryCaps([malCap]); await clock.advance(100);          // Bob knows Mallory as a WRITE cap
    const forged: W.PresencePlain = { colorIdx: 1, shape: 1, flags: 0, initials: "EV ", name: "evil", docId: new Uint8Array(16), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 30000, lastSeq: 5n, chain16: new Uint8Array(16).fill(0xee) };
    const body = C.sealEphemeral(rm.keys(e0)!, rm.o.roomId, malCap, W.encodePresencePlain(forged), rm.o.hedger);
    await sa.revoke(malCap); await clock.advance(300);
    expect(rb.curEpoch).toBe(e0 + 1);
    const online0 = rb.online.size;
    rb.onEphemeral({ type: W.FT.EPHEMERAL, epoch: e0, requestId: 0, body });   // relay replays it
    await clock.advance(300);
    expect(bob.alerts()).not.toContain("ERR_RELAY_EQUIVOCATION");
    expect(sb.state).toBe("live");
    expect(rb.online.size).toBe(online0);
    expect(alice.alerts()).toEqual([]);
  });

  for (const [withheld, forged] of [[true, false], [false, false], [true, true]] as const) it(`5.8 (a) after a checkpoint join: a relay that withholds Bob's op and re-sequences his next one ${forged ? "with a forged signature raises ERR_SIG_INVALID, no ERR_RELAY_EQUIVOCATION, no state change (5.7 order, design-gate C32)" : withheld ? "raises ERR_RELAY_EQUIVOCATION" : "(control: nothing withheld) raises no ERR_RELAY_EQUIVOCATION"}`, async () => {
    const { MemRelay } = await import("../harness/index.js");
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 701, { name: "alice" });
    const sa = await alice.engine.createShare("notes/a.md", "note"); await clock.advance(100);
    const bob = makePeer(relay, clock, 702, { name: "bob" });
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/a.md"); await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/a.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/a.md", eb);
    for (let i = 0; i < 6; i++) { type(ea, ba, `a${i} `); type(eb, bb, `b${i} `); await clock.advance(50); }
    await clock.advance(500);
    const ra = roomOf(sa) as Room & { o: { compactSeqs?: number } };
    ra.o.compactSeqs = 1; expect(await ra.commitCheckpoint()).toBe(true); ra.o.compactSeqs = 1e9; await clock.advance(500);
    const carol = makePeer(relay, clock, 703, { name: "carol" });
    const sc = await carol.engine.mountShare(await sa.makeLink(3), "c/a.md"); await clock.advance(1000);
    const rc = roomOf(sc) as Room & { contStart: bigint; onEntry(e: W.SequencedEntry): Promise<void> };
    expect(rc.contStart > 1n).toBe(true);                        // joined from the checkpoint, not from seq 1
    // Carol verifies two ops of Bob's after the checkpoint: the second names the first as parent, so Bob's next parent
    // lies inside Carol's verified range (ops sent before an ack share a parent, so one op alone sets no floor)
    type(eb, bb, "seen "); await clock.advance(300); type(eb, bb, "again "); await clock.advance(300);
    expect(rc.head.seq).toBe(ra.head.seq);
    carol.transport.blackhole = true;
    const bobOps: Uint8Array[] = [];
    relay.inTap = (_c, m) => { const f = W.decodeFrame(m); if (f.type === W.FT.OP_DELTA) bobOps.push(f.body); };
    if (withheld) { type(eb, bb, "X "); await clock.advance(300); }   // X: never shown to Carol
    type(eb, bb, "Y "); await clock.advance(300);                      // Y names X (or Carol's head) as parent
    relay.inTap = undefined as never;
    let y = bobOps.at(-1)!;
    if (forged) { const op = W.decodeClientOp(y); const sig = op.sig.slice(); sig[0]! ^= 1; y = W.encodeClientOp({ ...op, sig }); }
    const prevAuthor = new Map((rc as unknown as { authorPrev: Map<string, bigint> }).authorPrev);
    const seq = rc.head.seq + 1n;
    await rc.onEntry({ seq, prevChainHash: rc.head.hash, chainHash: C.chainHash(rc.head.hash, seq, rc.curEpoch, W.FT.OP_DELTA, y), tsMs: BigInt(clock.now()), entryType: W.FT.OP_DELTA, epoch: rc.curEpoch, entry: y });
    if (forged) {
      expect(carol.alerts()).toContain("ERR_SIG_INVALID");
      expect(carol.alerts()).not.toContain("ERR_RELAY_EQUIVOCATION");  // before: detached on the parent check before the sig ran
      expect((rc as unknown as { authorPrev: Map<string, bigint> }).authorPrev).toEqual(prevAuthor);
    } else if (withheld) expect(carol.alerts()).toContain("ERR_RELAY_EQUIVOCATION");   // before: contStart > 1 disabled (a)
    else expect(carol.alerts()).toEqual([]);
  });
});
