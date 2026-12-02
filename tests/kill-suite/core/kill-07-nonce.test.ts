// KILL-07 core half (04 section 3, SPEC 5.5, ADR-07, FM-09): Laptop-1 joins a room and sends 10 ops; the user copies
// `.obsidian` to Laptop-2. Keys and counters live in KeyPort/StorePort, never in data.json, so Laptop-2 is a separate
// device (own secret, own invite). Each laptop then makes 5,000 ops offline and 5,000 presence frames live, with the
// RandomPort returning only zeros: 20,000 frames, 20,000 unique (epoch, nonce). Harsher case: the whole device state
// (KeyPort + StorePort, a disk image) is cloned, zero RNG on both: no nonce is reused for two different ciphertexts.
import { describe, expect, it } from "vitest";
import * as W from "@obsidian-mp/core/wire";
import { createEngine, type ShareHandle, type BoundDoc } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer, MemEditor, MemKeys, MemStore, MemTransport, SeededRng, zeroRng } from "../harness/index.js";
import type { RandomPort } from "@obsidian-mp/core";

/** A device whose CSPRNG works at setup (device keys, peer ids) and later returns only zeros. */
const breakable = (seed: number) => { const inner = new SeededRng(seed); const r = { broken: false, fill(b: Uint8Array) { if (r.broken) b.fill(0); else inner.fill(b); } }; return r as RandomPort & { broken: boolean }; };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

function census(relay: MemRelay) {
  const seen = new Map<string, string>(); let frames = 0, reuse = 0, sameCt = 0;
  relay.inTap = (_c, msg) => {
    let f: W.Frame; try { f = W.decodeFrame(msg); } catch { return; }
    let nonce: Uint8Array, ct: Uint8Array;
    if (f.type === W.FT.OP_DELTA) { const b = W.decodeClientOp(f.body); nonce = b.nonce; ct = b.ctTag; }
    else if (f.type === W.FT.EPHEMERAL) { const b = W.decodeEphemeral(f.body); nonce = b.nonce; ct = b.ct; }
    else return;
    frames++;
    const k = `${f.epoch}:${hex(nonce)}`, c = hex(ct);
    const prior = seen.get(k);
    if (prior === undefined) seen.set(k, c); else if (prior === c) sameCt++; else reuse++;
  };
  return { get frames() { return frames; }, get unique() { return seen.size; }, get reuse() { return reuse; }, get sameCt() { return sameCt; } };
}
async function typeN(b: BoundDoc, e: MemEditor, n: number, tag: string) {
  for (let i = 0; i < n; i++) { const at = e.doc.length; b.local([{ from: at, to: at, insert: tag }]); e.doc += tag; }
}
/** Both laptops type one char each per 17 ms (inside the 60 OP/s bucket), so every edit leaves as its own frame
 *  (queued back-to-back edits coalesce into one op, 4.4). */
async function typePaced(clock: FakeClock, n: number, ...ws: Array<[BoundDoc, MemEditor, string]>) {
  for (let i = 0; i < n; i++) { for (const [b, e, tag] of ws) { const at = e.doc.length; b.local([{ from: at, to: at, insert: tag }]); e.doc += tag; } await clock.advance(17); }
}

