// Scenario of kill-10-crash-cas.test.ts (spec arm there, null arm in mutants.test.ts).
import { expect } from "vitest";
import * as W from "../../../../packages/core/src/wire/index.js";
import * as C from "../../../../packages/core/src/crypto/index.js";
import type { HttpReq, HttpRes, ShareHandle } from "@obsidian-mp/core";
import { makeWorld, diskOf, SeededRng, type Device } from "../../harness/index.js";

type RoomI = { o: { roomId: Uint8Array; me: { seed: Uint8Array } }; keys(e: number): C.EpochKeys | null };
const roomOf = (s: ShareHandle) => (s as unknown as { room: RoomI }).room;
const docIdOf = (s: ShareHandle, abs: string): Uint8Array | null => { try { return (s as unknown as { docIdFor(p: string, c: boolean): Uint8Array }).docIdFor(abs, false); } catch { return null; } };
const blobsOf = (s: ShareHandle) => (s as unknown as { docs: { index(): { getMap(n: string): { keys(): string[] } } } }).docs.index().getMap("blobs").keys();
const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
const eqB = (a: Uint8Array | null, b: Uint8Array) => !!a && a.length === b.length && a.every((x, i) => x === b[i]);

function png(len: number, seed: number): Uint8Array {
  const b = new Uint8Array(len); new SeededRng(seed).fill(b);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);   // signature + IHDR
  return b;
}
function longSpec(): string {
  const out: string[] = ["# LongSpec", ""];
  for (let i = 0; out.join("\n").length < 64 * 1024 - 80; i++) out.push(`${i}. The relay never sees plaintext; requirement ${i} holds under partition and rejoin.`);
  return out.join("\n") + "\n";
}
const note2k = (n: string) => { let s = `# ${n}\n\n`; for (let i = 0; s.length < 2048 - 40; i++) s += `${n} line ${i}: offline edits merge without loss.\n`; return s; };

/** Bob's network: hold the first frame carrying a body op of `docId()` and everything after it, release after `ms`. */
function holdBody(w: Awaited<ReturnType<typeof makeWorld>>, bob: Device, alice: Device, docId: () => Uint8Array | null, ms: number) {
  const st = { held: 0, start: 0, releasedAt: 0, holding: false, armed: true };
  const q: Array<() => void> = [];
  const r = roomOf(alice.share); const alicePub = C.edPub(r.o.me.seed);
  const isBody = (f: Uint8Array) => {
    const id = docId(); if (!id) return false;
    let fr: ReturnType<typeof W.decodeFrame>; try { fr = W.decodeFrame(f); } catch { return false; }
    const entries = fr.type === W.FT.OP_FANOUT ? [W.decodeSeqEntry(fr.body)] : fr.type === W.FT.OP_BATCH ? W.decodeOpBatch(fr.body) : [];
    for (const e of entries) {
      if (e.entryType !== 0x10) continue;
      const k = r.keys(e.epoch); if (!k) continue;
      try { if (eqB(C.openOp(e.entry, e.entryType, r.o.roomId, k, alicePub).docId, id)) return true; } catch { /* other author */ }
    }
    return false;
  };
  bob.peer.transport.inLag = (deliver, f) => {
    if (!st.holding && st.armed && isBody(f)) {
      st.holding = true; st.armed = false; st.start = w.clock.now();
      w.clock.setTimeout(() => { st.holding = false; st.releasedAt = w.clock.now(); while (q.length) q.shift()!(); }, ms);
    }
    if (st.holding) { st.held++; q.push(deliver); } else deliver();
  };
  return st;
}

type Mutant = "noIntent" | "noMatGate" | "noBlobVerify";
/** Phase failures carry their phase name so a null arm can show which defence it broke. */
async function phase(name: string, f: () => Promise<void>) { try { await f(); } catch (e) { throw new Error(`[${name}] ${(e as Error).message}`); } }

