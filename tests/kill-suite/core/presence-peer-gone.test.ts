// P1-1 step 5: when a cap's last socket leaves the room, the relay sends PEER_GONE(cap_id) to the other sockets and
// each receiver drops every presence entry of that cap at once (a crashed tab sends no leave; its caret would
// otherwise stay until the ttl sweep).
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import * as W from "../../../packages/core/src/wire/index.js";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

type Presence = Extract<EngineEvent, { type: "presence" }>;
const lastPresence = (ev: EngineEvent[]) => ev.filter((e): e is Presence => e.type === "presence").at(-1);

describe("presence PEER_GONE", () => {
  it("a crashed peer's caret goes when its last socket leaves, not at the ttl", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 61), b = makePeer(relay, clock, 62);
    const sa = await a.engine.createShare("notes/hello.md", "note");
    await clock.advance(100);
    const ba = await sa.bind("notes/hello.md", new MemEditor(new Uint8Array(16)));
    ba.local([{ from: 0, to: 0, insert: "Hello world." }]);
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/hello.md");
    await clock.advance(200);
    const bb = await sb.bind("shared/hello.md", new MemEditor(new Uint8Array(16)));
    await clock.advance(200);
    bb.presence({ anchor: 3, head: 3 });
    await clock.advance(200);
    expect(lastPresence(a.events)?.peers).toHaveLength(1);

    // B's process dies: no leave frame, its socket closes at the relay, and it cannot come back
    const seen: number[] = [];
    relay.outFilter = (_c, _r, f) => { seen.push(f[1]); return [f]; };
    b.transport.offline = true;
    const bCap = Buffer.from((sb as any).rec.capId).toString("hex");
    const bConns = [...relay.conns].filter((c: any) => c.capId && Buffer.from(c.capId).toString("hex") === bCap);
    expect(bConns).toHaveLength(1);
    (bConns[0] as any).kill(1006);
    await clock.advance(1000);
    expect(seen).toContain(W.FT.PEER_GONE);
    expect(lastPresence(a.events)?.peers).toEqual([]);
  });

  it("a 0.2.4 room ignores PEER_GONE for a cap it lists nothing for, and keeps others", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 63), b = makePeer(relay, clock, 64);
    const sa = await a.engine.createShare("notes/x.md", "note");
    await clock.advance(100);
    await sa.bind("notes/x.md", new MemEditor(new Uint8Array(16)));
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/x.md");
    await clock.advance(200);
    const bb = await sb.bind("shared/x.md", new MemEditor(new Uint8Array(16)));
    await clock.advance(200);
    bb.presence({ anchor: 0, head: 0 });
    await clock.advance(200);
    const before = a.alerts().length;
    a.transport.inject(W.encodeFrame(W.FT.PEER_GONE, 0, new Uint8Array(16).fill(1)));
    await clock.advance(200);
    expect(lastPresence(a.events)?.peers).toHaveLength(1);
    expect(a.alerts().length).toBe(before);
  });
});
