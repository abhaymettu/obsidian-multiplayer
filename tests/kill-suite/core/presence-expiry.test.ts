// Presence leaves with the peer (0.2.4): a closed guest tab or pane stops showing its caret. Before, a peer's entry
// dropped only when some other presence frame arrived (the 30 s filter ran inside onPresence), so with nobody else
// moving a gone peer's caret and status-bar pill stayed forever.
// PRES-01 ttlMs 0 evicts at once; PRES-02 expiry with no later frames; PRES-03 an idle bound reader stays (heartbeat);
// PRES-04 last pane unbound sends leave; PRES-05 engine.leave() then resume(); PRES-06 dispose leaves no timer.
// PRES-07 own room offline empties the list; PRES-08 a revoked cap's entry goes at revoke; PRES-09 an idle reader
// stays listed in a room of three while another peer moves (obmp-ux-bug-audit P1-2); PRES-10 a held caret follows
// text inserted above it (P1-3); PRES-11 a noCaret presence lists the peer with no caret (P1-4). PRES-13 a suspend
// over a socket that closes later still empties the list; PRES-14 revoking a sponsor drops its agent's entry (ADR-08);
// PRES-15 a leave goes out past an empty rate bucket; PRES-16 a held frame and its timer go when the socket closes.
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";
import { agentWorld } from "./akill-world.js";

type PresEv = Extract<EngineEvent, { type: "presence" }>;
const lastPres = (ev: EngineEvent[]) => ev.filter((e): e is PresEv => e.type === "presence").at(-1)?.peers ?? [];
const lastPeers = (ev: EngineEvent[]) => lastPres(ev).map((x) => x.name);

async function pair(seedA: number, seedB: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, seedA, { name: "Ada" }), b = makePeer(relay, clock, seedB, { name: "Bo" });
  const sa = await a.engine.createShare("notes/hello.md", "note");
  await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16));
  const ba = await sa.bind("notes/hello.md", ea);
  ba.local([{ from: 0, to: 0, insert: "Hello world, this is a note." }]); ea.doc = "Hello world, this is a note.";
  await clock.advance(100);
  const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/hello.md");
  await clock.advance(200);
  const eb = new MemEditor(new Uint8Array(16));
  const bb = await sb.bind("shared/hello.md", eb);
  await clock.advance(100);
  return { clock, relay, a, b, sa, sb, ea, eb, ba, bb };
}

