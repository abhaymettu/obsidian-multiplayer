// SPEC 6.6 (02 2.9): before pushing an ingest batch made while the relay was unreachable, the device pulls and runs
// detection; a redundant never-sent batch is dropped locally and later disk edits are replayed onto F_s.
// Bob is offline; Carol types in Note.md (editor ops), Alice's engine flushes the result to Alice's disk and publishes
// a stamp; Obsidian Sync copies Alice's file to Bob's disk and Bob ingests it offline from his older base (B1, result =
// Alice's stamp hash, a different change from Carol's). On reconnect B1 never leaves Bob: 0 ops from Bob on the
// relay, and no repair. Second case: Bob also appends a line on disk while offline (B2); exactly the replay of that
// line leaves Bob, rebased onto F_s, and both disks converge.
import { describe, expect, it } from "vitest";
import { makeWorld, MemEditor, type Device, type World } from "../harness/index.js";

const NOTE = "# Note\n\nalpha line\nbeta line\n";
const roomB64u = (d: Device) => (d.share as unknown as { roomIdB64u: string }).roomIdB64u;
const relayLog = (w: World, d: Device) => (w.relay as unknown as { rooms: Map<string, { log: Array<{ entryType: number; capId?: Uint8Array }> }> }).rooms.get(roomB64u(d))!.log;

async function scenario(extra: string | null) {
  const w = await makeWorld({ names: ["Alice", "Bob", "Carol"], files: { "Note.md": NOTE }, seed: 66 });
  const [alice, bob, carol] = w.dev;
  await w.clock.advance(2000);
  expect(bob.text("Note.md")).toBe(NOTE);
  const ed = new MemEditor(new Uint8Array(16)); const bd = await carol.share.bind(carol.path("Note.md"), ed);
  for (let t = 0; t < 3000 && ed.text() !== NOTE; t += 50) await w.clock.advance(50);
  bob.offline(); await w.clock.advance(1000);
  const at = NOTE.indexOf("alpha line") + "alpha line".length, ins = ", edited by Carol";
  ed.doc = ed.doc.slice(0, at) + ins + ed.doc.slice(at); bd.local([{ from: at, to: at, insert: ins }]);
  const edited = NOTE.slice(0, at) + ins + NOTE.slice(at);
  await w.clock.advance(3000);
  expect(alice.text("Note.md")).toBe(edited);
  const before = relayLog(w, alice).length;
  // Obsidian Sync carries Alice's bytes to Bob's disk while Bob's relay is unreachable
  bob.vfs.externalWrite(bob.path("Note.md"), edited);
  await w.clock.advance(3000);
  if (extra) { bob.vfs.externalWrite(bob.path("Note.md"), edited + extra); await w.clock.advance(3000); }
  await bob.online(); await w.clock.advance(5000);
  const bobCap = (bob.share as unknown as { room: { o: { me: { capId: Uint8Array } } } }).room.o.me.capId;
  const fromBob = relayLog(w, alice).slice(before).filter((r) => r.entryType === 0x10 && r.capId && Buffer.from(r.capId).equals(Buffer.from(bobCap))).length;
  const want = extra ? edited + extra : edited;
  const dropped = (bob.share as unknown as { disk: { stats: { dropped?: number } } }).disk.stats.dropped ?? 0;
  return { w, alice, bob, fromBob, want, dropped };
}

describe("offline redundant ingest batch (SPEC 6.6)", () => {
  it("a never-sent batch whose result a stamp holds is dropped: 0 ops from Bob, both disks equal", async () => {
    const { alice, bob, fromBob, want, dropped } = await scenario(null);
    expect(dropped).toBe(1);
    expect(fromBob).toBe(0);
    expect(bob.text("Note.md")).toBe(want);
    expect(alice.text("Note.md")).toBe(want);
    expect(bob.peer.alerts().filter((x) => x !== "DUAL_CHANNEL")).toEqual([]);
  });
  it("a later offline disk edit is replayed onto F_s: one op from Bob, both disks hold the extra line", async () => {
    const { alice, bob, fromBob, want, dropped } = await scenario("gamma line from Bob\n");
    expect(dropped).toBe(1);
    expect(fromBob).toBe(1);
    expect(bob.text("Note.md")).toBe(want);
    expect(alice.text("Note.md")).toBe(want);
  });
});
