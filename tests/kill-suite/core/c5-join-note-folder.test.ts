// Design-gate C5 (0.1.2): the plugin's Join dialog mounts every link under a folder ("Shared" by default). For a note
// share the engine learned the kind at first sync and kept the folder as the note's path, so the note landed on disk as
// an extensionless file named "Shared". Pass: the note lands as <folder>/<its name>, the handle reports that path, and a
// note mounted at a .md path keeps it.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";

describe("C5 joining a note share into a folder", () => {
  it("writes the note as <folder>/<note name>, not as a file named after the folder", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS(), vb = new VirtualFS();
    va.offlineWrite("vault/Plan.md", "# Plan\n\nship it\n");
    const a = makePeer(relay, clock, 51, { disk: va, name: "Alice" }), b = makePeer(relay, clock, 52, { disk: vb, name: "Bob" });
    const sa = await a.engine.createShare("vault/Plan.md", "note");
    await clock.advance(500);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "Shared");
    await clock.advance(3000);
    expect(vb.text("Shared/Plan.md")).toBe("# Plan\n\nship it\n");
    expect(vb.text("Shared")).toBeNull();
    expect((sb as unknown as { rootPath: string }).rootPath).toBe("Shared/Plan.md");
    const sc = await makePeer(relay, clock, 53, { disk: new VirtualFS(), name: "Cy" }).engine.mountShare(await sa.makeLink(3), "c/Mine.md");
    await clock.advance(3000);
    expect((sc as unknown as { rootPath: string }).rootPath).toBe("c/Mine.md");
  });
});
