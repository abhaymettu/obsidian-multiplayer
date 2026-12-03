// P1-9: relay ERROR 9 (ROOM_NOT_FOUND) and 11 (UNSUPPORTED_VERSION) detach the share and never reconnect; ERROR 12
// (QUOTA_EXCEEDED) raises one alert, not one per refused frame, and starts no loop.
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import { FakeClock, MemRelay, makePeer } from "../harness/index.js";

const killAll = (relay: MemRelay) => { for (const c of [...relay.conns]) (c as any).kill(1006); };
const roomOf = (s: unknown) => (s as { room: { stats: { reconnects: number } } }).room;

async function liveHost(seed: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, seed);
  const sa = await a.engine.createShare("notes", "folder");
  await clock.advance(100);
  expect(sa.state).toBe("live");
  return { clock, relay, a, sa };
}

describe("relay codes", () => {
  it("ERROR 11 at auth: detached UNSUPPORTED_VERSION, 0 reconnects in 60 s", async () => {
    const { clock, relay, a, sa } = await liveHost(51);
    relay.outFilter = (cid, _r, f) => {
      if (f[1] !== W.FT.AUTH_OK) return [f];
      queueMicrotask(() => { for (const c of relay.conns) if ((c as any).id === cid) (c as any).kill(4011); });
      return [W.encodeFrame(W.FT.ERROR, 0, W.encodeError(11, "unsupported version"))];
    };
    killAll(relay);
    await clock.advance(1000);
    expect(sa.state).toBe("detached");
    expect(a.alerts()).toContain("UNSUPPORTED_VERSION");
    const opened = a.transport.opened, rc = roomOf(sa).stats.reconnects;
    await clock.advance(60_000);
    expect(a.transport.opened - opened).toBe(0);
    expect(roomOf(sa).stats.reconnects - rc).toBe(0);
    expect(sa.state).toBe("detached");
  });

  it("ERROR 9 (room gone): detached ROOM_NOT_FOUND, 0 reconnects in 60 s", async () => {
    const { clock, relay, a, sa } = await liveHost(52);
    relay.rooms.delete(sa.roomIdB64u);
    killAll(relay);
    await clock.advance(1000);
    expect(sa.state).toBe("detached");
    expect(a.alerts()).toContain("ROOM_NOT_FOUND");
    const opened = a.transport.opened;
    await clock.advance(60_000);
    expect(a.transport.opened - opened).toBe(0);
  });

  it("ERROR 12 on every op: one QUOTA_EXCEEDED alert, no generic code, no resend loop", async () => {
    const { clock, relay, a, sa } = await liveHost(53);
    let refused = 0;
    relay.outFilter = (_c, _r, f) => {
      if (f[1] !== W.FT.OP_ACK) return [f];
      refused++;
      return [W.encodeFrame(W.FT.ERROR, 0, W.encodeError(12, "room storage full"), new DataView(f.buffer, f.byteOffset).getUint32(12))];
    };
    for (let i = 0; i < 3; i++) { await sa.agentEdit(`notes/f${i}.md`, [], { newText: `x${i}` }, "direct").catch(() => undefined); await clock.advance(2000); }
    const after = refused;
    await clock.advance(60_000);
    expect(after).toBeGreaterThanOrEqual(3);
    expect(refused - after).toBeLessThanOrEqual(1);
    expect(a.alerts().filter((c) => c === "QUOTA_EXCEEDED")).toHaveLength(1);
    expect(a.alerts().filter((c) => c === "RELAY_ERROR_12")).toHaveLength(0);
    expect(sa.state).not.toBe("detached");
  });
});
