// plain 7 (BUILD-1 design-gate 04:03, room.ts SYNC_DONE / AUTH_CHALLENGE): a relay naming this device's own head seq
// with another chain hash was never caught (the hash was only read when the seq moved), so a relay on a forked chain
// could keep a device "live" on a head that is not its own. Pass: at an equal seq a different head hash detaches
// with ERR_RELAY_EQUIVOCATION (SYNC_DONE and AUTH_CHALLENGE alike); an honest reconnect stays live (control).
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import { makeWorld } from "../harness/index.js";

async function reconnectWith(flip: number | null) {
  const w = await makeWorld({ files: { "a.md": "a\n" } });
  const [A, B] = w.dev;
  await w.settle(3000);
  B.offline(); await w.clock.advance(500);
  if (flip !== null) w.relay.outFilter = (_c, _r, f) => {
    let fr: W.Frame; try { fr = W.decodeFrame(f); } catch { return [f]; }
    if (fr.type !== flip) return [f];
    const g = f.slice(); g[16 + (flip === W.FT.SYNC_DONE ? 8 : 44)] ^= 1; return [g];   // first byte of head_hash
  };
  await B.online(); await w.settle(3000);
  return { A, B };
}
describe("head hash at an equal seq (plain 7)", () => {
  it("SYNC_DONE naming our seq with another hash detaches", async () => {
    const { B } = await reconnectWith(W.FT.SYNC_DONE);
    expect(B.peer.alerts()).toContain("ERR_RELAY_EQUIVOCATION");
    expect(B.share.state).toBe("detached");
  });
  it("AUTH_CHALLENGE naming our seq with another hash detaches", async () => {
    const { B } = await reconnectWith(W.FT.AUTH_CHALLENGE);
    expect(B.peer.alerts()).toContain("ERR_RELAY_EQUIVOCATION");
    expect(B.share.state).toBe("detached");
  });
  it("control: an honest reconnect at an equal seq stays live", async () => {
    const { B } = await reconnectWith(null);
    expect(B.peer.alerts()).not.toContain("ERR_RELAY_EQUIVOCATION");
    expect(B.share.state).toBe("live");
  });
});
