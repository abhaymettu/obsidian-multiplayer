// KILL-02 (04 section 3, SPEC 12 FM-06 row, ADR-01, ADR-02, ADR-05, SPEC 4.6, 5.11): Alice online, Bob and Carol go
// offline at t = 0. COMPACTION_THRESHOLD = 1000 ops (SPEC 12 test parameter). Alice makes 4,500 sequential edits
// across 4 checkpoints; the relay prunes hot ops covered by the verified checkpoint 24 h after it is verified.
// Bob makes 200 offline edits in paragraphs 2, 6 and 9 and reconnects at +14 days: he joins from the full snapshot
// checkpoint (ADR-02) in <= 500 ms CPU, 0 conflict files, and Alice == Bob holds all 4,700 edits.
// Carol makes 150 offline edits (149 in paragraphs 4 and 8, 1 on the exact line Alice rewrote at op #3,200) and
// reconnects at +45 days. SPEC 12 / ADR-05 override: 0 conflict files, both sides' text on the overlapping line
// (Fugue), 0 bytes lost, 0 ERR_RELAY_EQUIVOCATION on every peer; snapshot export and undo then run with 0 exceptions.
// 02c (SPEC 4.6): after an explicit trim epoch the relay answers a stale device with ERROR 10 ANCHOR_PRUNED; the
// device rejoins as a disk peer (base = last synced text, ours = disk) and loses 0 bytes.
import { describe, expect, it } from "vitest";
import { makeWorld, MemEditor, type Device, type World } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";
import * as C from "@obsidian-mp/core/crypto";

const DAY = 86_400_000;
const RELEASE = "The release date is March 3.";
const REWRITE = "Release moved to April 9 after the security review.";
const CAROL_LINE = " (tentative)";
function note(): string {
  const filler = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. ";
  const ps: string[] = [];
  for (let p = 1; p <= 10; p++) ps.push(`P${String(p).padStart(2, "0")} ${filler.repeat(3).trimEnd()}`);
  return `# Note\n\n${ps.join("\n\n")}\n\n${RELEASE}\n`;
}
const count = (s: string, sub: string) => s.split(sub).length - 1;
type RoomInternals = { o: { compactSeqs?: number; compactBytes?: number }; head: { seq: bigint }; coversSeq: bigint };
const room = (d: Device) => (d.share as unknown as { room: RoomInternals }).room;
const roomB64u = (d: Device) => (d.share as unknown as { roomIdB64u: string }).roomIdB64u;
type RelayRoom = { ckpts: Map<string, { status: number; coversSeq: bigint }>; prunedThrough: bigint; log: unknown[]; trimThrough: bigint };
const relayRoom = (w: World, d: Device) => (w.relay as unknown as { rooms: Map<string, RelayRoom> }).rooms.get(roomB64u(d))!;
const conflictFiles = (d: Device) => d.vfs.paths().filter((p) => /conflict|offline reconcile/i.test(p));

class Typist {
  ed = new MemEditor(new Uint8Array(16)); b!: BoundDoc;
  d: Device;
  constructor(d: Device) { this.d = d; }
  async bind(w: World) { this.b = await this.d.share.bind(this.d.path("Note.md"), this.ed); for (let t = 0; t < 3000 && this.ed.text() !== this.d.text("Note.md"); t += 50) await w.clock.advance(50); }
  splice(from: number, to: number, s: string) { this.ed.doc = this.ed.doc.slice(0, from) + s + this.ed.doc.slice(to); this.b.local([{ from, to, insert: s }]); }
  lineEnd(p: number) { const t = this.ed.text(); return t.indexOf("\n", t.indexOf(`P${String(p).padStart(2, "0")} `)); }
  lineStart(p: number) { return this.ed.text().indexOf(`P${String(p).padStart(2, "0")} `) + 4; }
}

async function world(seed: number) {
  const w = await makeWorld({ names: ["Alice", "Bob", "Carol"], files: { "Note.md": note() }, seed });
  for (const d of w.dev) { room(d).o.compactSeqs = 1000; room(d).o.compactBytes = Number.MAX_SAFE_INTEGER; }
  return w;
}

