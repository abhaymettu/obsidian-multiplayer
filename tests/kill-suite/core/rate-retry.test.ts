// RATE_LIMITED retry (4.4): ops the relay refused are resent under the same op_id with the SAME bytes, so an op the
// relay did sequence (its OP_ACK still in flight when the ERROR arrived) acks with a chain hash the sender recomputes.
// Regression: rebuilding the op (new nonce and parents) under the old op_id detached the sender with a false
// ERR_RELAY_EQUIVOCATION once the relay's dedup acked the first body.
import { describe, expect, it } from "vitest";
import * as W from "@obsidian-mp/core/wire";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

describe("RATE_LIMITED retry", () => {
  it.each([4, 6, 8, 60])("relay bucket starved mid-burst, acks lagging behind the ERROR: sender drains with 0 alerts and the reader converges (%i files)", async (N) => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 71), b = makePeer(relay, clock, 72);
    const sa = await a.engine.createShare("v/rate", "folder");
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "m/rate");
    await clock.advance(500);
    let rate = 0;
    const fwd = relay.outFilter;
    relay.outFilter = (c, r, f) => { const fr = W.decodeFrame(f); if (fr.type === W.FT.ERROR && W.decodeError(fr.body).code === 4) rate++; return fwd(c, r, f); };
    a.transport.inLag = (go) => { clock.setTimeout(go, 40); };
    const room = relay.room(sa.roomIdB64u)!;
    for (const c of relay.conns) if (c.room === room) { c.opTokens = 0; c.lastRefill = clock.now(); }
    // one op per file: nothing coalesces, so every retried op keeps its op_id
    for (let i = 0; i < N; i++) { void sa.agentEdit(`v/rate/n${i}.md`, [], { newText: `note ${i}` }, "direct"); await clock.advance(5); }
    await clock.advance(10_000);
    expect(rate).toBeGreaterThan(0);
    expect(a.alerts()).toEqual([]); expect(b.alerts()).toEqual([]);
    expect(sb.files()).toEqual(sa.files());
    expect(sb.files().length).toBe(N);
    for (const i of [0, N - 1]) expect((await sb.read(`m/rate/n${i}.md`)).text).toBe(`note ${i}`);
    expect(sa.state).toBe("live");
    expect((sa as unknown as { room: { outbox: unknown[] } }).room.outbox.length).toBe(0);
  });
});
