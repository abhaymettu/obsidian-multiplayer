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

  // design-gate U3 (0.2): PKT-3 shares canvases and bases as single-file shares too; the folder join kept only .md
  // names, so Board.canvas landed as "Shared note.md" holding canvas JSON
  it("keeps a canvas or base note's own name and extension", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS();
    const canvas = '{"nodes":[{"id":"a","type":"text","text":"hi","x":0,"y":0,"width":200,"height":60}],"edges":[]}';
    const base = "views:\n  - type: table\n    name: All\n";
    va.offlineWrite("vault/Board.canvas", canvas); va.offlineWrite("vault/Tasks.base", base);
    const a = makePeer(relay, clock, 61, { disk: va, name: "Alice" });
    const sc = await a.engine.createShare("vault/Board.canvas", "note"), sbase = await a.engine.createShare("vault/Tasks.base", "note");
    await clock.advance(500);
    const vb = new VirtualFS(); const b = makePeer(relay, clock, 62, { disk: vb, name: "Bob" });
    const hc = await b.engine.mountShare(await sc.makeLink(3), "Shared");
    const hb = await b.engine.mountShare(await sbase.makeLink(3), "Team");
    await clock.advance(3000);
    expect((hc as unknown as { rootPath: string }).rootPath).toBe("Shared/Board.canvas");
    expect((hb as unknown as { rootPath: string }).rootPath).toBe("Team/Tasks.base");
    expect(JSON.parse(vb.text("Shared/Board.canvas") ?? "null")).toEqual(JSON.parse(canvas));
    expect(vb.text("Team/Tasks.base")).toBe(base);
    expect(vb.text("Shared/Shared note.md")).toBeNull();
    const vc = new VirtualFS(); const c = makePeer(relay, clock, 63, { disk: vc, name: "Cy" });
    const hm = await c.engine.mountShare(await sc.makeLink(3), "c/Mine.canvas");
    await clock.advance(3000);
    expect((hm as unknown as { rootPath: string }).rootPath).toBe("c/Mine.canvas");
  });
});
