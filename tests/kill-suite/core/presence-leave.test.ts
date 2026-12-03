// A peer that leaves takes its caret with it (live prod 2026-12-02: a web guest closed its tab and its caret stayed
// in the host's Obsidian; presence had no leave and no expiry). leave() sends one presence frame with ttl 0 and a doc id no
// share holds: a receiver that knows ttl 0 drops the peer, and a 0.2.3 receiver resolves no doc and no offset, so it
// draws no caret. resume() announces the last caret again (the guest calls leave on pagehide or hidden, resume on visible).
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

type Presence = Extract<EngineEvent, { type: "presence" }>;
const lastPresence = (ev: EngineEvent[]) => ev.filter((e): e is Presence => e.type === "presence").at(-1);

describe("presence leave", () => {
  it("(C40 C42 C60) leave() drops the caret at the other peer; resume() brings it back at once", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 91), b = makePeer(relay, clock, 92);
    const sa = await a.engine.createShare("notes/hello.md", "note");
    await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16));
    const ba = await sa.bind("notes/hello.md", ea);
    ba.local([{ from: 0, to: 0, insert: "Hello world." }]); ea.doc = "Hello world.";
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/hello.md");
    await clock.advance(200);
    await sb.bind("shared/hello.md", new MemEditor(new Uint8Array(16)));
    await clock.advance(200);

    ba.presence({ anchor: 5, head: 5 });
    await clock.advance(200);
    expect(lastPresence(b.events)?.peers).toHaveLength(1);
    expect(lastPresence(b.events)?.peers[0]).toMatchObject({ head: 5 });

    // capture the leave frame: a 0.2.3 receiver resolves it with offsetOf and pathForDoc (unchanged since 0.2.3) and
    // must get no offset and no path, else it draws the caret at the top of the note (the zero doc id did, live)
    const room = (sa as any).room; const send = room.sendPresence.bind(room); const sent: any[] = [];
    room.sendPresence = (p: any, now?: boolean) => { sent.push(p); return send(p, now); };
    a.engine.leave?.();
    await clock.advance(200);
    expect(lastPresence(b.events)?.peers).toEqual([]);
    const lv = sent.at(-1);
    expect(lv.ttlMs).toBe(0);
    expect((sb as any).offsetOf(lv.docId, lv.headPeer, lv.headCounter, 1)).toBeUndefined();
    expect((sb as any).offsetOf(lv.docId, lv.anchorPeer, lv.anchorCounter, lv.anchorSide)).toBeUndefined();
    expect((sb as any).pathForDoc(lv.docId)).toBeUndefined();

    await a.engine.resume();
    await clock.advance(2000);
    expect(lastPresence(b.events)?.peers[0]).toMatchObject({ head: 5 });
  });

  it("(C41) dispose() leaves first", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 93), b = makePeer(relay, clock, 94);
    const sa = await a.engine.createShare("notes/hi.md", "note");
    await clock.advance(100);
    const ba = await sa.bind("notes/hi.md", new MemEditor(new Uint8Array(16)));
    ba.local([{ from: 0, to: 0, insert: "Hi there." }]);
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/hi.md");
    await clock.advance(200);
    await sb.bind("shared/hi.md", new MemEditor(new Uint8Array(16)));
    await clock.advance(200);
    ba.presence({ anchor: 2, head: 2 });
    await clock.advance(200);
    expect(lastPresence(b.events)?.peers).toHaveLength(1);
    const done = a.engine.dispose();
    await clock.advance(200); await done;
    await clock.advance(200);
    expect(lastPresence(b.events)?.peers).toEqual([]);
  });
});
