// P1-5 (0.2.4 audit): every holder of one View link signs presence with the same cap, and presence was keyed by cap,
// so two viewers showed as one person whose caret jumped between them. Pass: each engine tags its presence with a
// per-session tag (SPEC 5.9 flags bit 3, tag bits in fields a 0.2.3 receiver masks off), the host lists one peer per
// session, and a leave from one session drops only that session. A 0.2.3 receiver reads the same frame as before.
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import * as W from "../../../packages/core/src/wire/index.js";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

type Presence = Extract<EngineEvent, { type: "presence" }>;
const lastPresence = (ev: EngineEvent[]) => ev.filter((e): e is Presence => e.type === "presence").at(-1);

describe("presence session tag (P1-5)", () => {
  it("two engines on one View link are two peers at the host; one leaving drops only itself", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 61), c = makePeer(relay, clock, 62), d = makePeer(relay, clock, 63);
    const sa = await a.engine.createShare("notes/plan.md", "note");
    await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16));
    const ba = await sa.bind("notes/plan.md", ea);
    ba.local([{ from: 0, to: 0, insert: "Plan for the week." }]); ea.doc = "Plan for the week.";
    await clock.advance(200);
    const link = await sa.makeLink(1);
    const sc = await c.engine.mountShare(link, "c/plan.md"), sd = await d.engine.mountShare(link, "d/plan.md");
    await clock.advance(2000);
    const bc = await sc.bind("c/plan.md", new MemEditor(new Uint8Array(16)));
    const bd = await sd.bind("d/plan.md", new MemEditor(new Uint8Array(16)));
    await clock.advance(200);
    bc.presence({ anchor: 2, head: 2 });
    bd.presence({ anchor: 9, head: 9 });
    await clock.advance(500);
    const peers = lastPresence(a.events)?.peers ?? [];
    expect(peers).toHaveLength(2);
    expect(peers.map((p) => p.head).sort()).toEqual([2, 9]);
    expect(new Set(peers.map((p) => p.capIdB64u)).size).toBe(1);
    bd.unbind();
    await clock.advance(500);
    expect(lastPresence(a.events)?.peers.map((p) => p.head)).toEqual([2]);
  });

  it("a tagged frame keeps the 0.2.3 layout: same length, same masked fields, a zero pad tail", () => {
    const base: W.PresencePlain = { colorIdx: 5, shape: 3, flags: 4, initials: "AB ", name: "Ann", docId: new Uint8Array(16).fill(0xff), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 0, lastSeq: 0n, chain16: new Uint8Array(16) };
    const plain = W.encodePresencePlain(base), tagged = W.encodePresencePlain({ ...base, tag: 0x2a5b & 0x3fff });
    expect(tagged.length).toBe(plain.length);
    // the 0.2.3 decoder: colorIdx & 7, shape & 7, flags & 3, then fixed fields to the end
    expect(tagged[0]! & 7).toBe(5); expect(tagged[1]! & 7).toBe(3); expect(tagged[2]! & 3).toBe(0);
    expect(tagged.slice(3)).toEqual(plain.slice(3));
    const back = W.decodePresencePlain(tagged);
    expect(back).toMatchObject({ colorIdx: 5, shape: 3, flags: 4, tag: 0x2a5b & 0x3fff });
    expect(W.decodePresencePlain(plain).tag).toBeUndefined();
  });
});
