// A caret whose presence frame outruns the op it points into still shows once that op lands (live prod 2026-12-02:
// Obsidian typed at the end of a note and set its cursor in the same tick; the web guest got the presence first,
// resolved no offset, and drew no caret until the host moved again). Presence is unsequenced EPHEMERAL, ops are
// sequenced OP_FANOUT, so over a real relay either can arrive first.
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

const OP_FANOUT = 0x13;
type Presence = Extract<EngineEvent, { type: "presence" }>;
const lastPresence = (ev: EngineEvent[]) => ev.filter((e): e is Presence => e.type === "presence").at(-1);

describe("presence that arrives before its op", () => {
  it("re-resolves the caret when the op lands, with no new presence from the peer", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 81), b = makePeer(relay, clock, 82);
    const sa = await a.engine.createShare("notes/hello.md", "note");
    await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16));
    const ba = await sa.bind("notes/hello.md", ea);
    ba.local([{ from: 0, to: 0, insert: "Hello world." }]); ea.doc = "Hello world.";
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/hello.md");
    await clock.advance(200);
    const eb = new MemEditor(new Uint8Array(16));
    await sb.bind("shared/hello.md", eb);
    await clock.advance(200);
    expect(eb.text()).toBe("Hello world.");

    // hold every op fanout; presence (EPHEMERAL) still passes
    const held: Array<() => void> = [];
    const fwd = relay.outFilter;
    let hold = true;
    relay.outFilter = (connId, roomId, frame) => {
      if (hold && frame[1] === OP_FANOUT) {
        held.push(() => [...relay.conns].find((c) => c.id === connId)?.deliver(frame));   // through this filter again, open by then
        return [];
      }
      return fwd(connId, roomId, frame);
    };
    ba.local([{ from: 12, to: 12, insert: " More text." }]); ea.doc = "Hello world. More text.";
    ba.presence({ anchor: 23, head: 23 });
    await clock.advance(200);
    expect(held.length).toBeGreaterThan(0);
    expect(eb.text()).toBe("Hello world.");
    const early = lastPresence(b.events);
    expect(early?.peers[0]?.head).toBeUndefined();   // the op is not here: no offset yet

    hold = false;
    const before = b.events.length;
    for (const f of held) f();
    await clock.advance(200);
    expect(eb.text()).toBe("Hello world. More text.");
    const late = lastPresence(b.events.slice(before));
    expect(late?.peers[0]).toMatchObject({ anchor: 23, head: 23 });
  });
});
