// UNIFIED-SPEC 2.7 supersedes the "never in a replicated LoroMap" rule below: the single adopter writes proposals[pid].
// SPEC 4.2 / 02 2.12, ADR-21: agentEdit(..., "propose") sends one kind = 2 OP_DELTA (proposal blob: proposal_id(16) ||
// loro update, stored, not imported); no device writes it into a replicated LoroMap or re-broadcasts it, and a cold doc
// on the receiver does not quarantine it (design-gate C6, plain 12). Folder share: a note share refuses propose (C42, UNIFIED-SPEC note-share AGENT_MODE). Before: the proposer wrote doc.getMap("proposals")
// and sent it as a kind = 1 update; the receive path wrote the LoroMap on a hot doc and threw ColdDocError on a cold one.
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type S = { docs: { get(id: Uint8Array): { getMap(n: string): { size: number } }; frontiers(id: Uint8Array): unknown }; docIdFor(p: string, c: boolean): Uint8Array; proposalsFor(id: Uint8Array): Map<string, Uint8Array>; room: { quarantined: Set<string> } };
const inner = (s: unknown) => s as S;

describe("agent propose", () => {
  it("propose leaves text untouched on both sides, Bob stores 1 proposal and sends nothing, one adopter writes it", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 821, { name: "alice" });
    const sa = await alice.engine.createShare("notes", "folder"); await clock.advance(200);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/a.md", ea);
    { const at = ea.doc.length; ba.local([{ from: at, to: at, insert: "hello" }]); ea.doc += "hello"; }
    await clock.advance(300);
    const bob = makePeer(relay, clock, 822, { name: "bob" });
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b"); await clock.advance(1000);
    const room = relay.room(sa.roomIdB64u)!;
    const n0 = room.log.length;
    const v0 = await sa.read("notes/a.md");
    await sa.agentEdit("notes/a.md", v0.version, { newText: "hello agent" }, "propose");
    await clock.advance(1000);
    expect((await sa.read("notes/a.md")).text).toBe("hello");
    expect((await sb.read("b/a.md")).text).toBe("hello");
    // UNIFIED-SPEC 2.7 (B6): the kind-2 op, then exactly one adopter (the ADMIN device) writes proposals[pid]
    expect(room.log.length - n0).toBe(2);
    expect(room.log.at(-2)!.entryType).toBe(W.FT.OP_DELTA);
    const ida = inner(sa).docIdFor("notes/a.md", false), idb = inner(sb).docIdFor("b/a.md", false);
    expect(inner(sa).docs.get(ida).getMap("proposals").size).toBe(1);
    expect(inner(sb).docs.get(idb).getMap("proposals").size).toBe(1);                       // the adopter's write, replicated once
    expect(inner(sb).proposalsFor(idb).size).toBe(1);
    expect(inner(sa).proposalsFor(ida).size).toBe(1);
    expect(inner(sb).room.quarantined.size).toBe(0);
    expect(bob.alerts()).toEqual([]);
  });
});
