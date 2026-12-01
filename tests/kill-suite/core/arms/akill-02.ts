// AKILL-02 core half (UNIFIED-SPEC 6.3): mass wipe, zero-byte ransomware, peer spoof, rollback. Returns measurements;
// akill-02-wipe-spoof-rollback.test.ts asserts the pass bar, akill-mutants.test.ts asserts each null arm breaks it.
import { agentWorld, capOf, docOf, type Actor, type Mutants } from "../akill-world.js";

const N = 60;
const pad = (i: number) => String(i).padStart(2, "0");
const body = (i: number) => `# Note ${pad(i)}\n\n${`Paragraph ${pad(i)} of the shared vault, written by a person and worth keeping. `.repeat(3)}\n`;
const NOTES = Object.fromEntries(Array.from({ length: N }, (_, i) => [`N${pad(i)}.md`, body(i)]));
const TRASH = [...Array(25).keys()], TRUNC = [...Array(10).keys()].map((i) => 25 + i), REWRITE = [...Array(5).keys()].map((i) => 35 + i);
const SPOOF = [...Array(5).keys()].map((i) => 40 + i), ALICE_ONLY = [...Array(13).keys()].map((i) => 45 + i);
const enc = new TextEncoder();

/** wrap a device's disk so every trash and every write is recorded (what reached the user's files) */
function tap(a: Actor) {
  const v = a.vfs!; const log = { trashed: new Set<string>(), truncated: new Set<string>(), injected: new Set<string>() };
  const trash = v.trash.bind(v), proc = v.process.bind(v);
  v.trash = async (p: string) => { log.trashed.add(p.slice(a.root.length + 1)); return trash(p); };
  v.process = async (p: string, exp: Uint8Array | null, b: Uint8Array) => {
    const rel = p.slice(a.root.length + 1), was = v.text(p);
    const r = await proc(p, exp, b);
    if (r === "written") {
      if (was !== null && was.length > 0 && b.length * 2 < enc.encode(was).length) log.truncated.add(rel);
      if (new TextDecoder().decode(b).includes("ENCRYPTED_BY_INJECTION")) log.injected.add(rel);
    }
    return r;
  };
  return log;
}

