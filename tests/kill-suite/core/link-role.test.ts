// SPEC 5.13: the link fragment's outer role byte is unauthenticated; the role is the leaf cert's. A READ link whose
// first fragment byte is flipped to WRITE must not mount as WRITE (design-gate plain 8: mountShare took f.role).
import { describe, expect, it } from "vitest";
import { b64u, unb64u } from "../../../packages/core/src/util/bytes.js";
import { FakeClock, makePeer, MemRelay } from "../harness/index.js";

describe("link role", () => {
  it("a READ link with the role byte flipped to 3 is refused; the honest READ link mounts as READ", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 861, { name: "alice" });
    const sa = await alice.engine.createShare("notes/a.md", "note"); await clock.advance(200);
    const link = await sa.makeLink(1);
    const i = link.indexOf("#v1."); const frag = unb64u(link.slice(i + 4)); expect(frag[0]).toBe(1);
    frag[0] = 3; const forged = link.slice(0, i + 4) + b64u(frag);
    const eve = makePeer(relay, clock, 862, { name: "eve" });
    let role: number | null = null;
    try { role = (await eve.engine.mountShare(forged, "e/a.md")).role; } catch { role = null; }
    expect(role === null || role === 1).toBe(true);                          // before: 3
    const bob = makePeer(relay, clock, 863, { name: "bob" });
    expect((await bob.engine.mountShare(link, "b/a.md")).role).toBe(1);
  });
});