describe("presence expiry and leave", () => {
  it("PRES-01 (C36 C40) a ttlMs 0 presence frame removes the peer at once", async () => {
    const { clock, a, b, sa } = await pair(61, 62);
    const room = (sa as unknown as { room: { sendPresence(p: unknown): void } }).room;
    await a.engine.shares()[0]!.presence("notes/hello.md", { anchor: 3, head: 3 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    // the leave frame as a 0.2.4 peer sends it: zero doc id, ttl 0
    room.sendPresence({ colorIdx: 0, shape: 0, flags: 0, initials: "A  ", name: "Ada", docId: new Uint8Array(16), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 0, lastSeq: 0n, chain16: new Uint8Array(16) });
    await clock.advance(100);
    expect(lastPeers(b.events)).not.toContain("Ada");
  });

  it("PRES-02 (C37 C50) a peer whose frames stop is removed after its ttl with no other presence traffic", async () => {
    const { clock, a, b } = await pair(63, 64);
    await a.engine.shares()[0]!.presence("notes/hello.md", { anchor: 0, head: 0 });   // agent-style: no heartbeat
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    await clock.advance(29_000);
    expect(lastPeers(b.events)).toContain("Ada");
    await clock.advance(1_500);
    expect(lastPeers(b.events)).not.toContain("Ada");
  });

  it("PRES-02b (C37) a crashed editor (socket gone, no leave frame) is removed within its ttl", async () => {
    const { clock, b, sa, ba } = await pair(65, 66);
    ba.presence({ anchor: 2, head: 2 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    await (sa as unknown as { room: { suspend(): Promise<void> } }).room.suspend();   // socket closed, nothing sent
    await clock.advance(31_000);
    expect(lastPeers(b.events)).not.toContain("Ada");
  });

  it("PRES-03 (C39 C34) an idle reader with a bound note stays present (heartbeat before the ttl)", async () => {
    const { clock, b, ba } = await pair(67, 68);
    ba.presence({ anchor: 4, head: 4 });
    for (let i = 0; i < 12; i++) { await clock.advance(10_000); expect(lastPeers(b.events), `at ${(i + 1) * 10} s`).toContain("Ada"); }
  });

  it("PRES-04 (C41) closing the last pane bound to the note sends leave: the peer goes at once", async () => {
    const { clock, b, sa, ba } = await pair(69, 70);
    const ea2 = new MemEditor(new Uint8Array(16));
    const ba2 = await sa.bind("notes/hello.md", ea2);   // a second pane on the same note
    ba.presence({ anchor: 4, head: 4 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    ba.unbind();
    await clock.advance(200);
    expect(lastPeers(b.events)).toContain("Ada");        // one pane still open
    ba2.unbind();
    await clock.advance(200);
    expect(lastPeers(b.events)).not.toContain("Ada");
    await clock.advance(40_000);                          // no heartbeat brings it back
    expect(lastPeers(b.events)).not.toContain("Ada");
  });

  it("PRES-05 (C41 C42) engine.leave() removes the peer at once and resume() brings it back by heartbeat", async () => {
    const { clock, a, b, ba } = await pair(71, 72);
    ba.presence({ anchor: 4, head: 4 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    a.engine.leave!();                                    // synchronous: pagehide cannot await
    await clock.advance(200);
    expect(lastPeers(b.events)).not.toContain("Ada");
    await a.engine.resume();
    await clock.advance(12_000);
    expect(lastPeers(b.events)).toContain("Ada");
  });

  it("PRES-06 (C38 C43) dispose clears the presence sweep and heartbeat timers", async () => {
    const { clock, a, b, ba, bb } = await pair(73, 74);
    ba.presence({ anchor: 1, head: 1 }); bb.presence({ anchor: 1, head: 1 });
    await clock.advance(100);
    ba.unbind(); bb.unbind();
    await a.engine.dispose(); await b.engine.dispose();
    await clock.advance(120_000);                         // one-shot timers fire out; a live sweep or heartbeat would re-arm
    expect(clock.pending()).toBe(0);
  });

  it("PRES-07 (C44) this device's own room going offline empties its list of people", async () => {
    const { clock, b, ba } = await pair(75, 76);
    ba.presence({ anchor: 2, head: 2 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    b.transport.offline = true; for (const s of b.transport.sockets) s.close(1006);   // B's network drops: it cannot see who is here
    await clock.advance(100);
    expect(lastPeers(b.events)).toEqual([]);
  });

  it("PRES-08 (C45) a revoked cap's entry goes at the revoke, at the revoker and at the other peers", async () => {
    const { clock, relay, a, b, sa, ba } = await pair(77, 78);
    const c = makePeer(relay, clock, 79, { name: "Cy" });
    const sc = await c.engine.mountShare(await sa.makeLink(3), "c/hello.md");
    await clock.advance(200);
    const bc = await sc.bind("c/hello.md", new MemEditor(new Uint8Array(16)));
    ba.presence({ anchor: 1, head: 1 }); bc.presence({ anchor: 2, head: 2 });
    await clock.advance(100);
    expect(lastPeers(a.events)).toContain("Cy");
    expect(lastPeers(b.events)).toContain("Cy");
    await sa.revoke((sc as unknown as { room: { o: { me: { capId: Uint8Array } } } }).room.o.me.capId);
    await clock.advance(500);
    expect(lastPeers(a.events)).not.toContain("Cy");
    expect(lastPeers(b.events)).not.toContain("Cy");
    expect(lastPeers(b.events)).toContain("Ada");
  });

  it("PRES-09 (C39) an idle reader stays listed in a room of three while another peer moves every second for 2 min", async () => {
    const { clock, relay, b, sa, ba } = await pair(80, 81);
    const c = makePeer(relay, clock, 82, { name: "Cy" });
    const sc = await c.engine.mountShare(await sa.makeLink(3), "c/hello.md");
    await clock.advance(200);
    const bc = await sc.bind("c/hello.md", new MemEditor(new Uint8Array(16)));
    ba.presence({ anchor: 4, head: 4 });   // Ada reads, never moves again
    for (let i = 0; i < 120; i++) {
      bc.presence({ anchor: i % 20, head: i % 20 });
      await clock.advance(1_000);
      expect(lastPeers(b.events), `at ${i + 1} s`).toEqual(expect.arrayContaining(["Ada", "Cy"]));
    }
  });

  it("PRES-10 (C46) a held caret follows text inserted above it", async () => {
    const { clock, b, ba, bb, eb } = await pair(83, 84);
    ba.presence({ anchor: 10, head: 10 });
    await clock.advance(100);
    expect(lastPres(b.events).find((p) => p.name === "Ada")?.head).toBe(10);
    bb.local([{ from: 0, to: 0, insert: "12345" }]); eb.doc = "12345" + eb.doc;   // B types above Ada's caret
    await clock.advance(200);
    const ada = lastPres(b.events).find((p) => p.name === "Ada");
    expect(ada?.head).toBe(15);
    expect(ada?.anchor).toBe(15);
  });

  it("PRES-11 (C48 C49) a noCaret presence (a view never focused) lists the peer with no caret offsets", async () => {
    const { clock, b, ba } = await pair(85, 86);
    ba.presence({ anchor: 0, head: 0, noCaret: true });
    await clock.advance(100);
    const ada = lastPres(b.events).find((p) => p.name === "Ada");
    expect(ada).toBeDefined();
    expect(ada?.head).toBeUndefined();
    expect(ada?.anchor).toBeUndefined();
    ba.presence({ anchor: 3, head: 3 });                  // focused: a real caret
    await clock.advance(100);
    expect(lastPres(b.events).find((p) => p.name === "Ada")?.head).toBe(3);
  });

  it("PRES-12 (C35 C34) a received ttl above 60 s is capped at 60 s", async () => {
    const { clock, b, sa } = await pair(87, 88);
    const room = (sa as unknown as { room: { sendPresence(p: unknown): void } }).room;
    room.sendPresence({ colorIdx: 0, shape: 0, flags: 0, initials: "A  ", name: "Ada", docId: new Uint8Array(16), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 65_000, lastSeq: 0n, chain16: new Uint8Array(16) });
    await clock.advance(59_000);
    expect(lastPeers(b.events)).toContain("Ada");
    await clock.advance(1_500);
    expect(lastPeers(b.events)).not.toContain("Ada");
  });
  it("PRES-13 (C44 C61) a suspend whose socket closes later (real WebSocket, Worker) still empties the list", async () => {
    const { clock, b, sb, ba } = await pair(81, 82);
    ba.presence({ anchor: 2, head: 2 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    await (sb as unknown as { room: { suspend(): Promise<void> } }).room.suspend();   // MemRelay closes on a microtask
    await clock.advance(100);
    expect(lastPeers(b.events)).toEqual([]);
  });

  it("PRES-14 (C45 C62) revoking a sponsor drops its agent's entry at the revoke (chain cascade, ADR-08)", async () => {
    const w = await agentWorld({ files: { "Welcome.md": "hello\n" } });
    const k = await w.drive(w.bob.share.makeAgentKey({ name: "Bot", slug: "bot" }));
    await w.settle(1000);
    const bot = await w.agent(k.key, "Bot");
    await w.drive(bot.engine.shares()[0]!.presence(bot.path("Welcome.md"), { anchor: 0, head: 0 }));
    await w.settle(200);
    const names = (a: { events: EngineEvent[] }) => lastPres(a.events).map((x) => x.name);
    expect(names(w.alice).some((n) => /Bot/.test(n))).toBe(true);
    await w.drive(w.alice.share.revoke((w.bob.share as unknown as { room: { o: { me: { capId: Uint8Array } } } }).room.o.me.capId));
    await w.settle(500);
    expect(names(w.alice).some((n) => /Bot/.test(n))).toBe(false);
  }, 60000);
  type RoomPeek = { room: { ephTok: number; presT: unknown; presPending: unknown } };
  it("PRES-15 (C59) a leave goes out at once even when the presence bucket is empty", async () => {
    const { clock, a, b, sa, ba } = await pair(83, 84);
    ba.presence({ anchor: 2, head: 2 });
    await clock.advance(100);
    expect(lastPeers(b.events)).toContain("Ada");
    const room = (sa as unknown as RoomPeek).room;
    room.ephTok = 0;                                      // bucket spent: an ordinary frame would be held
    a.engine.leave!();
    expect(room.presT).toBeNull();                        // nothing held: the leave was sent, not queued
    await clock.advance(20);                              // well under one refill (1000 / 30 ms)
    expect(lastPeers(b.events)).not.toContain("Ada");
  });

  it("PRES-16 (C63) a held presence frame and its timer are cleared when the socket closes", async () => {
    const { clock, a, sa, ba } = await pair(85, 86);
    const room = (sa as unknown as RoomPeek).room;
    room.ephTok = -1000;                                  // stays under 1 after the refill for the time since the last send
    ba.presence({ anchor: 3, head: 3 });
    expect(room.presPending).not.toBeNull();
    expect(room.presT).not.toBeNull();
    a.transport.offline = true; for (const s of a.transport.sockets) s.close(1006);
    await clock.advance(10);
    expect(room.presPending).toBeNull();
    expect(room.presT).toBeNull();
  });
});
