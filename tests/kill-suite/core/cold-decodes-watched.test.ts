// SPEC 4.3 item 5 (design-gate C11 on a12185f): every header decode of remote bytes runs in the watched window. Before:
// a cold doc's queued update whose op was already quarantined (remoteImport returned false), or that the reused-OpId
// guard dropped, was decoded once more outside the window (isSnapshotBlob) to ask whether it was a checkpoint
// snapshot. After: the queue records that when the bytes arrive (importSnapshot), and hydration decodes nothing unwatched.
import { describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ inWin: false, outside: 0 }));
vi.mock("loro-crdt", async (orig) => {
  const m = (await orig()) as Record<string, unknown>;
  const real = m.decodeImportBlobMeta as (u: Uint8Array, c: boolean) => unknown;
  return { ...m, decodeImportBlobMeta: (u: Uint8Array, c: boolean) => { if (!st.inWin) st.outside++; return real(u, c); } };
});

import { LoroDoc } from "loro-crdt";
import { DocSet } from "../../../packages/core/src/doc/docs.js";
import { zeros } from "../../../packages/core/src/util/bytes.js";

const upd = (peer: bigint, text: string) => { const d = new LoroDoc(); d.setPeerId(peer); d.getText("body").insert(0, text); d.commit(); const u = d.export({ mode: "update" }); d.free(); return u; };
const snapOf = (peer: bigint, text: string) => { const d = new LoroDoc(); d.setPeerId(peer); d.getText("body").insert(0, text); d.commit(); const u = d.export({ mode: "snapshot" }); d.free(); return u; };
// a valid header with a broken checksum (bytes 16-19): decodeImportBlobMeta(u, false) passes, doc.import throws
const corrupt = (u: Uint8Array) => { const c = u.slice(); c[16] ^= 0xff; return c; };
const OH1 = "11".repeat(32), OH2 = "22".repeat(32), OH3 = "33".repeat(32);

function world(quarantined: Set<string>) {
  const lost: string[] = [], rejected: string[] = [];
  const docs = new DocSet(11n, {
    localUpdate() {}, changed() {}, mintPeer: (old) => old + 1000n,
    remoteImport: (oh, run) => { if (quarantined.has(oh)) return false; st.inWin = true; try { run(); } finally { st.inWin = false; } return true; },
    lostCheckpoint: (_id, oh) => { lost.push(oh); },
    rejectRemote: (_id, oh) => { rejected.push(oh ?? "?"); },
  });
  const snap = new Map<string, Uint8Array>(), pend = new Map<string, Uint8Array[]>();
  docs.io = { async getSnap(k) { return snap.get(k) ?? null; }, async putSnap(k, v) { snap.set(k, v); }, async getPend(k) { return pend.get(k) ?? null; }, async putPend(k, v) { pend.set(k, v); }, async delPend(k) { pend.delete(k); } };
  return { docs, lost, rejected };
}

describe("a cold doc's hydration decodes no remote bytes outside the watched window (C11)", () => {
  it("a quarantined queued update is skipped without a decode", () => {
    const { docs, lost } = world(new Set([OH1]));
    const id = zeros(16); id[15] = 7;
    docs.importRemote(id, upd(5n, "evil"), false, OH1);
    docs.importRemote(id, upd(6n, "ok"), false, OH2);
    st.outside = 0;
    const d = docs.get(id);
    expect(st.outside).toBe(0);
    expect(d.getText("body").toString()).toBe("ok");
    expect(lost).toEqual([]);
  });

  it("a guard-dropped queued update is reported without a decode outside the window", () => {
    const { docs, rejected } = world(new Set());
    const id = zeros(16); id[15] = 8;
    docs.importRemote(id, upd(5n, "first"), false, OH1);
    docs.importRemote(id, upd(5n, "other"), false, OH2);      // reuses peer 5's OpIds from counter 0
    st.outside = 0;
    docs.get(id);
    expect(st.outside).toBe(0);
    expect(rejected).toEqual([OH2]);
  });

  it("negative control: a quarantined checkpoint snapshot queued on a cold doc still fails the share", () => {
    const { docs, lost } = world(new Set([OH3]));
    const id = zeros(16); id[15] = 9;
    docs.importRemote(id, upd(6n, "x"), false, OH2);
    docs.importSnapshot(id, snapOf(5n, "checkpoint"), OH3);
    st.outside = 0;
    docs.get(id);
    expect(lost).toEqual([OH3]);
    expect(st.outside).toBe(0);
  });

  // design-gate C18/U1 on 93fbc8c: a non-trap doc.import error in a cold doc's hydration was swallowed (rejected [],
  // lost []): the corrupt update stayed in confirmed_vv and a corrupt checkpoint hydrated an empty doc, unlike hot
  it("C18: a corrupt queued update is rejected at hydration, as on the hot path", () => {
    const { docs, rejected, lost } = world(new Set());
    const id = zeros(16); id[15] = 10;
    docs.importRemote(id, upd(6n, "ok"), false, OH1);
    docs.importRemote(id, corrupt(upd(5n, "bad")), false, OH2);
    const d = docs.get(id);
    expect(rejected).toEqual([OH2]);
    expect(lost).toEqual([]);
    expect(d.getText("body").toString()).toBe("ok");
  });

  it("C18: a corrupt queued checkpoint snapshot fails the share", () => {
    const { docs, lost, rejected } = world(new Set());
    const id = zeros(16); id[15] = 11;
    docs.importRemote(id, upd(6n, "x"), false, OH1);
    docs.importSnapshot(id, corrupt(snapOf(5n, "checkpoint")), OH3);
    docs.get(id);
    expect(lost).toEqual([OH3]);
    expect(rejected).toEqual([]);
  });

  // design-gate U3 on 93fbc8c: allSnapshots (the checkpoint bundle) dropped a cold doc's bad queued update without the
  // report, so confirmed_vv (and keyed_state_digest) kept an op the bundle left out
  it("U3: allSnapshots reports a cold doc's guard-dropped or corrupt queued update once", async () => {
    const { docs, rejected } = world(new Set());
    const id = zeros(16); id[15] = 12;
    docs.importRemote(id, upd(5n, "first"), false, OH1);
    docs.importRemote(id, upd(5n, "other"), false, OH2);      // reuses peer 5's OpIds
    docs.importRemote(id, corrupt(upd(7n, "bad")), false, OH3);
    const out = await docs.allSnapshots();
    expect(rejected.sort()).toEqual([OH2, OH3]);
    const t = new LoroDoc(); t.import(out.find(([d]) => d[15] === 12)![1]);
    expect(t.getText("body").toString()).toBe("first"); t.free();
  });

  it("negative control: allSnapshots of a clean cold doc reports nothing", async () => {
    const { docs, rejected, lost } = world(new Set());
    const id = zeros(16); id[15] = 13;
    docs.importRemote(id, upd(5n, "a"), false, OH1);
    docs.importRemote(id, upd(6n, "b"), false, OH2);
    await docs.allSnapshots();
    expect(rejected).toEqual([]); expect(lost).toEqual([]);
  });
});
