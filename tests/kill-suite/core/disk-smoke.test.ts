import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";

describe("disk peer smoke", () => {
  it("folder share: create from disk, mount materializes, external edits flow both ways", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS(), vb = new VirtualFS();
    va.offlineWrite("vault/proj/a.md", "# A\n\nalpha line\n");
    va.offlineWrite("vault/proj/sub/b.md", "---\ntitle: B\n---\nbeta\n");
    const a = makePeer(relay, clock, 1, { disk: va, name: "Alice" }), b = makePeer(relay, clock, 2, { disk: vb, name: "Bob" });
    const sa = await a.engine.createShare("vault/proj", "folder");
    await clock.advance(500);
    expect(sa.files()).toEqual(["a.md", "sub/b.md"]);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "bob/proj");
    await clock.advance(3000);
    expect(vb.text("bob/proj/a.md")).toBe("# A\n\nalpha line\n");
    expect(vb.text("bob/proj/sub/b.md")).toBe("---\ntitle: B\n---\nbeta\n");
    vb.externalWrite("bob/proj/a.md", "# A\n\nalpha line edited by bob\n");
    await clock.advance(3000);
    expect(va.text("vault/proj/a.md")).toBe("# A\n\nalpha line edited by bob\n");
    va.externalWrite("vault/proj/c.md", "new file\n");
    await clock.advance(3000);
    expect(vb.text("bob/proj/c.md")).toBe("new file\n");
    expect(sb.files()).toEqual(["a.md", "c.md", "sub/b.md"]);
    expect(a.alerts().filter((x) => x !== "DUAL_CHANNEL")).toEqual([]);
    expect(b.alerts().filter((x) => x !== "DUAL_CHANNEL")).toEqual([]);
    expect(sa.fileState("vault/proj/a.md")).toBe("CLEAN");
    expect(sb.fileState("bob/proj/a.md")).toBe("CLEAN");
  });
});
