// SPEC 5.6 step 6 (B15): DETACHED is not terminal. ShareHandle.rejoin() drops the relay state, keeps every LoroDoc and
// the outbox, re-authenticates and catches up, so edits made before and during DETACHED reach the room (design-gate
// C22: no public rejoin existed; the only caller was the ANCHOR_PRUNED path, which wipes docs and outbox).
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

describe("rejoin from DETACHED", () => {
  it("edits made while detached reach the other peer after rejoin(); 0 bytes lost", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 841, { name: "alice" });
    const sa = await alice.engine.createShare("notes/a.md", "note"); await clock.advance(200);
    const bob = makePeer(relay, clock, 842, { name: "bob" });
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/a.md"); await clock.advance(800);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/a.md", eb);
    type(eb, bb, "before "); await clock.advance(300);
    (sb as unknown as { room: { detach(c: string, d: string): void } }).room.detach("ERR_RELAY_ROLLBACK", "test: relay restored from backup");
    expect(sb.state).toBe("detached");
    type(eb, bb, "during "); await clock.advance(300);
    expect((await sa.read("notes/a.md")).text).toBe("before ");
    await (sb as unknown as { rejoin(): Promise<void> }).rejoin(); await clock.advance(2000);
    expect(sb.state).toBe("live");
    expect((await sa.read("notes/a.md")).text).toBe("before during ");
    expect((await sb.read("b/a.md")).text).toBe("before during ");
  });
});
