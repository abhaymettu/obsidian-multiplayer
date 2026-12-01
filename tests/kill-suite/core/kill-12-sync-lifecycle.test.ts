// KILL-12 core half (04 section 3, SPEC 12 FM-13 row; SPEC 4.4): fake clock, a socket that went zombie while the
// page was hidden (readyState OPEN, frames vanish), and a StorePort whose connection closed (InvalidStateError).
// On `visible` the engine resumes: PING, no PONG within 1,500 ms, close and reconnect; the store error triggers
// reopen() and one retry; 0 unhandled rejections; Bob's edit reaches Alice within 2.5 s of fake time after visible.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

describe("KILL-12 sync lifecycle (core)", () => {
  const unhandled: unknown[] = [];
  const onRej = (e: unknown) => { unhandled.push(e); };
  beforeEach(() => { unhandled.length = 0; process.on("unhandledRejection", onRej); });
  afterEach(() => { process.off("unhandledRejection", onRej); });

  it("zombie socket + closed IDB: probe, reconnect, reopen, edit syncs <= 2.5 s after visible", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 1), b = makePeer(relay, clock, 2);
    const sa = await a.engine.createShare("notes/n.md", "note");
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/n.md");
    await clock.advance(300);
    expect(sb.state).toBe("live");
    const ea = new MemEditor(new Uint8Array(16)); await sa.bind("notes/n.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("shared/n.md", eb);
    bb.local([{ from: 0, to: 0, insert: "start" }]); eb.doc = "start";
    await clock.advance(200);
    expect(ea.text()).toBe("start");

    // hidden: the OS freezes the page; the socket silently dies; the IndexedDB connection closes
    const opened = b.transport.opened;
    b.transport.zombify();
    b.store.closed = true;
    await clock.advance(6000);
    // visible: the plugin calls resume(); the user types at once
    const tVisible = clock.now();
    void b.engine.resume();
    bb.local([{ from: 5, to: 5, insert: " typed after wake" }]); eb.doc = "start typed after wake";
    let synced = -1;
    for (let t = 0; t <= 2500; t += 50) { await clock.advance(50); if (ea.text() === "start typed after wake") { synced = clock.now() - tVisible; break; } }
    expect(synced).toBeGreaterThan(1400);          // the zombie was detected by the 1,500 ms probe, not by luck
    expect(synced).toBeLessThanOrEqual(2500);
    expect(b.transport.opened).toBeGreaterThan(opened);
    expect(b.store.reopens).toBeGreaterThanOrEqual(1);
    expect(sb.state).toBe("live");
    await clock.advance(2000);
    expect(unhandled).toEqual([]);
    expect(b.alerts().filter((x) => x.startsWith("ERR_"))).toEqual([]);
  });

  it("idle 25 s probe detects a zombie without any visibility event", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 3), b = makePeer(relay, clock, 4);
    const sa = await a.engine.createShare("notes/n.md", "note");
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/n.md");
    await clock.advance(300);
    const opened = b.transport.opened;
    b.transport.zombify();
    await clock.advance(25_000 + 1_500 + 400);
    expect(b.transport.opened).toBeGreaterThan(opened);
    expect(sb.state).toBe("live");
    expect(unhandled).toEqual([]);
  });
});
