// C15: every remote import path applies the pre-import guard before Loro decodes or merges attacker bytes.
// The crafted input is a real compressed 2,000,000-op snapshot (about 16 KB): small enough to carry in one entry, past
// the 1 Mi-op floor and the measured ops-per-byte bound (125 ops/B), so an unguarded path imports it and a guarded path rejects it.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet } from "../../../packages/core/src/doc/docs.js";
import { scratchJudge } from "../../../packages/core/src/doc/inspect.js";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { cat, zeros } from "../../../packages/core/src/util/bytes.js";
import { FakeClock, MemRelay, makePeer } from "../harness/index.js";

function hugeSnapshot(): Uint8Array {
  const d = new LoroDoc(); d.setPeerId(78n);
  d.getText("body").insert(0, "x".repeat(2_000_000)); d.commit();
  const u = d.export({ mode: "snapshot" });
  d.free();
  expect(u.length).toBeLessThan(32_000);
  return u;
}
function docId(n: number): Uint8Array { const b = zeros(16); b[15] = n; return b; }
function mkDocs(io?: ConstructorParameters<typeof DocSet>[1] extends never ? never : { getSnap(k: string): Promise<Uint8Array | null>; putSnap(k: string, v: Uint8Array): Promise<void>; getPend(k: string): Promise<Uint8Array[] | null>; putPend(k: string, v: Uint8Array[]): Promise<void>; delPend(k: string): Promise<void> }) {
  const d = new DocSet(11n, { localUpdate() {}, changed() {}, mintPeer: (old) => old + 1000n });
  if (io) d.io = io;
  return d;
}
const memIO = () => {
  const snaps = new Map<string, Uint8Array>(), pend = new Map<string, Uint8Array[]>();
  return {
    async getSnap(k: string) { return snaps.get(k) ?? null; }, async putSnap(k: string, v: Uint8Array) { snaps.set(k, v); },
    async getPend(k: string) { return pend.get(k) ?? null; }, async putPend(k: string, v: Uint8Array[]) { pend.set(k, v); }, async delPend(k: string) { pend.delete(k); },
  };
};

describe("remote import guard coverage", () => {
  it("DocSet hot and checkpoint snapshot imports reject the crafted blob before import", () => {
    const docs = mkDocs(), id = docId(1), snap = hugeSnapshot();
    expect(() => docs.importRemote(id, snap, false)).toThrow(/op span/);
    expect(docs.get(id).getText("body").length).toBe(0);
    expect(() => docs.importSnapshot(id, snap)).toThrow(/op span/);
    expect(docs.get(id).getText("body").length).toBe(0);
  });

  it("cold pending hydration is bounded before its deferred import", () => {
    const docs = mkDocs(memIO()), id = docId(2), snap = hugeSnapshot();
    expect(() => docs.importRemote(id, snap, false)).toThrow(/op span/);
    let len = -1;
    try { len = docs.get(id).getText("body").length; } catch { len = 0; }
    expect(len).toBe(0);
  });

  it("scratch judging rejects the crafted blob without importing it into the fork", () => {
    const base = new LoroDoc();
    let seen: { error?: boolean; changes: unknown } | null = null;
    scratchJudge(base, [hugeSnapshot()], (_i, sc) => { seen = { error: sc.error, changes: sc.changes }; return true; });
    expect(seen!.error).toBe(true);
    expect(seen!.changes).toBeNull();
    expect(base.oplogVersion().toJSON().size).toBe(0);
    base.free();
  });

  it("checkpoint attestation treats the crafted bundle snapshot as a dispute, not attestable state", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 910);
    const sa = await alice.engine.createShare("notes", "folder"); await clock.advance(200);
    const room = (sa as unknown as { room: never }).room as unknown as {
      curEpoch: number; keys(e: number): C.EpochKeys | null; fingerprintAt(seq?: bigint): Uint8Array;
      o: { roomId: Uint8Array; me: { capId: Uint8Array } };
      send(t: number, b: Uint8Array, e?: number): void;
      fetchCheckpoint(h: W.CheckpointHeader, keys: C.EpochKeys): Promise<Array<[Uint8Array, Uint8Array]> | null>;
      attestWith(id: Uint8Array, q: W.CheckpointHeader): Promise<void>;
    };
    const keys = room.keys(room.curEpoch);
    expect(keys).not.toBeNull();
    const ckptId = zeros(16); ckptId[15] = 9;
    const q: W.CheckpointHeader = {
      epoch: room.curEpoch, roomId: room.o.roomId, checkpointId: ckptId, prevCheckpointId: zeros(16), coversSeq: 0n,
      coversChainHash: zeros(32), keyedStateDigest: C.keyedStateDigest(keys!.K_commit, room.fingerprintAt(0n)),
      blobId: zeros(16), blobSha256: zeros(32), blobLen: 0n, authorCapId: room.o.me.capId,
    };
    const sent: number[] = [];
    room.send = (t) => { sent.push(t); };
    room.fetchCheckpoint = async () => [[docId(3), hugeSnapshot()]];
    await room.attestWith(ckptId, q);
    expect(sent).toEqual([W.FT.CHECKPOINT_DISPUTE]);
  });

  it("proposal projection and acceptance reject a compressed huge-op proposal", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 911);
    const sa = await alice.engine.createShare("notes", "folder"); await clock.advance(200);
    const inner = sa as unknown as { docIdFor(path: string, create: boolean): Uint8Array; keepProposal(id: Uint8Array, blob: Uint8Array): void; room: { submit(plain: Uint8Array): Promise<unknown> } };
    const pid = zeros(16); pid[15] = 77;
    const blob = cat(pid, Uint8Array.of(1), W.encodeCanonVV([]), hugeSnapshot());
    inner.keepProposal(inner.docIdFor("notes/a.md", true), blob);   // agentEdit does this local half before room.submit
    await inner.room.submit(C.opPlain(inner.docIdFor("notes/a.md", true), 2, blob));
    await clock.advance(1500);
    const props = sa.proposals("notes/a.md");
    expect(props.length).toBe(1);
    expect(props[0]!.text).toBeUndefined();
    expect(sa.proposalText?.("notes/a.md", props[0]!.pidHex)).toBeUndefined();
    await expect(sa.acceptProposal("notes/a.md", props[0]!.pidHex)).rejects.toThrow(/import guard|no such pending/);
  });
});