describe("KILL-02 14-day and 45-day offline partitions racing snapshot compaction (core)", () => {
  it("Bob fast-forwards from the checkpoint; Carol merges after pruning with both sides kept and 0 bytes lost", async () => {
    const w = await world(2);
    const [alice, bob, carol] = w.dev;
    for (const d of w.dev) expect(d.text("Note.md")).toBe(note());
    const A = new Typist(alice), B = new Typist(bob), Cc = new Typist(carol);
    await A.bind(w); await B.bind(w); await Cc.bind(w);

    // ---- t = 0: Bob and Carol go offline ----
    bob.offline(); carol.offline(); await w.clock.advance(1000);

    // ---- Alice: 4,500 sequential edits, #3,200 rewrites the release line ----
    const aliceTokens: string[] = [];
    for (let i = 1; i <= 4500; i++) {
      if (i === 3200) { const t = A.ed.text(); const at = t.indexOf(RELEASE); A.splice(at, at + RELEASE.length, REWRITE); }
      else { const tok = `[a${String(i).padStart(4, "0")}]`; A.splice(A.lineEnd(1 + (i % 10)), A.lineEnd(1 + (i % 10)), tok); aliceTokens.push(tok); }
      await w.clock.advance(20);
    }
    await w.clock.advance(3000);
    const rr = relayRoom(w, alice);
    const verified = [...rr.ckpts.values()].filter((c) => c.status === 2);
    expect(verified.length, "checkpoints committed and verified").toBeGreaterThanOrEqual(4);
    const lastCovers = verified.reduce((m, c) => (c.coversSeq > m ? c.coversSeq : m), 0n);
    expect(lastCovers).toBeGreaterThanOrEqual(4000n);
    expect(room(bob).head.seq, "Bob's anchor is before every checkpoint").toBeLessThan(verified[0].coversSeq);

    // ---- offline edits: Bob 200 in paragraphs 2, 6, 9; Carol 149 in paragraphs 4, 8 and 1 on the release line ----
    const bobTokens: string[] = [], carolTokens: string[] = [];
    for (let i = 1; i <= 200; i++) { const tok = `[b${String(i).padStart(3, "0")}]`; const p = [2, 6, 9][i % 3]; B.splice(B.lineStart(p), B.lineStart(p), tok); bobTokens.push(tok); await w.clock.advance(20); }
    for (let i = 1; i <= 149; i++) { const tok = `[c${String(i).padStart(3, "0")}]`; const p = [4, 8][i % 2]; Cc.splice(Cc.lineStart(p), Cc.lineStart(p), tok); carolTokens.push(tok); await w.clock.advance(20); }
    { const t = Cc.ed.text(); const at = t.indexOf(RELEASE) + RELEASE.length - 1; Cc.splice(at, at, CAROL_LINE); }
    await w.clock.advance(1000);

    // ---- +14 days: the relay has pruned everything the verified checkpoint covers; Bob reconnects ----
    await w.clock.advance(14 * DAY - w.clock.now() % DAY, 3_600_000);
    const pruned = w.relay.prune(roomB64u(alice));
    expect(pruned, "hot ops pruned").toBeGreaterThan(3000);
    expect(rr.prunedThrough).toBeGreaterThan(room(bob).head.seq);
    // Bob's merge CPU: every remote import into Bob's docs during the rejoin (the checkpoint snapshot and the tail)
    type Fn = (...a: unknown[]) => unknown;
    const bdocs = (bob.share as unknown as { docs: { importRemote: Fn; importRemoteBatch: Fn } }).docs;
    // CPU of this thread only: process.cpuUsage() also counts GC helper threads and other Workers of the process
    const threadCpu = (p?: NodeJS.CpuUsage) => (process as unknown as { threadCpuUsage(p?: NodeJS.CpuUsage): NodeJS.CpuUsage }).threadCpuUsage(p);
    let mergeUs = 0, imports = 0;
    for (const m of ["importRemote", "importRemoteBatch"] as const) {
      const f = bdocs[m].bind(bdocs);
      bdocs[m] = (...a: unknown[]) => { const c0 = threadCpu(); try { return f(...a); } finally { const c = threadCpu(c0); mergeUs += c.user + c.system; imports += m === "importRemoteBatch" ? (a[1] as unknown[]).length : 1; } };
    }
    const cpu0 = process.cpuUsage();
    await bob.online();
    for (let t = 0; t < 20000 && B.ed.text() !== A.ed.text(); t += 50) await w.clock.advance(50);
    const cpu = process.cpuUsage(cpu0);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    await w.clock.advance(3000);
    expect(bob.share.state).toBe("live");
    expect(B.ed.text()).toBe(A.ed.text());
    console.log(`KILL-02 Bob rejoin: merge CPU ${(mergeUs / 1000).toFixed(1)} ms over ${imports} imports; whole process ${cpuMs.toFixed(1)} ms (relay, Alice and Bob's 200 op signatures included)`);
    expect(imports).toBeGreaterThan(0);
    expect(mergeUs / 1000, "Bob's merge CPU").toBeLessThanOrEqual(500);
    for (const tok of [...aliceTokens, ...bobTokens]) expect(count(A.ed.text(), tok), tok).toBe(1);
    expect(conflictFiles(bob)).toEqual([]);

    // ---- +45 days: Carol reconnects after pruning ----
    await w.clock.advance(45 * DAY - (w.clock.now() - 1764460800000), 3_600_000);
    w.relay.prune(roomB64u(alice));
    await carol.online();
    for (let t = 0; t < 20000 && !(Cc.ed.text() === A.ed.text() && B.ed.text() === A.ed.text()); t += 50) await w.clock.advance(50);
    await w.clock.advance(3000);
    const final = A.ed.text();
    expect(carol.share.state).toBe("live");
    expect(Cc.ed.text()).toBe(final); expect(B.ed.text()).toBe(final);
    for (const tok of [...aliceTokens, ...bobTokens, ...carolTokens]) expect(count(final, tok), tok).toBe(1);
    // the overlapping line: Alice's rewrite and Carol's insertion both survive, each contiguous
    expect(count(final, REWRITE)).toBe(1);
    expect(count(final, CAROL_LINE)).toBe(1);
    expect(count(final, RELEASE)).toBe(0);
    // 0 bytes lost: removing every edit's text gives back the original note minus the line Alice replaced
    let stripped = final.replace(REWRITE, "").replace(CAROL_LINE, "");
    for (const tok of [...aliceTokens, ...bobTokens, ...carolTokens]) stripped = stripped.replace(tok, "");
    expect(stripped).toBe(note().replace(RELEASE, ""));
    for (const d of w.dev) expect(conflictFiles(d), d.name).toEqual([]);
    for (const d of w.dev) expect(d.peer.alerts().filter((a) => a === "ERR_RELAY_EQUIVOCATION" || a === "ANCHOR_PRUNED"), d.name).toEqual([]);

    // disks converge once the editors close
    A.b.unbind(); B.b.unbind(); Cc.b.unbind();
    await w.clock.advance(5000);
    for (const d of w.dev) expect(d.text("Note.md"), d.name).toBe(final);

    // snapshot export and undo on Carol: 0 exceptions
    const docs = (carol.share as unknown as { docs: { allSnapshots(): Promise<Array<[Uint8Array, Uint8Array]>> } }).docs;
    const snaps = await docs.allSnapshots();
    expect(snaps.length).toBeGreaterThan(0);
    const ed2 = new MemEditor(new Uint8Array(16)); const b2 = await carol.share.bind(carol.path("Note.md"), ed2);
    await w.clock.advance(500);
    b2.local([{ from: 0, to: 0, insert: "X" }]); ed2.doc = "X" + ed2.doc;
    expect(() => b2.undo()).not.toThrow();
    await w.clock.advance(500);
    expect(ed2.text()).toBe(final);
    b2.unbind();
  }, 600_000);

  it("02c: after a trim epoch a stale device gets ANCHOR_PRUNED, rejoins as a disk peer and loses 0 bytes", async () => {
    const w = await world(3);
    const [alice, , carol] = w.dev;
    const A = new Typist(alice); await A.bind(w);
    carol.offline(); await w.clock.advance(1000);
    // Carol edits the file on disk while offline (Obsidian without the editor bound): paragraphs 4 and 8
    const carolTokens: string[] = [];
    let ct = carol.text("Note.md")!;
    for (let i = 1; i <= 20; i++) { const tok = `[c${String(i).padStart(3, "0")}]`; const p = `P0${[4, 8][i % 2]} `; const at = ct.indexOf(p) + 4; ct = ct.slice(0, at) + tok + ct.slice(at); carolTokens.push(tok); }
    carol.vfs.externalWrite(carol.path("Note.md"), ct);
    await w.clock.advance(3000);
    // Alice edits other paragraphs, checkpoints, then the admin issues a trim epoch
    const aliceTokens: string[] = [];
    for (let i = 1; i <= 60; i++) { const tok = `[a${String(i).padStart(4, "0")}]`; const p = [1, 2, 3, 5, 6, 7, 9, 10][i % 8]; A.splice(A.lineEnd(p), A.lineEnd(p), tok); aliceTokens.push(tok); await w.clock.advance(20); }
    room(alice).o.compactSeqs = 1;
    await w.clock.advance(3000);
    const share = alice.share as unknown as { rotateWith(r: Uint8Array[], ext?: Uint8Array): Promise<void> };
    await share.rotateWith([], C.trimTlv(new Uint8Array(32)));
    await w.clock.advance(3000);
    expect(relayRoom(w, alice).trimThrough).toBeGreaterThan(0n);
    expect(room(carol).head.seq).toBeLessThan(relayRoom(w, alice).trimThrough);

    await carol.online();
    for (let t = 0; t < 20000; t += 50) { await w.clock.advance(50); const c = carol.text("Note.md")!; if (carolTokens.every((k) => c.includes(k)) && aliceTokens.every((k) => c.includes(k)) && A.ed.text() === c) break; }
    await w.clock.advance(3000);
    expect(carol.peer.alerts()).toContain("ANCHOR_PRUNED");
    expect(carol.peer.alerts()).not.toContain("REJOIN_CONFLICT");
    expect(carol.share.state).toBe("live");
    const final = A.ed.text();
    expect(carol.text("Note.md")).toBe(final);
    for (const tok of [...aliceTokens, ...carolTokens]) expect(count(final, tok), tok).toBe(1);
    let stripped = final;
    for (const tok of [...aliceTokens, ...carolTokens]) stripped = stripped.replace(tok, "");
    expect(stripped, "0 bytes lost").toBe(note());
    for (const d of w.dev) expect(conflictFiles(d), d.name).toEqual([]);
    for (const d of w.dev) expect(d.peer.alerts().filter((a) => a === "ERR_RELAY_EQUIVOCATION"), d.name).toEqual([]);
  }, 300_000);
  it("02c overlap: local and relay rewrites of the same paragraph after a trim epoch keep the relay text in the note and Carol's bytes in a conflict file (6.9, design-gate C23)", async () => {
    const w = await world(4);
    const [alice, , carol] = w.dev;
    const A = new Typist(alice); await A.bind(w);
    carol.offline(); await w.clock.advance(1000);
    const t0 = carol.text("Note.md")!;
    const p4 = t0.indexOf("P04 "), p4e = t0.indexOf("\n", p4);
    const carolText = t0.slice(0, p4 + 4) + "CAROL REWROTE PARAGRAPH FOUR" + t0.slice(p4e);
    carol.vfs.externalWrite(carol.path("Note.md"), carolText);
    await w.clock.advance(3000);
    A.splice(A.lineStart(4), A.lineEnd(4), "ALICE REWROTE PARAGRAPH FOUR"); await w.clock.advance(200);
    room(alice).o.compactSeqs = 1;
    await w.clock.advance(3000);
    const share = alice.share as unknown as { rotateWith(r: Uint8Array[], ext?: Uint8Array): Promise<void> };
    await share.rotateWith([], C.trimTlv(new Uint8Array(32)));
    await w.clock.advance(3000);
    await carol.online();
    await w.clock.advance(20000);
    expect(carol.peer.alerts()).toContain("ANCHOR_PRUNED");
    expect(carol.peer.alerts()).toContain("REJOIN_CONFLICT");
    expect(carol.text("Note.md")).toBe(A.ed.text());
    expect(A.ed.text()).toContain("ALICE REWROTE PARAGRAPH FOUR");
    const cf = conflictFiles(carol);
    expect(cf.length, "a conflict file holds Carol's bytes").toBe(1);     // before: 0, alert only
    expect(carol.vfs.text(cf[0]!)).toBe(carolText);
  }, 300_000);
});
