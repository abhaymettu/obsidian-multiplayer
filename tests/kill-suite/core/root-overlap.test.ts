// P0-3 (0.2.4 audit): two shares mounted into one folder each scanned it and uploaded the other's files into their own
// room, a leak between unrelated people. Pass: a mount or a share whose root overlaps a mounted share's root rejects
// with ROOT_OVERLAP before it claims the link, no file crosses rooms, and a share whose first sync is not done never
// starts its disk peer from the offline fallback.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, VirtualFS } from "../harness/index.js";

describe("overlapping share roots (P0-3)", () => {
  it("a second mount into an overlapping root rejects with ROOT_OVERLAP and no file crosses rooms", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const v1 = new VirtualFS(), v2 = new VirtualFS(), vg = new VirtualFS();
    v1.offlineWrite("p1/secret.md", "share one only\n");
    v2.offlineWrite("p2/plan.md", "share two only\n");
    const h1 = makePeer(relay, clock, 71, { disk: v1, name: "H1" }), h2 = makePeer(relay, clock, 72, { disk: v2, name: "H2" });
    const g = makePeer(relay, clock, 73, { disk: vg, name: "G" });
    const s1 = await h1.engine.createShare("p1", "folder"), s2 = await h2.engine.createShare("p2", "folder");
    await clock.advance(500);
    await g.engine.mountShare(await s1.makeLink(1), "Shared");
    await clock.advance(3000);
    const link2 = await s2.makeLink(3);
    for (const root of ["Shared", "Shared/inner", "Shared/x.md"]) await expect(g.engine.mountShare(link2, root)).rejects.toThrow(/ROOT_OVERLAP/);
    // the refused mounts never claimed the single-use link: it still mounts elsewhere
    const sg2 = await g.engine.mountShare(link2, "Team");
    await clock.advance(5000);
    expect((sg2 as unknown as { rootPath: string }).rootPath).toBe("Team");
    expect(vg.text("Shared/secret.md")).toBe("share one only\n");
    expect(vg.text("Team/plan.md")).toBe("share two only\n");
    expect(vg.text("Team/secret.md")).toBeNull();
    expect(v2.text("p2/secret.md")).toBeNull();
    expect(s2.files?.().sort()).toEqual(["plan.md"]);
    expect(s1.files?.().sort()).toEqual(["secret.md"]);
  });

  it("createShare over or inside a mounted root rejects with ROOT_OVERLAP", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const v = new VirtualFS();
    v.offlineWrite("Work/Plan.md", "plan\n"); v.offlineWrite("Work/sub/a.md", "a\n");
    const a = makePeer(relay, clock, 81, { disk: v, name: "A" });
    await a.engine.createShare("Work/sub", "folder");
    await expect(a.engine.createShare("Work", "folder")).rejects.toThrow(/ROOT_OVERLAP/);
    await expect(a.engine.createShare("Work/sub/a.md", "note")).rejects.toThrow(/ROOT_OVERLAP/);
    await expect(a.engine.createShare("Work/Plan.md", "note")).resolves.toBeTruthy();
  });

  it("a mounted share whose first sync is not done never starts its disk peer offline", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const va = new VirtualFS(), vb = new VirtualFS();
    va.offlineWrite("vault/Plan.md", "# Plan\n");
    vb.offlineWrite("Shared/mine.md", "local only\n");
    const a = makePeer(relay, clock, 91, { disk: va, name: "A" }), b = makePeer(relay, clock, 92, { disk: vb, name: "B" });
    const sa = await a.engine.createShare("vault/Plan.md", "note");
    await clock.advance(500);
    const link = await sa.makeLink(1);
    b.transport.offline = true;
    const sb = await b.engine.mountShare(link, "Shared");
    await clock.advance(30_000);
    expect((sb as unknown as { diskStarted: boolean }).diskStarted).toBe(false);
    expect(vb.paths()).toEqual(["Shared/mine.md"]);
  });
});
