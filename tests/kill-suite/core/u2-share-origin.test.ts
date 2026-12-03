// U2: the share origin is the caller's setting. makeLink and makeAgentKey build on the origin they are handed
// (the plugin passes its Share links setting); with none they use SHARE_ORIGIN. A link on a custom origin joins.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";
import { drive } from "./akill-world.js";

const CUSTOM = "https://share.example.com";

describe("U2 share origin", () => {
  it("links and agent keys are built on the origin passed in, and still join", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS();
    va.offlineWrite("vault/Plan.md", "# Plan\n");
    const a = makePeer(relay, clock, 61, { disk: va, name: "Alice" });
    const sa = await a.engine.createShare("vault/Plan.md", "note");
    await clock.advance(500);

    const view = await sa.makeLink(1, CUSTOM);
    const edit = await sa.makeLink(3, CUSTOM);
    const agent = await drive(clock, sa.makeAgentKey({ name: "Claude", slug: "claude", origin: CUSTOM }));
    for (const l of [view, edit, agent.key]) expect(l.startsWith(`${CUSTOM}/r/${sa.roomIdB64u}#v1.`)).toBe(true);
    expect((await sa.makeLink(1)).startsWith("https://mp-share.abhaymettu.com/r/")).toBe(true);

    const vb = new VirtualFS();
    const sb = await makePeer(relay, clock, 62, { disk: vb, name: "Bob" }).engine.mountShare(edit, "Shared");
    await clock.advance(3000);
    expect(sb.roomIdB64u).toBe(sa.roomIdB64u);
    expect(vb.text("Shared/Plan.md")).toBe("# Plan\n");
  });
});
