// Design-gate C32 (0.1.2): honest clients never put default-ignored paths (.git/, .obsidian/, keys, .env*) into a
// share, but a receiver wrote whatever the tree held, so a dishonest peer could plant `.git/hooks/post-checkout` in
// everyone's shared folder. Pass: the receiver writes the ordinary files and none under an ignored path, and a file
// moved into one leaves the receiver's disk.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";
import { diskOf } from "../harness/world.js";

describe("C32 a receiver never writes default-ignored paths from the share", () => {
  it("skips .git/hooks, .obsidian and .env from a dishonest sharer, writes the rest", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS(), vb = new VirtualFS();
    va.offlineWrite("v/Team/Plan.md", "# Plan\n");
    const a = makePeer(relay, clock, 61, { disk: va, name: "Alice" }), b = makePeer(relay, clock, 62, { disk: vb, name: "Bob" });
    const sa = await a.engine.createShare("v/Team", "folder");
    await clock.advance(1000);
    // Alice is dishonest: her disk peer runs with the jail off and shares what an honest client never would
    diskOf(sa).h.mutant = { ...(diskOf(sa).h.mutant ?? {}), noPathJail: true };
    va.externalWrite("v/Team/.git/hooks/post-checkout", "#!/bin/sh\necho pwned\n");
    va.externalWrite("v/Team/.obsidian/app.json", "{}\n");
    va.externalWrite("v/Team/.env", "TOKEN=x\n");
    await clock.advance(3000);
    const planted = sa.files().filter((f) => /(^|\/)(\.git|\.obsidian)\/|(^|\/)\.env$/.test(f));
    expect(planted.length).toBeGreaterThan(0);   // the dishonest side really put them in the share
    await b.engine.mountShare(await sa.makeLink(3), "b/Team");
    await clock.advance(5000);
    expect(vb.text("b/Team/Plan.md")).toBe("# Plan\n");
    expect(vb.text("b/Team/.git/hooks/post-checkout")).toBeNull();
    expect(vb.text("b/Team/.obsidian/app.json")).toBeNull();
    expect(vb.text("b/Team/.env")).toBeNull();
  });
});
