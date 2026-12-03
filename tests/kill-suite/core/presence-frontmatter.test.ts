// design-gate 1d798c2 U1: presence offsets are editor offsets (frontmatter included), but sendPresence and offsetOf
// indexed the body text alone, so a remote caret on a note with frontmatter landed shifted by the frontmatter length.
// Pass: a caret on a word in Bob's editor shows on that word in Alice's editor; a caret inside the frontmatter shows
// at the start of the body.
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type Presence = Extract<EngineEvent, { type: "presence" }>;
const lastPresence = (ev: EngineEvent[]) => ev.filter((e): e is Presence => e.type === "presence").at(-1);
const FILE = "---\ntitle: Plan\ntags:\n  - a\n---\n# Body\nline one\n";

describe("presence on a note with frontmatter (U1)", () => {
  it("a caret on a word stays on that word at the other peer", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 941, { name: "alice" });
    const sa = await alice.engine.createShare("notes/p.md", "note"); await clock.advance(200);
    const v0 = await sa.read("notes/p.md");
    await sa.agentEdit("notes/p.md", v0.version, { newText: FILE }, "direct"); await clock.advance(300);
    const bob = makePeer(relay, clock, 942, { name: "bob" });
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/p.md"); await clock.advance(1000);
    const ea = new MemEditor(new Uint8Array(16)); await sa.bind("notes/p.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/p.md", eb);
    expect(eb.text()).toBe(FILE);
    const at = FILE.indexOf("one");
    bb.presence({ anchor: at, head: at + 3 }); await clock.advance(500);
    const p = lastPresence(alice.events)?.peers[0];
    expect(p && ea.text().slice(p.anchor, p.head)).toBe("one");
    // inside the frontmatter: the start of the body (presence names body positions only)
    bb.presence({ anchor: 5, head: 5 }); await clock.advance(500);
    expect(lastPresence(alice.events)?.peers[0]?.head).toBe(FILE.indexOf("# Body"));
  });
});