export async function scenario(mutant?: Mutant) {
    const files: Record<string, string | Uint8Array> = { "LongSpec.md": longSpec() };
    for (let i = 1; i <= 24; i++) files[`Notes/N${String(i).padStart(2, "0")}.md`] = `# N${i}\n\nBody ${i}.\n`;
    const diagram = png(120 * 1024, 1);
    files["img/diagram.png"] = diagram;
    for (let i = 2; i <= 5; i++) files[`img/p${i}.png`] = png(8 * 1024 + i, i);
    const w = await makeWorld({ files, seed: 10 });
    const [alice, bob] = w.dev;
    const arm = () => { if (mutant) diskOf(bob.share).h.mutant = { [mutant]: true }; };
    arm();
    await w.settle(5000);
    expect(alice.share.files().length).toBe(30);
    expect(bob.share.files().length).toBe(30);
    expect(eqB(await bob.vfs.read(bob.path("img/diagram.png")), diagram)).toBe(true);
    for (let i = 2; i <= 5; i++) expect(eqB(await bob.vfs.read(bob.path(`img/p${i}.png`)), files[`img/p${i}.png`] as Uint8Array)).toBe(true);
    expect(blobsOf(alice.share).length).toBe(5);
    expect(bob.text("LongSpec.md")).toBe(files["LongSpec.md"]);

    // ---- 1. torn write + hard kill ----
    const spec2 = (files["LongSpec.md"] as string) + "Appendix: crash recovery restores from the CRDT.\n";
    let maxHoldMs = 0, tMat = 0, gets = 0; const faults: string[] = []; const diagram2 = png(120 * 1024, 77);
    let st!: ReturnType<typeof holdBody>;
    await phase("crash", async () => {
    bob.vfs.tearNext(bob.path("LongSpec.md"), 4096);
    alice.vfs.externalWrite(alice.path("LongSpec.md"), spec2);
    let torn = false;
    for (let t = 0; t < 10_000 && !torn; t += 50) { await w.clock.advance(50); torn = (await bob.vfs.read(bob.path("LongSpec.md")))?.length === 4096; }
    expect(torn).toBe(true);
    const roomB = bob.share.roomIdB64u;
    await bob.crash(); arm();
    await w.settle(5000);
    expect(bob.text("LongSpec.md")).toBe(spec2);                        // all 64 KB back, from the CRDT
    expect(alice.text("LongSpec.md")).toBe(spec2);                      // 0 deletes reached Alice
    expect((await alice.share.read(alice.path("LongSpec.md"))).text).toBe(spec2);
    expect(diskOf(bob.share).stats.treeDeletes).toBe(0);
    expect(bob.share.files().length).toBe(30);
    const attic = await bob.peer.store.get("attic", `${roomB}:index`);
    expect(attic && (JSON.parse(new TextDecoder().decode(attic)) as Array<[string, number]>).some((e) => e[1] === 4096)).toBe(true);
    expect(bob.vfs.paths().filter((p) => p.includes("conflict"))).toEqual([]);

    });

    // ---- 2. tree before body: 0-byte guard, with a branch fork in the window ----
    await phase("0-byte", async () => {
    const n17 = alice.path("New/Note17.md");
    st = holdBody(w, bob, alice, () => docIdOf(alice.share, n17), 10_000);
    const newNotes: Record<string, string> = {};
    for (let i = 1; i <= 20; i++) newNotes[`New/Note${String(i).padStart(2, "0")}.md`] = note2k(`Note${i}`);
    for (const [rel, body] of Object.entries(newNotes)) { alice.vfs.externalWrite(alice.path(rel), body); await w.clock.advance(20); }
    let sawTreeEarly = false, forked = false;
    const bobLog0 = bob.vfs.log.length;
    for (let t = 0; t < 30_000; t += 100) {
      await w.clock.advance(100);
      if (st.holding) {
        maxHoldMs = w.clock.now() - st.start;
        if (bob.share.files().includes("New/Note17.md")) sawTreeEarly = true;
        expect(bob.text("New/Note17.md")).toBeNull();                   // never a 0-byte placeholder
        if (bob.share.files().includes("New/Note17.md")) expect(bob.share.fileState(bob.path("New/Note17.md"))).not.toBe("CLEAN");
        if (!forked && bob.text("New/Note05.md") === newNotes["New/Note05.md"]) {
          bob.vfs.externalWrite(bob.path("New/Note05.md"), newNotes["New/Note05.md"] + "Bob: edited during the race.\n"); forked = true;
        }
      }
      if (st.releasedAt && bob.text("New/Note17.md") === newNotes["New/Note17.md"]) break;
    }
    expect(st.held).toBeGreaterThan(0);
    expect(sawTreeEarly).toBe(true);                                     // the Relay#137 race really happened
    expect(forked).toBe(true);
    expect(maxHoldMs).toBeGreaterThanOrEqual(9_900);
    tMat = w.clock.now() - st.releasedAt;
    expect(bob.text("New/Note17.md")).toBe(newNotes["New/Note17.md"]);  // full 2 KB once the body lands
    expect(tMat).toBeLessThanOrEqual(3_000);
    expect(bob.vfs.log.slice(bobLog0).filter((e) => e.path.endsWith("Note17.md") && e.op === "write").length).toBe(1);
    await w.settle(5000);
    expect(alice.text("New/Note05.md")).toBe(newNotes["New/Note05.md"] + "Bob: edited during the race.\n");
    for (const [rel, body] of Object.entries(newNotes)) if (rel !== "New/Note05.md") { expect(alice.text(rel)).toBe(body); expect(bob.text(rel)).toBe(body); }
    expect(bob.share.fileState(bob.path("New/Note17.md"))).toBe("CLEAN");

    });

    // ---- 3. CAS poisoning: 3 faulty downloads, then a good one ----
    await phase("cas", async () => {
    const ERR36 = new TextEncoder().encode("Something went wrong: File not found");
    expect(ERR36.length).toBe(36);
    const http0 = bob.peer.transport.http.bind(bob.peer.transport);
    bob.peer.transport.http = async (req: HttpReq): Promise<HttpRes> => {
      if (req.method === "GET" && req.url.includes("/v1/blob/")) {
        gets++;
        if (gets === 1) { faults.push("400"); return { status: 400, headers: { "content-length": "36" }, body: ERR36 }; }
        if (gets === 2) { faults.push("200-err"); return { status: 200, headers: { "content-length": "36" }, body: ERR36 }; }
        if (gets === 3) { const r = await http0(req); const b = r.body.slice(); b[b.length >> 1] ^= 0x01; faults.push("bitflip"); return { ...r, body: b }; }
      }
      return http0(req);
    };
    const alerts0 = bob.peer.events.length;
    alice.vfs.externalWrite(alice.path("img/diagram.png"), diagram2);
    for (let t = 0; t < 60_000 && gets < 3; t += 100) {
      await w.clock.advance(100);
      expect(eqB(await bob.vfs.read(bob.path("img/diagram.png")), diagram)).toBe(true);   // never error text
    }
    expect(faults).toEqual(["400", "200-err", "bitflip"]);
    const blobAlerts = bob.peer.events.slice(alerts0).filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string; detail?: string } }).alert);
    expect(blobAlerts.map((a) => a.code)).toEqual(["ERR_BLOB_FETCH", "ERR_COMMIT_MISMATCH", "ERR_COMMIT_MISMATCH"]);
    expect(blobsOf(bob.share).sort()).toEqual(blobsOf(alice.share).sort());   // no hash of Bob's own: 0 poisoned
    expect(blobsOf(alice.share).length).toBe(6);
    let landed = false;
    for (let t = 0; t < 60_000 && !landed; t += 100) { await w.clock.advance(100); landed = eqB(await bob.vfs.read(bob.path("img/diagram.png")), diagram2); }
    expect(landed).toBe(true);
    expect(gets).toBe(4);
    expect(eqB(await alice.vfs.read(alice.path("img/diagram.png")), diagram2)).toBe(true);
    expect(diskOf(bob.share).stats.treeDeletes).toBe(0);
    });
    console.log(`KILL-10${mutant ? ` mutant ${mutant}` : ""}: torn ${4096} B restored to ${spec2.length} B; Note17 held ${maxHoldMs} ms (${st.held} frames), on disk ${tMat} ms after release; CAS faults ${faults.join(",")} rejected, ${gets} GETs; blobs ${blobsOf(alice.share).length}; hex ${hexOf(C.H128(diagram2)).slice(0, 8)}`);
}

