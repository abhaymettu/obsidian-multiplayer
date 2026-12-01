// C25 (SECURITY.md "A link is a key"): Rotate keys re-keys the room for every member and link not revoked (UNIFIED-SPEC
// B1 wraps this device's minted caps), so an unrevoked link minted before the rotation still joins and reads the new
// epoch. Cutting a link takes a revoke (kill-06-revocation).
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

describe("C25 rotate keeps unrevoked links", () => {
  it("a link minted before rotate() joins after it and reads text written in the new epoch", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 251, { name: "alice" });
    const sa = await alice.engine.createShare("notes/a.md", "note"); await clock.advance(200);
    const link = await sa.makeLink(3);
    await sa.rotate(); await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/a.md", ea);
    ba.local([{ from: 0, to: 0, insert: "after rotate" }]); ea.doc += "after rotate"; await clock.advance(500);
    const bob = makePeer(relay, clock, 252, { name: "bob" });
    const sb = await bob.engine.mountShare(link, "b/a.md"); await clock.advance(2000);
    expect(sb.state).toBe("live");
    expect((await sa.read("notes/a.md")).text).toBe("after rotate");
    expect((await sb.read("b/a.md")).text).toBe("after rotate");
  });
});
