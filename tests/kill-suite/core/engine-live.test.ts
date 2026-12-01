import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

describe("engine live two-peer", () => {
  it("note share: admin edits reach a WRITE link guest and back", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 1), b = makePeer(relay, clock, 2);
    const sa = await a.engine.createShare("notes/hello.md", "note");
    await clock.advance(100);
    expect(sa.state).toBe("live");
    const ea = new MemEditor(new Uint8Array(16));
    const ba = await sa.bind("notes/hello.md", ea);
    ba.local([{ from: 0, to: 0, insert: "Hello world" }]); ea.doc = "Hello world";
    await clock.advance(100);
    const link = await sa.makeLink(3);
    const sb = await b.engine.mountShare(link, "shared/hello.md");
    await clock.advance(200);
    expect(sb.state).toBe("live");
    const eb = new MemEditor(new Uint8Array(16));
    const bb = await sb.bind("shared/hello.md", eb);
    expect(eb.text()).toBe("Hello world");
    bb.local([{ from: 5, to: 5, insert: "," }]); eb.doc = "Hello, world";
    await clock.advance(100);
    expect(ea.text()).toBe("Hello, world");
    expect((await sa.read("notes/hello.md")).text).toBe("Hello, world");
    expect(a.alerts()).toEqual([]); expect(b.alerts()).toEqual([]);
    expect(sa.safetyFingerprint()).toBe(sb.safetyFingerprint());
  });
});

describe("engine contract sync (18:31)", () => {
  it("files(), rotate(), agent presence flag, restore after restart", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 11);
    const sa = await a.engine.createShare("vault/proj", "folder");
    await clock.advance(100);
    await sa.agentEdit("vault/proj/b.md", [], { newText: "B" }, "direct");
    await sa.agentEdit("vault/proj/sub/a.md", [], { newText: "A" }, "direct");
    await clock.advance(100);
    expect(sa.files()).toEqual(["b.md", "sub/a.md"]);
    expect(a.events.some((e) => e.type === "status")).toBe(true);
    const b = makePeer(relay, clock, 12, { name: "Bot" });
    const sb = await b.engine.mountShare(await sa.makeLink(3), "x/proj");
    await clock.advance(200);
    expect(sb.files()).toEqual(["b.md", "sub/a.md"]);
    const e0 = (relay.room(sa.roomIdB64u)!).curEpoch;
    await sa.rotate(); await clock.advance(200);
    expect(relay.room(sa.roomIdB64u)!.curEpoch).toBe(e0 + 1);
    expect(sb.state).toBe("live");
    await sb.agentEdit("x/proj/b.md", (await sb.read("x/proj/b.md")).version, { newText: "B2" }, "direct");
    await clock.advance(200);
    expect((await sa.read("vault/proj/b.md")).text).toBe("B2");
    await clock.advance(1500);
    await a.engine.dispose();
    const { createEngine } = await import("@obsidian-mp/core");
    const { MemTransport } = await import("../harness/index.js");
    const { SeededRng } = await import("../harness/index.js");
    const again = createEngine({ transport: new MemTransport(relay), keys: a.keys, store: a.store, clock, random: new SeededRng(99), platform: "node", relayUrl: "ws://relay", deviceName: "A" });
    await again.resume(); await clock.advance(300);
    expect(again.shares().map((s) => s.roomIdB64u)).toEqual([sa.roomIdB64u]);
    expect(again.shares()[0].files()).toEqual(["b.md", "sub/a.md"]);
    expect((await again.shares()[0].read("vault/proj/b.md")).text).toBe("B2");
  });
});