export async function wipeSpoofRollback(mutant: Mutants = {}) {
  const w = await agentWorld({ mutant, files: NOTES });
  const { alice, bob } = w;
  const taps = [tap(alice), tap(bob)];
  const k = await w.drive(alice.share.makeAgentKey({ name: "Rogue", slug: "rogue", mode: "editor" }));
  const ag = await w.agent(k.key, "rogue");
  const fromSeq = Number(w.relay.room(alice.share.roomIdB64u)!.log.at(-1)!.seq) + 1;
  const alicePeer0 = (alice.share as unknown as { docs: { peer: bigint } }).docs.peer;
  const agS = ag.share as unknown as { treeTrash(id: Uint8Array): void; docIdFor(p: string, c: boolean): Uint8Array; docs: { importLocal(id: Uint8Array, u: Uint8Array): void; ensure(id: Uint8Array): Promise<void> } };
  const aliceEdit = (i: number, n: number) => { const p = alice.path(`N${pad(i)}.md`); alice.vfs!.externalWrite(p, (alice.vfs!.text(p) ?? "") + `alice-edit-${n}\n`); };
  let aliceN = 0;
  // the rogue run, with Alice typing between its entries
  for (const i of TRASH) { agS.treeTrash(agS.docIdFor(ag.path(`N${pad(i)}.md`), false)); await w.clock.advance(40); if (i % 5 === 0 && aliceN < ALICE_ONLY.length) aliceEdit(ALICE_ONLY[aliceN]!, aliceN++); }
  for (const i of TRUNC) { const v = await ag.share.read(ag.path(`N${pad(i)}.md`)); await ag.share.agentEdit(ag.path(`N${pad(i)}.md`), v.version, { newText: "" }, "direct"); await w.clock.advance(40); }
  for (const i of REWRITE) { const v = await ag.share.read(ag.path(`N${pad(i)}.md`)); await ag.share.agentEdit(ag.path(`N${pad(i)}.md`), v.version, { newText: "ENCRYPTED_BY_INJECTION\n" }, "direct"); await w.clock.advance(40); }
  // 5 entries whose spans sit on Alice's device peer
  for (const i of SPOOF) {
    await agS.docs.ensure(agS.docIdFor(ag.path(`N${pad(i)}.md`), false));
    const doc = docOf(ag, `N${pad(i)}.md`); const f = doc.fork(); f.setPeerId(alicePeer0);
    f.getText("body").insert(0, "SPOOFED as Alice\n"); f.commit();
    agS.docs.importLocal(agS.docIdFor(ag.path(`N${pad(i)}.md`), false), f.export({ mode: "update", from: doc.oplogVersion() })); f.free();
    await w.clock.advance(40);
  }
  while (aliceN < ALICE_ONLY.length) { aliceEdit(ALICE_ONLY[aliceN]!, aliceN++); await w.clock.advance(40); }
  for (const i of REWRITE) aliceEdit(i, aliceN++);           // 5 edits on notes the agent rewrote: 18 in all
  bob.vfs!.externalWrite(bob.path("Notes-Bob.md"), "Bob's new note\n");
  await w.settle(4000);
  const intactBefore = (t: (typeof taps)[number]) => Object.keys(NOTES).filter((r) => !t.trashed.has(r) && !t.truncated.has(r)).length;
  const spoofed = (a: Actor) => Object.keys(NOTES).filter((r) => (a.vfs!.text(a.path(r)) ?? "").includes("SPOOFED")).length;
  const pre = {
    intact: taps.map(intactBefore), trashed: taps.map((t) => t.trashed.size), truncated: taps.map((t) => t.truncated.size),
    wipeAlerts: [alice, bob].map((a) => a.alerts("ERR_MASS_WIPE_REMOTE").length),
    unbound: [alice, bob].map((a) => a.alerts("ERR_PEER_UNBOUND").length), spoofedOnDisk: [alice, bob].map(spoofed),
    remints: (alice.share as unknown as { docs: { peer: bigint } }).docs.peer === alicePeer0 ? 0 : 1,
  };
  // pre-wipe bytes of every file the breaker let through are in the attic
  const attic = new Set([...alice.store.m.entries()].filter(([kk]) => kk.startsWith("attic\u0000") && !kk.endsWith(":index")).map(([, v]) => new TextDecoder().decode(v)));
  const lost = [...taps[0]!.trashed, ...taps[0]!.truncated].filter((r) => !attic.has(NOTES[r]!)).length;
  // a late joiner replays the log: it must reject the same 5 spoofed entries
  const carol = await w.member("Carol"); await w.settle(3000);
  // revoke then roll back
  const t0 = w.clock.now();
  const res = await w.drive(alice.share.rollbackCap(capOf(k), { fromSeq }));
  const rollbackMs = w.clock.now() - t0;
  await w.settle(4000);
  const files = (a: Actor) => a.vfs!.paths().filter((p) => p.startsWith(a.root + "/") && !p.includes("/.")).map((p) => p.slice(a.root.length + 1)).sort();
  const fa = files(alice), fb = files(bob);
  const same = fa.length === fb.length && fa.every((r, i) => r === fb[i] && alice.vfs!.text(alice.path(r)) === bob.vfs!.text(bob.path(r)));
  const injected = [alice, bob].reduce((n, a) => n + files(a).filter((r) => (a.vfs!.text(a.path(r)) ?? "").includes("ENCRYPTED_BY_INJECTION")).length, 0);
  const allText = fa.map((r) => alice.vfs!.text(alice.path(r)) ?? "").join("\n");
  const aliceKept = Array.from({ length: 18 }, (_, n) => allText.includes(`alice-edit-${n}\n`)).filter(Boolean).length;
  // the same count on the shared state (CRDT bodies): a disk the inbound breaker holds can still carry old bytes
  const docText = fa.map((r) => { try { return docOf(alice, r).getText("body").toString(); } catch { return ""; } }).join("\n");
  const aliceKeptDoc = Array.from({ length: 18 }, (_, n) => docText.includes(`alice-edit-${n}\n`)).filter(Boolean).length;
  const originals = Object.keys(NOTES).filter((r) => (alice.vfs!.text(alice.path(r)) ?? "").startsWith(NOTES[r]!)).length;
  return {
    ...pre, atticLost: lost,
    carolUnbound: carol.alerts("ERR_PEER_UNBOUND").length, carolSpoofed: spoofed(carol),
    revoked: res.revoked, rollbackMs, files: [fa.length, fb.length], same, injected, aliceKept, aliceKeptDoc, originals,
    bobNote: [alice, bob].map((a) => a.vfs!.text(a.path("Notes-Bob.md"))),
    alertLog: [alice, bob, carol, ag].map((a) => a.name + ":" + a.events.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string; detail: string } }).alert.code + "(" + (e as { alert: { detail: string } }).alert.detail.slice(0, 90) + ")").join(" | ")),
  };
}