describe("KILL-07 nonce uniqueness under zero RNG", () => {
  it("copied .obsidian: two laptops, 20,000 frames, 20,000 unique (epoch, nonce)", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 1);
    const sa = await alice.engine.createShare("notes/n.md", "note"); await clock.advance(100);
    const r1 = breakable(2), r2 = breakable(3);
    const l1 = makePeer(relay, clock, 2, { random: r1, name: "Laptop" });
    const s1 = await l1.engine.mountShare(await sa.makeLink(3), "notes/n.md"); await clock.advance(300);
    const e1 = new MemEditor(new Uint8Array(16)); const b1 = await s1.bind("notes/n.md", e1);
    await typeN(b1, e1, 10, "a"); await clock.advance(300);
    // data.json copied: share records only; keys are device-isolated, so Laptop-2 joins as its own device
    const l2 = makePeer(relay, clock, 3, { random: r2, name: "Laptop" });
    const s2 = await l2.engine.mountShare(await sa.makeLink(3), "notes/n.md"); await clock.advance(300);
    const e2 = new MemEditor(new Uint8Array(16), e1.doc); const b2 = await s2.bind("notes/n.md", e2); e2.doc = (await s2.read("notes/n.md")).text;
    r1.broken = true; r2.broken = true;   // from here every RandomPort draw is zeros
    const c = census(relay);
    for (const p of [l1, l2]) { p.transport.offline = true; for (const s of p.transport.sockets) s.close(1006); }
    await clock.advance(100);
    await typeN(b1, e1, 50, "x"); await typeN(b2, e2, 50, "y");   // queued offline: these coalesce on reconnect
    for (const p of [l1, l2]) p.transport.offline = false;
    await l1.engine.resume(); await l2.engine.resume();
    while (s1.state !== "live" || s2.state !== "live") await clock.advance(50);
    await typePaced(clock, 5000, [b1, e1, "x"], [b2, e2, "y"]);   // 10,000 op frames
    // presence at 25 Hz per laptop (under the 30/s bucket): 10,000 EPHEMERAL frames
    for (let i = 0; i < 5000; i++) { b1.presence({ anchor: i % 50, head: i % 50 }); b2.presence({ anchor: i % 50, head: i % 50 }); await clock.advance(40); }
    await clock.advance(5000);
    expect(c.frames).toBeGreaterThanOrEqual(20_000);   // a RATE_LIMITED resend re-encrypts: a fresh frame, a fresh nonce
    expect(c.unique).toBe(c.frames);
    expect(c.reuse).toBe(0);
    expect((await sa.read("notes/n.md")).text.length).toBe(10 + 10_100);
    // FM-09 core half: nothing secret outside KeyPort/StorePort (the plugin's data.json gets only share records)
    expect([...l1.store.keys("nonce")].length).toBe(1);
    // timeout 900s (PKT-2; was 300s, pre-B5 runs took 115s). Cause found in the v0.2 merge (RECEIPTS.md, kill-07
    // cause): the B5 admission claim draws from the seeded RNG, so the two laptops get other Loro peer ids. The
    // dumped updates replay 5x slower with the same bytes and text (2.4 s vs 0.48 s): Loro 1.19.1 orders concurrent
    // inserts at one spot by peer id, and one order costs a third replica far more per import. Not a harness artifact.
  }, 900_000);

  it("cloned device image, zero RNG: 0 nonces reused across different ciphertexts", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 1);
    const sa = await alice.engine.createShare("notes/n.md", "note"); await clock.advance(100);
    const l1 = makePeer(relay, clock, 2, { random: zeroRng, name: "Laptop" });
    const s1 = await l1.engine.mountShare(await sa.makeLink(3), "notes/n.md"); await clock.advance(300);
    const e1 = new MemEditor(new Uint8Array(16)); const b1 = await s1.bind("notes/n.md", e1);
    await typeN(b1, e1, 10, "a"); await clock.advance(300);
    await l1.engine.suspend();
    const keys = new MemKeys(); keys.m = new Map([...l1.keys.m].map(([k, v]) => [k, v.slice()]));
    const store = new MemStore(); store.m = new Map([...l1.store.m].map(([k, v]) => [k, v.slice()]));
    const t2 = new MemTransport(relay);
    const eng2 = createEngine({ transport: t2, keys, store, clock, random: zeroRng, platform: "node", relayUrl: "ws://relay", deviceName: "Laptop" });
    const alerts: string[] = []; eng2.on("alert", (e) => alerts.push((e as { alert: { code: string } }).alert.code));
    const c = census(relay);
    await l1.engine.resume(); await eng2.resume(); await clock.advance(500);
    expect(alerts).toContain("ERR_CSPRNG_FAULT");
    const s2 = eng2.shares()[0] as ShareHandle;
    const e2 = new MemEditor(new Uint8Array(16)); const b2 = await s2.bind("notes/n.md", e2);
    await typePaced(clock, 1000, [b1, e1, "x"], [b2, e2, "y"]);
    for (let i = 0; i < 1000; i++) { b1.presence({ anchor: i % 7, head: i % 7 }); b2.presence({ anchor: i % 7, head: i % 7 }); await clock.advance(40); }
    await clock.advance(5000);
    expect(c.frames).toBeGreaterThanOrEqual(4000);
    expect(c.reuse).toBe(0);
  }, 300_000);

  it("wraps, prev_key_box and checkpoint blobs are hedged too (5.5): zero RNG, 3 rotations and 2 checkpoints, every nonce unique and non-zero, the blob hedge over the padded bundle", async () => {
    const C = await import("@obsidian-mp/core/crypto");
    const { createHash } = await import("node:crypto"); const sha = (b: Uint8Array) => hex(new Uint8Array(createHash("sha256").update(b).digest()));
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const ra = breakable(41);
    const alice = makePeer(relay, clock, 41, { random: ra });
    const sa = await alice.engine.createShare("notes/r.md", "note"); await clock.advance(100);
    const bob = makePeer(relay, clock, 42);
    await bob.engine.mountShare(await sa.makeLink(3), "b/r.md"); await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/r.md", ea);
    const nonces: string[] = [];
    relay.inTap = (_c, msg) => {
      let f: W.Frame; try { f = W.decodeFrame(msg); } catch { return; }
      if (f.type !== W.FT.EPOCH_ROTATE) return;
      const rec = W.decodeEpochRecord(f.body);
      for (const w of rec.wraps) nonces.push(hex(w.nonce));
      nonces.push(hex(rec.prevKeyBox.nonce));
    };
    const room = (sa as unknown as { room: { o: { hedger: { keepLog: boolean; log: Array<{ epoch: number; frameType: number; ptSha256: Uint8Array; nonce: Uint8Array }> }; roomId: Uint8Array; compactSeqs?: number }; commitCheckpoint(): Promise<boolean>; keys(e: number): unknown; curEpoch: number } }).room;
    room.o.hedger.keepLog = true;
    ra.broken = true;
    for (let k = 0; k < 3; k++) { await sa.rotate(); await clock.advance(300); }
    expect(nonces.length).toBe(3 * 3);                          // 2 wraps + 1 prev_key_box per rotation
    expect(nonces.filter((n) => /^0+$/.test(n))).toEqual([]);   // before: all-zero 24-byte nonces under zero RNG
    expect(new Set(nonces).size).toBe(nonces.length);
    for (let k = 0; k < 2; k++) {
      const at = ea.doc.length; ba.local([{ from: at, to: at, insert: `edit ${k}\n` }]); ea.doc += `edit ${k}\n`; await clock.advance(300);
      room.o.compactSeqs = 1; expect(await room.commitCheckpoint()).toBe(true); room.o.compactSeqs = 1e9; await clock.advance(300);
    }
    const blobs = [...relay.room(sa.roomIdB64u)!.ckptBlobs.entries()];
    // rotations also trigger elections (5.11), so more checkpoints than the 2 forced ones exist; alice's are the
    // blobs whose nonce is in her hedge log
    const hedges = room.o.hedger.log.filter((l) => l.frameType === 0x30);
    expect(hedges.length).toBeGreaterThanOrEqual(2);
    expect(new Set(blobs.map(([, b]) => hex(b.data.slice(0, 24)))).size).toBe(blobs.length);
    let mine = 0;
    for (const [k, { data }] of blobs) {
      const n = data.slice(0, 24); expect(/^0+$/.test(hex(n))).toBe(false);
      const h = hedges.find((x) => hex(x.nonce) === hex(n)); if (!h) continue; mine++;
      const bundle = C.openCheckpointBlob(room.keys(h.epoch) as never, room.o.roomId, Uint8Array.from(Buffer.from(k, "hex")), data);
      expect(hex(h.ptSha256)).toBe(sha(C.pad(bundle, C.ckptBucket(bundle.length))));   // before: SHA256(covers_chain_hash)
    }
    expect(mine).toBe(hedges.length);
    expect(alice.alerts().filter((a) => a !== "ERR_CSPRNG_FAULT")).toEqual([]);
  });
});
